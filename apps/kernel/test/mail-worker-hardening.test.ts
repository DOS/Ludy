// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mail-worker Batch 105 P1 hardening (#13572, Refs #13355):
// - Bounded raw-message RAM buffering in runMailSyncJob (per-folder + per-byte-cap flushing).
// - Isolated post-send recordOutcome in runMailSendJob (transient DB errors never downgrade 'sent' to 'ambiguous').
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Db } from '@ludy/db';
import { ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import {
  zMailSyncApplyInput,
  type MailMailboxWorkerContextView,
  type MailMessageBeginSendResult,
  type MailSyncApplyInput,
  type MailSyncImapStateView,
  type MailSyncWritebackPendingView,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  EgressError,
  generateVaultKey,
  parseVaultKey,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  LudyMailSandboxConnector,
  mailCredentialBinding,
  type LudyMailGmailConnector,
  type LudyMailImapSmtpConnector,
  type LudyMailOutlookConnector,
  type WebmailSyncedRawMessage,
} from '@ludy/mail';
import {
  digestVisibleMessages,
  resolveRemovedFolderIds,
  sanitizeInboundThreadingHeader,
  sanitizeThreadingHeader,
  type DigestMessageRow,
} from '@ludy/mod-mail';
import { createSentCopyScheduler, runMailSendJob, runMailSyncJob, type MailProvidersBundle } from '../src/mail-worker.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const MAILBOX_ID = '00000000-0000-4000-8000-000000000002';
const MESSAGE_ID = '00000000-0000-4000-8000-000000000003';
const THREAD_ID = '00000000-0000-4000-8000-000000000004';

function makeExtractStub(): ExtractClient {
  return {
    async extract(_kind, bytes) {
      const text = Buffer.from(bytes).toString('utf8');
      const subj = /Subject:\s*([^\r\n]+)/i.exec(text)?.[1] ?? 'No subject';
      return {
        ok: true,
        kind: 'mail_mime',
        message: {
          from: { address: 'sender@example.com', name: 'Sender' },
          to: [{ address: 'inbox@example.com', name: null }],
          cc: [],
          bcc: [],
          replyTo: [],
          subject: subj,
          messageId: `<${subj.replace(/\s+/g, '-')}@example.com>`,
          inReplyTo: null,
          references: [],
          sentAt: '2026-12-28T10:00:00.000Z',
          bodyText: text.slice(0, 64),
          sanitizedHtml: null,
          hasRemoteImages: false,
          strippedTrackingPixels: 0,
          attachments: [],
          truncatedAttachments: 0,
          automated: false,
          multipleFrom: false,
          authResults: [],
        },
      } as never;
    },
  };
}

function makeMemoryStore(): BlobStore {
  const blobs = new Map<string, Uint8Array>();
  return {
    async put(key: string, bytes: Uint8Array) {
      blobs.set(key, bytes);
    },
    async get(key: string) {
      const hit = blobs.get(key);
      if (!hit) throw new Error(`missing blob ${key}`);
      return hit;
    },
    async del(key: string) {
      blobs.delete(key);
    },
  } as unknown as BlobStore;
}

describe('mail-worker P1 hardening (#13572)', () => {
  it('flushes IMAP folders one by one and flushes mid-folder when raw bytes reach maxRawBufferBytes', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );

    const ctxView: MailMailboxWorkerContextView = {
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: null,
      provider: 'imap_smtp',
      emailAddress: 'inbox@example.com',
      status: 'active',
      syncCursor: null,
      lastSyncedAt: null,
      imapHost: 'imap.example.com',
      imapPort: 993,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      credential: {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
        tokenExpiresAt: null,
      },
    };

    const imapState: MailSyncImapStateView = { folders: [] };
    const timeline: string[] = [];
    const applyCalls: MailSyncApplyInput[] = [];
    const seenMaxRawBytes: Array<number | undefined> = [];

    const makeRaw = (folder: string, uid: number, payloadSize: number): WebmailSyncedRawMessage => ({
      providerMessageId: `imap:${folder}:1:${uid}`,
      providerThreadId: `imap:${folder}:1:${uid}`,
      providerFolderIds: [folder],
      providerUid: uid,
      rawRfc822: Buffer.from(`Subject: ${folder}-${uid}\r\n\r\n${'A'.repeat(payloadSize)}`, 'utf8'),
      isRead: false,
      isFlagged: false,
      internalDate: '2026-12-28T10:00:00.000Z',
      direction: folder === 'Sent' ? 'outbound' : 'inbound',
    });

    const imapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
          { providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 },
        ];
      },
      async syncFolder(
        _cfg: unknown,
        _sec: unknown,
        folderName: string,
        _prior: unknown,
        opts?: { maxMessages?: number; maxRawBytes?: number; isSentFolder?: boolean },
      ) {
        timeline.push(`syncFolder:${folderName}`);
        seenMaxRawBytes.push(opts?.maxRawBytes);
        if (folderName === 'INBOX') {
          // 3 messages x ~600 bytes each with maxRawBufferBytes = 1000 -> forces mid-folder flush.
          return {
            state: {
              providerFolderId: 'INBOX',
              uidvalidity: 11,
              uidnext: 4,
              highestmodseq: '100',
              uidvalidityReset: true,
            },
            upserts: [makeRaw('INBOX', 1, 600), makeRaw('INBOX', 2, 600), makeRaw('INBOX', 3, 600)],
            deletedUids: [],
            flagUpdates: [],
            nextFlagSweepOffset: 0,
            nextCondstoreAfterUid: 0,
            nextCondstoreTargetModseq: null,
            hasMore: false,
          };
        }
        return {
          state: {
            providerFolderId: 'Sent',
            uidvalidity: 22,
            uidnext: 2,
            highestmodseq: '200',
            uidvalidityReset: false,
          },
          upserts: [makeRaw('Sent', 1, 200)],
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return ctxView;
        if (name === 'mail.sync.imap_state') return imapState;
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        applyCalls.push(input);
        timeline.push(`apply:${input.messages.map((m) => m.subject).join(',')}:${input.nextCursor ? 'cursor' : 'no-cursor'}`);
        return { mailboxId: MAILBOX_ID, upserted: input.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    const mailProviders: MailProvidersBundle = {
      imapSmtp: imapStub,
      sandbox: new LudyMailSandboxConnector(),
    };

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders,
        maxRawBufferBytes: 1_000,
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    // Every syncFolder call received the bounded raw-byte cap.
    expect(seenMaxRawBytes).toEqual([1_000, 1_000]);

    // INBOX flushed in two bounded chunks BEFORE Sent's syncFolder was even called (zero cross-folder RAM buffering).
    expect(timeline).toEqual([
      'syncFolder:INBOX',
      'apply:INBOX-1,INBOX-2:no-cursor',
      'apply:INBOX-3:cursor',
      'syncFolder:Sent',
      'apply:Sent-1:cursor',
    ]);

    // uidvalidityReset runs only on the first INBOX flush (clearing old-epoch watermarks to null);
    // new imapUidnext/imapHighestmodseq commit strictly on the final INBOX flush.
    expect(applyCalls[0]?.folders[0]).toMatchObject({
      providerFolderId: 'INBOX',
      imapUidvalidity: 11,
      imapUidnext: null,
      imapHighestmodseq: null,
      uidvalidityReset: true,
    });
    expect(applyCalls[1]?.folders[0]).toMatchObject({
      providerFolderId: 'INBOX',
      imapUidvalidity: 11,
      imapUidnext: 4,
      imapHighestmodseq: '100',
      uidvalidityReset: false,
    });

    // Edge case: single message hitting >= maxRawBufferBytes with uidvalidityReset: true still preserves uidvalidityReset.
    const singleResetApplies: MailSyncApplyInput[] = [];
    const singleResetRuntime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return ctxView;
        if (name === 'mail.sync.imap_state') return imapState;
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        if (name === 'mail.sync.writeback_claim') return { items: [] };
        singleResetApplies.push(input);
        return { mailboxId: MAILBOX_ID, upserted: input.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: singleResetRuntime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: {
          imapSmtp: {
            provider: 'imap_smtp' as const,
            async verifyAndListFolders() {
              return [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }];
            },
            async syncFolder() {
              return {
                state: {
                  providerFolderId: 'INBOX',
                  uidvalidity: 99,
                  uidnext: 2,
                  highestmodseq: '500',
                  uidvalidityReset: true,
                },
                upserts: [makeRaw('INBOX', 1, 1_200)],
                deletedUids: [],
                flagUpdates: [],
                nextFlagSweepOffset: 0,
                nextCondstoreAfterUid: 0,
                nextCondstoreTargetModseq: null,
                hasMore: false,
              };
            },
          } as unknown as LudyMailImapSmtpConnector,
          sandbox: new LudyMailSandboxConnector(),
        },
        maxRawBufferBytes: 1_000,
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(singleResetApplies).toHaveLength(1);
    expect(singleResetApplies[0]?.folders[0]).toMatchObject({
      providerFolderId: 'INBOX',
      imapUidvalidity: 99,
      imapUidnext: 2,
      imapHighestmodseq: '500',
      uidvalidityReset: true,
    });
    expect(singleResetApplies[0]?.nextCursor).toBeDefined();
  });

  it('isolates post-send recordOutcome from provider-send try/catch and retries transient DB errors without downgrading to ambiguous', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'sales@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );

    const ctxView: MailMailboxWorkerContextView = {
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: null,
      provider: 'imap_smtp',
      emailAddress: 'sales@example.com',
      status: 'active',
      syncCursor: null,
      lastSyncedAt: null,
      imapHost: 'imap.example.com',
      imapPort: 993,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      credential: {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
        tokenExpiresAt: null,
      },
    };

    const beginSendPlan: MailMessageBeginSendResult = {
      action: 'send',
      messageId: MESSAGE_ID,
      mailboxId: MAILBOX_ID,
      threadId: THREAD_ID,
      providerThreadId: null,
      externalCallKey: `mail_send:${MESSAGE_ID}:1`,
      sendAttempt: 1,
      rfcMessageId: '<msg-1@example.com>',
      inReplyTo: null,
      referencesIds: [],
      fromAddress: 'sales@example.com',
      fromName: 'Sales',
      toAddresses: [{ email: 'buyer@example.com', name: 'Buyer' }],
      ccAddresses: [],
      bccAddresses: [{ email: 'boss@example.com', name: null }],
      subject: 'Invoice',
      bodyText: 'Hello',
      sanitizedHtmlKey: null,
      attachments: [],
    };

    // Case 1: Transient DB error on first recordOutcome('sent') succeeds on retry, preserving providerMessageId.
    let providerSendCalls = 0;
    let recordSendCalls = 0;
    const recordedOutcomes: Array<{
      outcome: string;
      providerMessageId?: string | null | undefined;
      errorCode?: string | null | undefined;
    }> = [];
    const sleepCalls: number[] = [];
    const copiesAfterRecordCalls: number[] = [];
    const sentRaws: string[] = [];
    const copyRaws: string[] = [];

    const imapStub = {
      provider: 'imap_smtp' as const,
      async sendRaw(_config: unknown, _secret: unknown, input: { recipients: readonly string[]; rawRfc822: string }) {
        providerSendCalls += 1;
        expect(input.recipients).toContain('boss@example.com');
        sentRaws.push(input.rawRfc822);
        return { providerMessageId: 'smtp-accepted-123', providerThreadId: null };
      },
      // The Sent folder copy (#13942) comes after the recorded outcome, and its failure changes nothing.
      async saveSentCopy(_config: unknown, _secret: unknown, rawRfc822: string) {
        copyRaws.push(rawRfc822);
        copiesAfterRecordCalls.push(recordSendCalls);
        throw new Error('IMAP server is down');
      },
    } as unknown as LudyMailImapSmtpConnector;

    const runtimeTransient = {
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return ctxView;
        if (name === 'mail.sync.outlook_state') {
          return { syncCursor: ctxView.syncCursor, lastSyncedAt: ctxView.lastSyncedAt, folders: [] };
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: Record<string, unknown>) {
        if (name === 'mail.message.begin_send') return beginSendPlan;
        if (name === 'mail.message.record_send') {
          recordSendCalls += 1;
          recordedOutcomes.push({
            outcome: String(input.outcome),
            providerMessageId: input.providerMessageId as string | null | undefined,
            errorCode: input.errorCode as string | null | undefined,
          });
          if (recordSendCalls === 1) {
            throw new Error('ECONNRESET: transient Postgres connection drop');
          }
          return { messageId: MESSAGE_ID, status: 'sent' };
        }
        throw new Error(`unexpected execute ${name}`);
      },
    } as unknown as Runtime;

    await runMailSendJob(
      {
        runtime: runtimeTransient,
        store: makeMemoryStore(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
        recordSentRetryDelaysMs: [10, 20],
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
      { orgId: ORG_ID, messageId: MESSAGE_ID },
    );

    expect(providerSendCalls).toBe(1);
    expect(sleepCalls).toEqual([10]);
    expect(copiesAfterRecordCalls).toEqual([2]);
    // Only the sender's own copy names the Bcc recipient.
    expect(sentRaws).toHaveLength(1);
    expect(sentRaws[0]).not.toContain('boss@example.com');
    expect(copyRaws).toHaveLength(1);
    expect(copyRaws[0]).toMatch(/^Bcc: .*boss@example\.com/m);
    expect(recordedOutcomes).toEqual([
      { outcome: 'sent', providerMessageId: 'smtp-accepted-123', errorCode: undefined },
      { outcome: 'sent', providerMessageId: 'smtp-accepted-123', errorCode: undefined },
    ]);

    // Case 2: Persistent DB outage propagates the DB error and NEVER downgrades 'sent' to 'ambiguous'.
    let persistentSendCalls = 0;
    const persistentOutcomes: string[] = [];
    const runtimeOutage = {
      async query() {
        return ctxView;
      },
      async execute(name: string, input: Record<string, unknown>) {
        if (name === 'mail.message.begin_send') return beginSendPlan;
        if (name === 'mail.message.record_send') {
          persistentOutcomes.push(String(input.outcome));
          throw new Error('57P01: terminating connection due to administrator command');
        }
        throw new Error(`unexpected execute ${name}`);
      },
    } as unknown as Runtime;

    await expect(
      runMailSendJob(
        {
          runtime: runtimeOutage,
          store: makeMemoryStore(),
          broker,
          mailProviders: {
            imapSmtp: {
              provider: 'imap_smtp' as const,
              async sendRaw() {
                persistentSendCalls += 1;
                return { providerMessageId: 'smtp-accepted-456', providerThreadId: null };
              },
            } as unknown as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
          recordSentRetryDelaysMs: [5],
          sleep: async () => undefined,
        },
        { orgId: ORG_ID, messageId: MESSAGE_ID },
      ),
    ).rejects.toThrow('57P01');

    expect(persistentSendCalls).toBe(1);
    expect(persistentOutcomes).toEqual(['sent', 'sent']);
    expect(persistentOutcomes).not.toContain('ambiguous');

    // Case 3: reconcile_only path also keeps recordOutcome('sent') outside the lookup try/catch.
    const gmailSealed = broker.seal(
      JSON.stringify({
        kind: 'oauth',
        accessToken: 'tok',
        refreshToken: null,
        scopes: ['https://www.googleapis.com/auth/gmail.send'],
        expiresAt: null,
      }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'gmail'),
    );
    const gmailCtx: MailMailboxWorkerContextView = {
      ...ctxView,
      provider: 'gmail',
      imapHost: null,
      imapPort: null,
      smtpHost: null,
      smtpPort: null,
      credential: { keyId: gmailSealed.keyId, envelope: gmailSealed.envelope.toString('base64'), tokenExpiresAt: null },
    };
    const reconcileOutcomes: string[] = [];
    let reconcileRecordCalls = 0;
    const runtimeReconcile = {
      async query() {
        return gmailCtx;
      },
      async execute(name: string, input: Record<string, unknown>) {
        if (name === 'mail.message.begin_send') return { ...beginSendPlan, action: 'reconcile_only' as const };
        if (name === 'mail.message.record_send') {
          reconcileRecordCalls += 1;
          reconcileOutcomes.push(String(input.outcome));
          if (reconcileRecordCalls === 1) throw new Error('40001: serialization failure');
          return { messageId: MESSAGE_ID, status: 'sent' };
        }
        throw new Error(`unexpected execute ${name}`);
      },
    } as unknown as Runtime;

    const gmailStub = {
      provider: 'gmail' as const,
      async findSentByRfcMessageId() {
        return { kind: 'found' as const, providerMessageId: 'gmail-reconciled-9', providerThreadId: 'thr-9' };
      },
    } as unknown as LudyMailGmailConnector;

    await runMailSendJob(
      {
        runtime: runtimeReconcile,
        store: makeMemoryStore(),
        broker,
        mailProviders: {
          gmail: gmailStub,
          imapSmtp: imapStub,
          sandbox: new LudyMailSandboxConnector(),
        },
        recordSentRetryDelaysMs: [5],
        sleep: async () => undefined,
      },
      { orgId: ORG_ID, messageId: MESSAGE_ID },
    );

    expect(reconcileOutcomes).toEqual(['sent', 'sent']);

    // Case 4: Actual provider send error still classifies as ambiguous (or failed on definite error).
    const providerFailOutcomes: Array<{ outcome: string; errorCode?: string | null | undefined }> = [];
    const runtimeProviderFail = {
      async query() {
        return ctxView;
      },
      async execute(name: string, input: Record<string, unknown>) {
        if (name === 'mail.message.begin_send') return beginSendPlan;
        if (name === 'mail.message.record_send') {
          providerFailOutcomes.push({
            outcome: String(input.outcome),
            errorCode: input.errorCode as string | null | undefined,
          });
          return { messageId: MESSAGE_ID, status: input.outcome };
        }
        throw new Error(`unexpected execute ${name}`);
      },
    } as unknown as Runtime;

    await runMailSendJob(
      {
        runtime: runtimeProviderFail,
        store: makeMemoryStore(),
        broker,
        mailProviders: {
          imapSmtp: {
            provider: 'imap_smtp' as const,
            async sendRaw() {
              throw new DomainError('MAILBOX_SEND_FAILED', 503, 'Post-DATA timeout', { definite: false });
            },
          } as unknown as LudyMailImapSmtpConnector,
          sandbox: new LudyMailSandboxConnector(),
        },
      },
      { orgId: ORG_ID, messageId: MESSAGE_ID },
    );

    expect(providerFailOutcomes).toEqual([{ outcome: 'ambiguous', errorCode: 'SEND_OUTCOME_AMBIGUOUS' }]);
  });
});

describe('mail-worker Batch 105 P1 sync resilience (#13576)', () => {
  function makeOAuthContext(
    broker: CredentialVault,
    provider: 'gmail' | 'outlook',
    opts?: { expiresAt?: string | null; refreshToken?: string | null },
  ): MailMailboxWorkerContextView {
    const sealed = broker.seal(
      JSON.stringify({
        kind: 'oauth',
        accessToken: 'tok-access',
        refreshToken: opts?.refreshToken ?? null,
        scopes: ['mail.read'],
        expiresAt: opts?.expiresAt ?? null,
      }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, provider),
    );
    return {
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: null,
      provider,
      emailAddress: 'inbox@example.com',
      status: 'active',
      syncCursor: 'cursor-prev',
      lastSyncedAt: null,
      imapHost: null,
      imapPort: null,
      smtpHost: null,
      smtpPort: null,
      credential: {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
        tokenExpiresAt: opts?.expiresAt ?? null,
      },
    };
  }

  function makeContractCheckingRuntime(
    ctxView: MailMailboxWorkerContextView,
    imapState?: MailSyncImapStateView,
  ): { runtime: Runtime; applyCalls: MailSyncApplyInput[] } {
    const applyCalls: MailSyncApplyInput[] = [];
    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return ctxView;
        if (name === 'mail.sync.imap_state') return imapState ?? { folders: [] };
        if (name === 'mail.sync.outlook_state') {
          return { syncCursor: ctxView.syncCursor, lastSyncedAt: ctxView.lastSyncedAt, folders: [] };
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        // Validate every batch against the exact Zod contract that mail.sync.apply enforces.
        const parsed = zMailSyncApplyInput.parse(input);
        applyCalls.push(parsed);
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;
    return { runtime, applyCalls };
  }

  it('sanitizes oversized (>254-char) and malformed addresses and falls back cleanly without 422 VALIDATION sync stall', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const ctxView = makeOAuthContext(broker, 'gmail');
    const { runtime, applyCalls } = makeContractCheckingRuntime(ctxView);

    const oversizedAddr = `${'a'.repeat(250)}@evil.example.com`;
    const attBytes = Buffer.from('hello-attachment', 'utf8');
    const attSha = createHash('sha256').update(attBytes).digest('hex');

    const rawLongIdMsg: WebmailSyncedRawMessage = {
      providerMessageId: `gm-${'m'.repeat(300)}`,
      providerThreadId: `gt-${'t'.repeat(300)}`,
      providerFolderIds: ['', 'INBOX'],
      isRead: false,
      isFlagged: false,
      isImportant: true,
      labels: ['x'.repeat(200)],
      internalDate: '2026-12-28T17:00:00+07:00',
      rawRfc822: Buffer.from('Subject: Oversized From\r\n\r\nHello', 'utf8'),
    };
    const rawMalformedFromMsg: WebmailSyncedRawMessage = {
      providerMessageId: 'gm-short-from',
      providerThreadId: 'gt-short-from',
      providerFolderIds: ['INBOX'],
      isRead: true,
      isFlagged: false,
      internalDate: '2026-12-28T10:00:00.000Z',
      rawRfc822: Buffer.from('Subject: Malformed From\r\n\r\nBody', 'utf8'),
    };
    const rawCorruptFieldMsg = {
      providerMessageId: 'gm-corrupt-dir',
      providerThreadId: 'gt-corrupt-dir',
      providerFolderIds: ['INBOX'],
      isRead: false,
      isFlagged: false,
      direction: 'not_a_valid_direction' as unknown as 'inbound',
      internalDate: '2026-12-28T11:00:00.000Z',
      rawRfc822: Buffer.from('Subject: Fallback Test\r\n\r\nBody', 'utf8'),
    } satisfies WebmailSyncedRawMessage;

    let callIdx = 0;
    const extractStub: ExtractClient = {
      async extract() {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            ok: true,
            kind: 'mail_mime',
            message: {
              from: { address: oversizedAddr, name: `${'a'.repeat(199)}😀` },
              to: [
                { address: 'a@', name: 'Too Short' },
                { address: '@nodomain.test', name: null },
                { address: 'dot@bad.', name: null },
                { address: oversizedAddr, name: 'Too Long' },
                { address: 'Valid.To@Example.COM', name: `${'b'.repeat(199)}🚀` },
              ],
              cc: [
                { address: 'x@', name: null },
                { address: 'valid-cc@example.com', name: null },
              ],
              bcc: [{ address: oversizedAddr, name: null }],
              replyTo: [
                { address: 'x@', name: null },
                { address: 'Customer@Example.com', name: 'Customer' },
                ...Array.from({ length: 30 }, (_, i) => ({ address: `extra${i}@example.com`, name: null })),
              ],
              subject: 'Oversized From',
              messageId: '<oversized@evil.test>',
              inReplyTo: null,
              references: [],
              sentAt: '2026-12-28T17:00:00+07:00',
              bodyText: 'Hello',
              sanitizedHtml: null,
              hasRemoteImages: false,
              strippedTrackingPixels: 0,
              attachments: [
                {
                  filename: 'invoice.pdf',
                  contentType: 'application/pdf',
                  sizeBytes: attBytes.byteLength,
                  sha256: attSha,
                  isInline: false,
                  contentId: 'c'.repeat(300),
                  contentBase64: attBytes.toString('base64'),
                  truncated: false,
                },
              ],
              truncatedAttachments: 0,
              automated: false,
              multipleFrom: false,
              authResults: [],
            },
          } as never;
        }
        return {
          ok: true,
          kind: 'mail_mime',
          message: {
            from: { address: 'a@', name: null },
            to: [],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: callIdx === 2 ? 'Malformed From' : 'Fallback Subject',
            messageId: null,
            inReplyTo: null,
            references: [],
            sentAt: '2026-12-28T10:00:00.000Z',
            bodyText: 'Body',
            sanitizedHtml: null,
            hasRemoteImages: false,
            strippedTrackingPixels: 0,
            attachments: [],
            truncatedAttachments: 0,
            automated: false,
            multipleFrom: false,
            authResults: [],
          },
        } as never;
      },
    };

    const gmailStub = {
      provider: 'gmail' as const,
      async syncIncremental() {
        return {
          folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
          upserts: [rawLongIdMsg, rawMalformedFromMsg, rawCorruptFieldMsg],
          deletedProviderMessageIds: [],
          flagUpdates: [],
          nextCursor: 'cursor-next-ok',
        };
      },
    } as unknown as LudyMailGmailConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: extractStub,
        broker,
        mailProviders: {
          gmail: gmailStub,
          imapSmtp: {} as LudyMailImapSmtpConnector,
          sandbox: new LudyMailSandboxConnector(),
        },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(applyCalls).toHaveLength(1);
    const batch = applyCalls[0]!;
    expect(batch.nextCursor).toBe('cursor-next-ok');
    expect(batch.messages).toHaveLength(3);

    const [first, second, third] = batch.messages;
    expect(first?.providerMessageId.length).toBeLessThanOrEqual(256);
    expect(first?.providerThreadId.length).toBeLessThanOrEqual(256);
    expect(first?.providerFolderIds).toEqual(['INBOX']);
    expect(first?.fromAddress).toBe('unknown@unknown.invalid');
    expect(first?.direction).toBe('inbound');
    // Surrogate-safe cut avoids splitting a trailing emoji at UTF-16 index 199 (Postgres jsonb safe).
    expect(first?.fromName).toBe('a'.repeat(199));
    expect(first?.fromName?.isWellFormed()).toBe(true);
    expect(first?.toAddresses).toEqual([{ email: 'valid.to@example.com', name: 'b'.repeat(199) }]);
    expect(first?.toAddresses[0]?.name?.isWellFormed()).toBe(true);
    expect(first?.ccAddresses).toEqual([{ email: 'valid-cc@example.com', name: null }]);
    expect(first?.bccAddresses).toEqual([]);
    // Reply-To is kept, cleaned and capped, since it becomes the recipients of an answer (#13785).
    expect(first?.replyToAddresses[0]).toEqual({ email: 'customer@example.com', name: 'Customer' });
    expect(first?.replyToAddresses).toHaveLength(20);
    expect(first?.sentAt).toBe('2026-12-28T10:00:00.000Z');
    expect(first?.attachments[0]?.contentId?.length).toBe(255);
    expect(first?.labels[0]?.length).toBe(100);
    expect(first?.isImportant).toBe(true);

    expect(second?.fromAddress).toBe('unknown@unknown.invalid');
    expect(second?.direction).toBe('inbound');

    // Defense-in-depth zMailSyncMessageItem.safeParse fallback emits a valid placeholder envelope.
    expect(third?.providerMessageId).toBe('gm-corrupt-dir');
    expect(third?.direction).toBe('inbound');
    expect(third?.fromAddress).toBe('unknown@unknown.invalid');
    expect(third?.subject).toBe('Fallback Subject');
    expect(third?.bodyText).toContain('validation_fallback');
  });

  it('handles Gmail permanent & exhausted-limit extract failures as placeholders and holds cursor on service busy', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const ctxView = makeOAuthContext(broker, 'gmail');

    // Case 1: Permanent extract failures (invalid & too_large) on Gmail store placeholders and advance cursor.
    {
      const { runtime, applyCalls } = makeContractCheckingRuntime(ctxView);
      const extractCalls: string[] = [];
      const extractStub: ExtractClient = {
        async extract(_kind, bytes) {
          const text = Buffer.from(bytes).toString('utf8');
          extractCalls.push(text);
          if (text.includes('CORRUPT')) {
            return { ok: false, code: 'invalid', message: 'corrupt MIME' };
          }
          return { ok: false, code: 'too_large', message: 'exceeds 40 MiB' };
        },
      };

      const gmailStub = {
        provider: 'gmail' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'gm-invalid-1',
                providerThreadId: 'gt-invalid-1',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: true,
                isImportant: true,
                internalDate: '2026-12-28T10:00:00.000Z',
                rawRfc822: Buffer.from('CORRUPT', 'utf8'),
              },
              {
                providerMessageId: 'gm-large-2',
                providerThreadId: 'gt-large-2',
                providerFolderIds: ['INBOX'],
                isRead: true,
                isFlagged: false,
                internalDate: '2026-12-28T10:05:00.000Z',
                rawRfc822: Buffer.from('TOO_LARGE', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'gm-cursor-2',
          };
        },
      } as unknown as LudyMailGmailConnector;

      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: extractStub,
          broker,
          mailProviders: {
            gmail: gmailStub,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      );

      // Permanent failures are NOT retried.
      expect(extractCalls).toHaveLength(2);
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.nextCursor).toBe('gm-cursor-2');
      expect(applyCalls[0]?.messages).toMatchObject([
        {
          providerMessageId: 'gm-invalid-1',
          providerUid: null,
          fromAddress: 'unknown@unknown.invalid',
          subject: '[Unreadable message]',
          bodyText: '[Message content could not be parsed: invalid]',
          isFlagged: true,
          isImportant: true,
        },
        {
          providerMessageId: 'gm-large-2',
          providerUid: null,
          fromAddress: 'unknown@unknown.invalid',
          subject: '[Unreadable message]',
          bodyText: '[Message content could not be parsed: too_large]',
          isRead: true,
        },
      ]);
    }

    // Case 2: Persistent input-limit timeout retries once (EXTRACT_LIMIT_RETRIES=1), then stores a placeholder
    // so subsequent messages still sync and one crafted email cannot permanently stall the mailbox.
    {
      const { runtime, applyCalls } = makeContractCheckingRuntime(ctxView);
      const extractAttempts: string[] = [];
      const extractStub: ExtractClient = {
        async extract(_kind, bytes) {
          const text = Buffer.from(bytes).toString('utf8');
          extractAttempts.push(text);
          if (text.includes('POISON_TIMEOUT')) {
            return { ok: false, code: 'timeout', message: 'parse timed out' };
          }
          return {
            ok: true,
            kind: 'mail_mime',
            message: {
              from: { address: 'alice@example.com', name: 'Alice' },
              to: [{ address: 'inbox@example.com', name: null }],
              cc: [],
              bcc: [],
              replyTo: [],
              subject: 'After Timeout',
              messageId: '<after-timeout@example.com>',
              inReplyTo: null,
              references: [],
              sentAt: '2026-12-28T10:00:00.000Z',
              bodyText: 'Delivered cleanly after poison message',
              sanitizedHtml: null,
              hasRemoteImages: false,
              strippedTrackingPixels: 0,
              attachments: [],
              truncatedAttachments: 0,
              automated: false,
              multipleFrom: false,
              authResults: [],
            },
          } as never;
        },
      };

      const gmailStub = {
        provider: 'gmail' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'gm-timeout-1',
                providerThreadId: 'gt-timeout-1',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('POISON_TIMEOUT', 'utf8'),
              },
              {
                providerMessageId: 'gm-ok-2',
                providerThreadId: 'gt-ok-2',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('GOOD_MSG_2', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'gm-cursor-after-timeout-placeholder',
          };
        },
      } as unknown as LudyMailGmailConnector;

      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: extractStub,
          broker,
          mailProviders: {
            gmail: gmailStub,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      );

      // Poison message tried twice (initial + EXTRACT_LIMIT_RETRIES=1); following message synced normally.
      expect(extractAttempts).toEqual(['POISON_TIMEOUT', 'POISON_TIMEOUT', 'GOOD_MSG_2']);
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.nextCursor).toBe('gm-cursor-after-timeout-placeholder');
      expect(applyCalls[0]?.messages).toMatchObject([
        {
          providerMessageId: 'gm-timeout-1',
          providerUid: null,
          fromAddress: 'unknown@unknown.invalid',
          subject: '[Unreadable message]',
          bodyText: '[Message content could not be parsed: timeout]',
        },
        {
          providerMessageId: 'gm-ok-2',
          subject: 'After Timeout',
        },
      ]);
    }

    // Case 3: Service failure ('busy') on second message retries once, flushes first message WITHOUT nextCursor, and throws.
    {
      const { runtime, applyCalls } = makeContractCheckingRuntime(ctxView);
      const extractAttempts: string[] = [];
      const extractStub: ExtractClient = {
        async extract(_kind, bytes) {
          const text = Buffer.from(bytes).toString('utf8');
          extractAttempts.push(text);
          if (text.includes('MSG2')) {
            return { ok: false, code: 'busy', message: 'sandbox overloaded' };
          }
          return {
            ok: true,
            kind: 'mail_mime',
            message: {
              from: { address: 'alice@example.com', name: 'Alice' },
              to: [{ address: 'inbox@example.com', name: null }],
              cc: [],
              bcc: [],
              replyTo: [],
              subject: 'First OK',
              messageId: '<m1@example.com>',
              inReplyTo: null,
              references: [],
              sentAt: '2026-12-28T10:00:00.000Z',
              bodyText: 'First OK body',
              sanitizedHtml: null,
              hasRemoteImages: false,
              strippedTrackingPixels: 0,
              attachments: [],
              truncatedAttachments: 0,
              automated: false,
              multipleFrom: false,
              authResults: [],
            },
          } as never;
        },
      };

      const gmailStub = {
        provider: 'gmail' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'gm-ok-1',
                providerThreadId: 'gt-ok-1',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('MSG1', 'utf8'),
              },
              {
                providerMessageId: 'gm-busy-2',
                providerThreadId: 'gt-busy-2',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('MSG2', 'utf8'),
              },
            ],
            deletedProviderMessageIds: ['gm-deleted-9'],
            flagUpdates: [],
            nextCursor: 'gm-cursor-must-not-commit',
          };
        },
      } as unknown as LudyMailGmailConnector;

      await expect(
        runMailSyncJob(
          {
            workerDb: {} as Db,
            runtime,
            store: makeMemoryStore(),
            extract: extractStub,
            broker,
            mailProviders: {
              gmail: gmailStub,
              imapSmtp: {} as LudyMailImapSmtpConnector,
              sandbox: new LudyMailSandboxConnector(),
            },
          },
          { orgId: ORG_ID, mailboxId: MAILBOX_ID },
        ),
      ).rejects.toMatchObject({ code: 'MAIL_EXTRACT_TRANSIENT' });

      // MSG1 extracted once; MSG2 extracted twice (initial + EXTRACT_LIMIT_RETRIES=1).
      expect(extractAttempts).toEqual(['MSG1', 'MSG2', 'MSG2']);
      // Prior message flushed safely, WITHOUT nextCursor and WITHOUT committing deletions ahead of held cursor.
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.messages.map((m) => m.providerMessageId)).toEqual(['gm-ok-1']);
      expect(applyCalls[0]?.nextCursor).toBeUndefined();
      expect(applyCalls[0]?.deletedProviderMessageIds).toEqual([]);
    }

    // Case 4: Transient timeout that succeeds on bounded retry persists message AND advances nextCursor.
    {
      const { runtime, applyCalls } = makeContractCheckingRuntime(ctxView);
      let attempts = 0;
      const extractStub: ExtractClient = {
        async extract() {
          attempts += 1;
          if (attempts === 1) {
            return { ok: false, code: 'timeout', message: 'brief spike' };
          }
          return {
            ok: true,
            kind: 'mail_mime',
            message: {
              from: { address: 'bob@example.com', name: 'Bob' },
              to: [{ address: 'inbox@example.com', name: null }],
              cc: [],
              bcc: [],
              replyTo: [],
              subject: 'Recovered on retry',
              messageId: '<bob@example.com>',
              inReplyTo: null,
              references: [],
              sentAt: '2026-12-28T10:10:00.000Z',
              bodyText: 'Recovered',
              sanitizedHtml: null,
              hasRemoteImages: false,
              strippedTrackingPixels: 0,
              attachments: [],
              truncatedAttachments: 0,
              automated: false,
              multipleFrom: false,
              authResults: [],
            },
          } as never;
        },
      };

      const gmailStub = {
        provider: 'gmail' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'gm-retry-ok',
                providerThreadId: 'gt-retry-ok',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('Subject: Retry OK', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'gm-cursor-recovered',
          };
        },
      } as unknown as LudyMailGmailConnector;

      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: extractStub,
          broker,
          mailProviders: {
            gmail: gmailStub,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      );

      expect(attempts).toBe(2);
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.nextCursor).toBe('gm-cursor-recovered');
      expect(applyCalls[0]?.messages[0]?.subject).toBe('Recovered on retry');
    }
  });

  it('handles Outlook permanent & transient extract failures (preserving refreshedCredential without advancing cursor) and IMAP parity', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);

    // Case 1: Outlook permanent 'invalid' stores placeholder envelope and advances delta cursor.
    {
      const outlookCtx = makeOAuthContext(broker, 'outlook');
      const { runtime, applyCalls } = makeContractCheckingRuntime(outlookCtx);
      const extractStub: ExtractClient = {
        async extract() {
          return { ok: false, code: 'invalid', message: 'malformed MIME' };
        },
      };
      const outlookStub = {
        provider: 'outlook' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'inbox-id', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'ol-invalid-1',
                providerThreadId: 'ol-thr-1',
                providerFolderIds: ['inbox-id'],
                isRead: false,
                isFlagged: false,
                internalDate: '2026-12-28T12:00:00.000Z',
                rawRfc822: Buffer.from('BROKEN', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'ol-delta-2',
          };
        },
      } as unknown as LudyMailOutlookConnector;

      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: extractStub,
          broker,
          mailProviders: {
            outlook: outlookStub,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      );

      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.nextCursor).toBe('ol-delta-2');
      expect(applyCalls[0]?.messages).toMatchObject([
        {
          providerMessageId: 'ol-invalid-1',
          providerUid: null,
          fromAddress: 'unknown@unknown.invalid',
          subject: '[Unreadable message]',
          bodyText: '[Message content could not be parsed: invalid]',
        },
      ]);
    }

    // Case 2: Outlook persistent 'memory' retries once, then stores placeholder and advances cursor (no permanent DoS).
    {
      const outlookCtx = makeOAuthContext(broker, 'outlook');
      const { runtime, applyCalls } = makeContractCheckingRuntime(outlookCtx);
      let extractCalls = 0;
      const extractStub: ExtractClient = {
        async extract() {
          extractCalls += 1;
          return { ok: false, code: 'memory', message: 'sandbox OOM on crafted message' };
        },
      };
      const outlookStub = {
        provider: 'outlook' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'inbox-id', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'ol-oom-1',
                providerThreadId: 'ol-thr-oom',
                providerFolderIds: ['inbox-id'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('HEAVY', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'ol-delta-after-oom',
          };
        },
      } as unknown as LudyMailOutlookConnector;

      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: extractStub,
          broker,
          mailProviders: {
            outlook: outlookStub,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      );

      expect(extractCalls).toBe(2);
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.nextCursor).toBe('ol-delta-after-oom');
      expect(applyCalls[0]?.messages).toMatchObject([
        {
          providerMessageId: 'ol-oom-1',
          providerUid: null,
          fromAddress: 'unknown@unknown.invalid',
          subject: '[Unreadable message]',
          bodyText: '[Message content could not be parsed: memory]',
        },
      ]);
    }

    // Case 3: Outlook service failure ('busy') with rotated OAuth token preserves refreshedCredential WITHOUT advancing cursor.
    {
      const nearExpiry = new Date(Date.now() + 60_000).toISOString();
      const outlookCtx = makeOAuthContext(broker, 'outlook', {
        expiresAt: nearExpiry,
        refreshToken: 'rt-old',
      });
      const { runtime, applyCalls } = makeContractCheckingRuntime(outlookCtx);
      let extractCalls = 0;
      const extractStub: ExtractClient = {
        async extract() {
          extractCalls += 1;
          return { ok: false, code: 'busy', message: 'sandbox busy' };
        },
      };
      const outlookStub = {
        provider: 'outlook' as const,
        async refreshToken() {
          return {
            kind: 'oauth' as const,
            accessToken: 'tok-fresh',
            refreshToken: 'rt-new',
            scopes: ['mail.read'],
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          };
        },
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'inbox-id', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'ol-busy-1',
                providerThreadId: 'ol-thr-busy',
                providerFolderIds: ['inbox-id'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('BUSY_MSG', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'ol-delta-must-hold',
          };
        },
      } as unknown as LudyMailOutlookConnector;

      await expect(
        runMailSyncJob(
          {
            workerDb: {} as Db,
            runtime,
            store: makeMemoryStore(),
            extract: extractStub,
            broker,
            mailProviders: {
              outlook: outlookStub,
              imapSmtp: {} as LudyMailImapSmtpConnector,
              sandbox: new LudyMailSandboxConnector(),
            },
          },
          { orgId: ORG_ID, mailboxId: MAILBOX_ID },
        ),
      ).rejects.toMatchObject({ code: 'MAIL_EXTRACT_TRANSIENT' });

      expect(extractCalls).toBe(2);
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.messages).toEqual([]);
      expect(applyCalls[0]?.folders).toEqual([]);
      expect(applyCalls[0]?.refreshedCredential).toBeDefined();
      expect(applyCalls[0]?.nextCursor).toBeUndefined();
    }

    // Case 4: IMAP folder service failure ('internal') holds imapUidnext/imapHighestmodseq & nextCursor and stops before next folder.
    {
      const imapSealed = broker.seal(
        JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
        mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
      );
      const imapCtx: MailMailboxWorkerContextView = {
        mailboxId: MAILBOX_ID,
        scope: 'private',
        ownerUserId: null,
        provider: 'imap_smtp',
        emailAddress: 'inbox@example.com',
        status: 'active',
        syncCursor: null,
        lastSyncedAt: null,
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        credential: {
          keyId: imapSealed.keyId,
          envelope: imapSealed.envelope.toString('base64'),
          tokenExpiresAt: null,
        },
      };
      const { runtime, applyCalls } = makeContractCheckingRuntime(imapCtx, { folders: [] });
      const syncedFolders: string[] = [];

      const imapStub = {
        provider: 'imap_smtp' as const,
        async verifyAndListFolders() {
          return [
            { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
            { providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 },
          ];
        },
        async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
          syncedFolders.push(folderName);
          return {
            state: {
              providerFolderId: folderName,
              uidvalidity: 77,
              uidnext: 10,
              highestmodseq: '777',
              uidvalidityReset: true,
            },
            upserts: [
              {
                providerMessageId: 'imap:INBOX:77:1',
                providerThreadId: 'imap:INBOX:77:1',
                providerFolderIds: ['INBOX'],
                providerUid: 1,
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('IMAP_INVALID', 'utf8'),
              },
              {
                providerMessageId: 'imap:INBOX:77:2',
                providerThreadId: 'imap:INBOX:77:2',
                providerFolderIds: ['INBOX'],
                providerUid: 2,
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('IMAP_INTERNAL', 'utf8'),
              },
            ],
            deletedUids: [],
            flagUpdates: [],
            nextFlagSweepOffset: 1,
            nextCondstoreAfterUid: 0,
            nextCondstoreTargetModseq: null,
            hasMore: false,
          };
        },
      } as unknown as LudyMailImapSmtpConnector;

      const extractStub: ExtractClient = {
        async extract(_kind, bytes) {
          const text = Buffer.from(bytes).toString('utf8');
          if (text === 'IMAP_INVALID') return { ok: false, code: 'invalid', message: 'bad mime' };
          return { ok: false, code: 'internal', message: 'sandbox internal error' };
        },
      };

      await expect(
        runMailSyncJob(
          {
            workerDb: {} as Db,
            runtime,
            store: makeMemoryStore(),
            extract: extractStub,
            broker,
            mailProviders: {
              imapSmtp: imapStub,
              sandbox: new LudyMailSandboxConnector(),
            },
          },
          { orgId: ORG_ID, mailboxId: MAILBOX_ID },
        ),
      ).rejects.toMatchObject({ code: 'MAIL_EXTRACT_TRANSIENT' });

      expect(syncedFolders).toEqual(['INBOX']);
      expect(applyCalls).toHaveLength(1);
      // Permanent failure UID 1 stored as placeholder; service-failed UID 2 held without committing final watermarks or cursor.
      expect(applyCalls[0]?.messages).toMatchObject([
        {
          providerMessageId: 'imap:INBOX:77:1',
          providerUid: 1,
          fromAddress: 'unknown@unknown.invalid',
          subject: '[Unreadable message]',
        },
      ]);
      expect(applyCalls[0]?.folders[0]).toMatchObject({
        providerFolderId: 'INBOX',
        imapUidvalidity: 77,
        imapUidnext: null,
        imapHighestmodseq: null,
        uidvalidityReset: true,
      });
      expect(applyCalls[0]?.nextCursor).toBeUndefined();
    }

    // Case 5: Thrown ExtractServiceError (unreachable sandbox) also holds cursor and flushes prior messages safely.
    {
      const gmailCtx = makeOAuthContext(broker, 'gmail');
      const { runtime, applyCalls } = makeContractCheckingRuntime(gmailCtx);
      const extractStub: ExtractClient = {
        async extract(_kind, bytes) {
          if (Buffer.from(bytes).toString('utf8').includes('SERVICE_DOWN')) {
            throw new ExtractServiceError('unreachable', 'crove-extract is unreachable');
          }
          return {
            ok: true,
            kind: 'mail_mime',
            message: {
              from: { address: 'ok@example.com', name: 'OK' },
              to: [{ address: 'inbox@example.com', name: null }],
              cc: [],
              bcc: [],
              replyTo: [],
              subject: 'Before Outage',
              messageId: '<before-outage@example.com>',
              inReplyTo: null,
              references: [],
              sentAt: '2026-12-28T13:00:00.000Z',
              bodyText: 'Before outage',
              sanitizedHtml: null,
              hasRemoteImages: false,
              strippedTrackingPixels: 0,
              attachments: [],
              truncatedAttachments: 0,
              automated: false,
              multipleFrom: false,
              authResults: [],
            },
          } as never;
        },
      };

      const gmailStub = {
        provider: 'gmail' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'gm-before-outage',
                providerThreadId: 'gt-before-outage',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('OK_MSG', 'utf8'),
              },
              {
                providerMessageId: 'gm-during-outage',
                providerThreadId: 'gt-during-outage',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('SERVICE_DOWN', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'gm-cursor-must-hold-service-err',
          };
        },
      } as unknown as LudyMailGmailConnector;

      await expect(
        runMailSyncJob(
          {
            workerDb: {} as Db,
            runtime,
            store: makeMemoryStore(),
            extract: extractStub,
            broker,
            mailProviders: {
              gmail: gmailStub,
              imapSmtp: {} as LudyMailImapSmtpConnector,
              sandbox: new LudyMailSandboxConnector(),
            },
          },
          { orgId: ORG_ID, mailboxId: MAILBOX_ID },
        ),
      ).rejects.toThrow(ExtractServiceError);

      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.messages.map((m) => m.providerMessageId)).toEqual(['gm-before-outage']);
      expect(applyCalls[0]?.nextCursor).toBeUndefined();
    }
  });
});

describe('mail-worker & mail module Batch 106 hardening (#13583)', () => {
  function makeOAuthCtx(
    broker: CredentialVault,
    provider: 'gmail' | 'outlook',
    opts?: { expiresAt?: string | null; refreshToken?: string | null },
  ): MailMailboxWorkerContextView {
    const sealed = broker.seal(
      JSON.stringify({
        kind: 'oauth',
        accessToken: 'tok-old',
        refreshToken: opts?.refreshToken ?? null,
        scopes: ['mail.read', 'mail.send'],
        expiresAt: opts?.expiresAt ?? null,
      }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, provider),
    );
    return {
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: null,
      provider,
      emailAddress: 'inbox@example.com',
      status: 'active',
      syncCursor: 'cursor-1',
      lastSyncedAt: null,
      imapHost: null,
      imapPort: null,
      smtpHost: null,
      smtpPort: null,
      credential: {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
        tokenExpiresAt: opts?.expiresAt ?? null,
      },
    };
  }

  function makeSyncRuntime(ctxView: MailMailboxWorkerContextView) {
    const applyCalls: MailSyncApplyInput[] = [];
    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return ctxView;
        if (name === 'mail.sync.outlook_state') {
          return { syncCursor: ctxView.syncCursor, lastSyncedAt: ctxView.lastSyncedAt, folders: [] };
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        applyCalls.push(parsed);
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;
    return { runtime, applyCalls };
  }

  it('retries extract bad_request body-stall transiently and holds cursor instead of writing [Unreadable message] placeholder', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const ctxView = makeOAuthCtx(broker, 'gmail');

    // Case 1: Transient body-stall `bad_request` succeeds on retry -> real email persisted, no placeholder.
    {
      const { runtime, applyCalls } = makeSyncRuntime(ctxView);
      let attempts = 0;
      const extractStub: ExtractClient = {
        async extract() {
          attempts += 1;
          if (attempts === 1) {
            return { ok: false, code: 'bad_request', message: 'request body sent nothing for 15000 ms' };
          }
          return {
            ok: true,
            kind: 'mail_mime',
            message: {
              from: { address: 'partner@example.com', name: 'Partner' },
              to: [{ address: 'inbox@example.com', name: null }],
              cc: [],
              bcc: [],
              replyTo: [],
              subject: 'Recovered after body stall',
              messageId: '<recovered@example.com>',
              inReplyTo: null,
              references: [],
              sentAt: '2026-12-28T10:00:00.000Z',
              bodyText: 'Full body recovered cleanly',
              sanitizedHtml: null,
              hasRemoteImages: false,
              strippedTrackingPixels: 0,
              attachments: [],
              truncatedAttachments: 0,
              automated: false,
              multipleFrom: false,
              authResults: [],
            },
          } as never;
        },
      };
      const gmailStub = {
        provider: 'gmail' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'gm-stall-recover',
                providerThreadId: 'gt-stall-recover',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('Subject: Stall Recover\r\n\r\nHi', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'cursor-after-stall-recover',
          };
        },
      } as unknown as LudyMailGmailConnector;

      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: extractStub,
          broker,
          mailProviders: {
            gmail: gmailStub,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      );

      expect(attempts).toBe(2);
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.nextCursor).toBe('cursor-after-stall-recover');
      expect(applyCalls[0]?.messages[0]?.subject).toBe('Recovered after body stall');
    }

    // Case 2: Persistent body-stall `bad_request` across retries holds cursor & throws MAIL_EXTRACT_TRANSIENT (zero placeholder).
    {
      const { runtime, applyCalls } = makeSyncRuntime(ctxView);
      const extractAttempts: string[] = [];
      const extractStub: ExtractClient = {
        async extract(_kind, bytes) {
          const text = Buffer.from(bytes).toString('utf8');
          extractAttempts.push(text);
          if (text.includes('STALL_DEADLINE')) {
            return { ok: false, code: 'bad_request', message: 'request body took longer than 60000 ms' };
          }
          return {
            ok: true,
            kind: 'mail_mime',
            message: {
              from: { address: 'alice@example.com', name: 'Alice' },
              to: [{ address: 'inbox@example.com', name: null }],
              cc: [],
              bcc: [],
              replyTo: [],
              subject: 'First Good Msg',
              messageId: '<good1@example.com>',
              inReplyTo: null,
              references: [],
              sentAt: '2026-12-28T10:00:00.000Z',
              bodyText: 'Good body',
              sanitizedHtml: null,
              hasRemoteImages: false,
              strippedTrackingPixels: 0,
              attachments: [],
              truncatedAttachments: 0,
              automated: false,
              multipleFrom: false,
              authResults: [],
            },
          } as never;
        },
      };
      const gmailStub = {
        provider: 'gmail' as const,
        async syncIncremental() {
          return {
            folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
            upserts: [
              {
                providerMessageId: 'gm-good-1',
                providerThreadId: 'gt-good-1',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('GOOD_1', 'utf8'),
              },
              {
                providerMessageId: 'gm-stall-2',
                providerThreadId: 'gt-stall-2',
                providerFolderIds: ['INBOX'],
                isRead: false,
                isFlagged: false,
                rawRfc822: Buffer.from('STALL_DEADLINE', 'utf8'),
              },
            ],
            deletedProviderMessageIds: [],
            flagUpdates: [],
            nextCursor: 'cursor-must-not-advance-on-stall',
          };
        },
      } as unknown as LudyMailGmailConnector;

      await expect(
        runMailSyncJob(
          {
            workerDb: {} as Db,
            runtime,
            store: makeMemoryStore(),
            extract: extractStub,
            broker,
            mailProviders: {
              gmail: gmailStub,
              imapSmtp: {} as LudyMailImapSmtpConnector,
              sandbox: new LudyMailSandboxConnector(),
            },
          },
          { orgId: ORG_ID, mailboxId: MAILBOX_ID },
        ),
      ).rejects.toMatchObject({ code: 'MAIL_EXTRACT_TRANSIENT' });

      expect(extractAttempts).toEqual(['GOOD_1', 'STALL_DEADLINE', 'STALL_DEADLINE']);
      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.messages.map((m) => m.providerMessageId)).toEqual(['gm-good-1']);
      expect(applyCalls[0]?.nextCursor).toBeUndefined();
    }
  });

  it('persists rotated OAuth refreshedCredential before rethrowing transient syncIncremental errors', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const nearExpiry = new Date(Date.now() + 60_000).toISOString();
    const outlookCtx = makeOAuthCtx(broker, 'outlook', {
      expiresAt: nearExpiry,
      refreshToken: 'rt-single-use-old',
    });
    const { runtime, applyCalls } = makeSyncRuntime(outlookCtx);

    const outlookStub = {
      provider: 'outlook' as const,
      async refreshToken() {
        return {
          kind: 'oauth' as const,
          accessToken: 'tok-fresh-2',
          refreshToken: 'rt-single-use-new',
          scopes: ['mail.read', 'mail.send'],
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      },
      async syncIncremental() {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'Microsoft Graph delta failed (HTTP 503)');
      },
    } as unknown as LudyMailOutlookConnector;

    await expect(
      runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: makeExtractStub(),
          broker,
          mailProviders: {
            outlook: outlookStub,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_SYNC_FAILED' });

    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]?.refreshedCredential).toBeDefined();
    expect(applyCalls[0]?.nextCursor).toBeUndefined();
    expect(applyCalls[0]?.mailboxStatus).toBeUndefined();
    // Verify the persisted sealed credential actually contains the rotated refresh token.
    const opened = broker.open(
      {
        keyId: applyCalls[0]!.refreshedCredential!.keyId,
        envelope: Buffer.from(applyCalls[0]!.refreshedCredential!.envelope, 'base64'),
      },
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'outlook'),
    );
    expect(JSON.parse(opened)).toMatchObject({
      accessToken: 'tok-fresh-2',
      refreshToken: 'rt-single-use-new',
    });
  });

  it('passes per-folder Outlook delta links from mail.sync.outlook_state and commits updates on final flush (#13917)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const baseCtx = makeOAuthCtx(broker, 'outlook');
    const outlookCtx: MailMailboxWorkerContextView = {
      ...baseCtx,
      syncCursor: JSON.stringify({
        folderDeltaLinks: {
          'inbox-1': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox-1/messages/delta?$deltatoken=legacy',
        },
      }),
    };
    const applyCalls: MailSyncApplyInput[] = [];
    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return outlookCtx;
        if (name === 'mail.sync.outlook_state') {
          return {
            syncCursor: outlookCtx.syncCursor,
            lastSyncedAt: outlookCtx.lastSyncedAt,
            folders: [
              {
                providerFolderId: 'cust-1',
                deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/cust-1/messages/delta?$deltatoken=stored',
              },
            ],
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        applyCalls.push(parsed);
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    let seenFolderDeltaLinks: Readonly<Record<string, string>> | undefined;
    const outlookStub = {
      provider: 'outlook' as const,
      async syncIncremental(
        _token: string,
        _cursor: string | null,
        opts?: { folderDeltaLinks?: Readonly<Record<string, string>> },
      ) {
        seenFolderDeltaLinks = opts?.folderDeltaLinks;
        return {
          folders: [
            { providerFolderId: 'inbox-1', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
            { providerFolderId: 'cust-1', name: 'Custom', kind: 'custom' as const, sortOrder: 100 },
          ],
          upserts: [],
          deletedProviderMessageIds: [],
          flagUpdates: [],
          folderDeltaLinks: {
            'inbox-1': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox-1/messages/delta?$deltatoken=fresh-in',
            'cust-1': 'https://graph.microsoft.com/v1.0/me/mailFolders/cust-1/messages/delta?$deltatoken=fresh-c1',
            gone: null,
          },
          nextCursor: '{}',
        };
      },
    } as unknown as LudyMailOutlookConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: {
          outlook: outlookStub,
          imapSmtp: {} as LudyMailImapSmtpConnector,
          sandbox: new LudyMailSandboxConnector(),
        },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(seenFolderDeltaLinks).toEqual({
      'cust-1': 'https://graph.microsoft.com/v1.0/me/mailFolders/cust-1/messages/delta?$deltatoken=stored',
    });
    expect(applyCalls).toHaveLength(1);
    const call = applyCalls[0]!;
    expect(call.clearedDeltaFolderIds).toEqual(['gone']);
    expect(call.expectedSyncCursor).toBe(outlookCtx.syncCursor);
    expect(call.expectedLastSyncedAt).toBe(outlookCtx.lastSyncedAt);
    expect(call.nextCursor).toBe('{}');
    expect(call.folders.find((f) => f.providerFolderId === 'inbox-1')?.deltaLink).toContain('fresh-in');
    expect(call.folders.find((f) => f.providerFolderId === 'cust-1')?.deltaLink).toContain('fresh-c1');
  });

  it('sends clearedDeltaFolderIds and only changed delta links on multi-chunk Outlook flushes (#13917)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const baseCtx = makeOAuthCtx(broker, 'outlook');
    const outlookCtx: MailMailboxWorkerContextView = { ...baseCtx, syncCursor: '{}', lastSyncedAt: '2026-12-30T00:00:00.000Z' };
    const applyCalls: MailSyncApplyInput[] = [];
    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return outlookCtx;
        if (name === 'mail.sync.outlook_state') {
          return { syncCursor: '{}', lastSyncedAt: '2026-12-30T00:00:00.000Z', folders: [] };
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        applyCalls.push(parsed);
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    const upserts = Array.from({ length: 50 }, (_, idx) => ({
      providerMessageId: `m-${idx}`,
      providerThreadId: `t-${idx}`,
      providerFolderIds: ['inbox-1'],
      rawRfc822: new Uint8Array(Buffer.from(`Subject: M${idx}\r\n\r\nHi`, 'utf8')),
      isRead: false,
      isFlagged: false,
      internalDate: '2026-12-30T01:00:00Z',
    }));
    const outlookStub = {
      provider: 'outlook' as const,
      async syncIncremental() {
        return {
          folders: [
            { providerFolderId: 'inbox-1', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
            { providerFolderId: 'unchanged', name: 'Unchanged', kind: 'custom' as const, sortOrder: 100 },
          ],
          upserts,
          deletedProviderMessageIds: [],
          flagUpdates: [],
          folderDeltaLinks: {
            'inbox-1': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox-1/messages/delta?$deltatoken=new',
            gone: null,
          },
          nextCursor: '{"customFolderOffset":1}',
        };
      },
    } as unknown as LudyMailOutlookConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: {
          outlook: outlookStub,
          imapSmtp: {} as LudyMailImapSmtpConnector,
          sandbox: new LudyMailSandboxConnector(),
        },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    const lastCall = applyCalls[applyCalls.length - 1]!;
    expect(lastCall.clearedDeltaFolderIds).toEqual(['gone']);
    expect(lastCall.expectedSyncCursor).toBe('{}');
    expect(lastCall.expectedLastSyncedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(lastCall.nextCursor).toBe('{"customFolderOffset":1}');
    if (applyCalls.length > 1) {
      expect(lastCall.folders.map((f) => f.providerFolderId)).toEqual(['inbox-1']);
    }
  });

  it('sanitizes non-conforming inbound Message-IDs on sync & reply and tracks updated_at + created_at in AI thread digest', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const ctxView = makeOAuthCtx(broker, 'gmail');
    const { runtime, applyCalls } = makeSyncRuntime(ctxView);

    const extractStub: ExtractClient = {
      async extract() {
        return {
          ok: true,
          kind: 'mail_mime',
          message: {
            from: { address: 'quirky@example.com', name: 'Quirky Mailer' },
            to: [{ address: 'inbox@example.com', name: null }],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: 'Weird Message-ID',
            messageId: 'broken-no-at-sign',
            inReplyTo: '<has space@example.com>',
            references: ['<valid-1@example.com>', 'not-a-msg-id', '<valid-1@example.com>', '<valid-2@example.com>'],
            sentAt: '2026-12-28T10:00:00.000Z',
            bodyText: 'Hello',
            sanitizedHtml: null,
            hasRemoteImages: false,
            strippedTrackingPixels: 0,
            attachments: [],
            truncatedAttachments: 0,
            automated: false,
            multipleFrom: false,
            authResults: [],
          },
        } as never;
      },
    };
    const gmailStub = {
      provider: 'gmail' as const,
      async syncIncremental() {
        return {
          folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
          upserts: [
            {
              providerMessageId: 'gm-quirky-1',
              providerThreadId: 'gt-quirky-1',
              providerFolderIds: ['INBOX'],
              isRead: false,
              isFlagged: false,
              rawRfc822: Buffer.from('Subject: Quirky\r\n\r\nHello', 'utf8'),
            },
          ],
          deletedProviderMessageIds: [],
          flagUpdates: [],
          nextCursor: 'cursor-quirky',
        };
      },
    } as unknown as LudyMailGmailConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: extractStub,
        broker,
        mailProviders: {
          gmail: gmailStub,
          imapSmtp: {} as LudyMailImapSmtpConnector,
          sandbox: new LudyMailSandboxConnector(),
        },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(applyCalls[0]?.messages[0]).toMatchObject({
      // Non-@ single token is preserved at ingest so IMAP exact-header threading stays intact,
      // while whitespace/malformed tokens are dropped and outbound replies enforce strict RFC 5322 `<local@domain>`.
      rfcMessageId: '<broken-no-at-sign>',
      inReplyTo: null,
      referencesIds: ['<valid-1@example.com>', '<not-a-msg-id>', '<valid-2@example.com>'],
    });

    // Module threading header helpers: drop non-conforming tokens, still hard-reject CR/LF (including trailing CRLF) on caller path.
    expect(sanitizeThreadingHeader('broken-no-at', 'In-Reply-To')).toBeNull();
    expect(sanitizeThreadingHeader('ok@example.com', 'In-Reply-To')).toBe('<ok@example.com>');
    const bare510 = `${'a'.repeat(499)}@ex.co.test`;
    const bare511 = `${'a'.repeat(500)}@ex.co.test`;
    expect(bare510.length).toBe(510);
    expect(bare511.length).toBe(511);
    expect(sanitizeThreadingHeader(bare510, 'In-Reply-To')).toBe(`<${bare510}>`);
    expect(sanitizeThreadingHeader(bare511, 'In-Reply-To')).toBeNull();
    expect(() => sanitizeThreadingHeader('<ok@example.com>\r\nBcc: x@y.z', 'In-Reply-To')).toThrow(/ký tự không hợp lệ/);
    expect(() => sanitizeThreadingHeader('<ok@example.com>\r\n', 'In-Reply-To')).toThrow(/ký tự không hợp lệ/);
    expect(sanitizeInboundThreadingHeader('<ok@example.com>\r\nBcc: x@y.z')).toBeNull();
    expect(sanitizeInboundThreadingHeader('<ok@example.com>\r\n')).toBeNull();

    // AI thread digest freshness excludes message.updated_at (#13578) so read/flag toggles mid-LLM call
    // do not trigger 409 MAIL_THREAD_CHANGED, while content, address, timestamp, and attachment changes still invalidate it.
    const baseRow: DigestMessageRow = {
      id: '00000000-0000-4000-8000-000000000099',
      created_at: '2026-12-28T09:00:00.000Z',
      updated_at: '2026-12-28T09:00:00.000Z',
      sent_at: '2026-12-28T09:00:00.000Z',
      direction: 'inbound',
      from_address: 'client@example.com',
      from_name: 'Client',
      to_addresses: [{ email: 'inbox@example.com', name: null }],
      cc_addresses: [],
      subject: 'Order #1',
      body_text: 'Please confirm',
    };
    const emptyAtts = new Map();
    const dBase = digestVisibleMessages([baseRow], emptyAtts);
    const dUpdated = digestVisibleMessages([{ ...baseRow, updated_at: '2026-12-28T09:05:00.000Z' }], emptyAtts);
    const dCreated = digestVisibleMessages([{ ...baseRow, created_at: '2026-12-28T09:01:00.000Z' }], emptyAtts);
    const dSent = digestVisibleMessages([{ ...baseRow, sent_at: '2026-12-28T09:02:00.000Z' }], emptyAtts);
    const dFrom = digestVisibleMessages([{ ...baseRow, from_address: 'other@example.com' }], emptyAtts);
    const dSubject = digestVisibleMessages([{ ...baseRow, subject: 'Order #2' }], emptyAtts);
    const dBody = digestVisibleMessages([{ ...baseRow, body_text: 'Updated body' }], emptyAtts);
    const dAtt = digestVisibleMessages(
      [baseRow],
      new Map([
        [
          baseRow.id,
          [{ id: '00000000-0000-4000-8000-000000000101', filename: 'inv.pdf', contentType: 'application/pdf', sizeBytes: 120 }],
        ],
      ]),
    );
    expect(dUpdated).toBe(dBase);
    expect(dCreated).not.toBe(dBase);
    expect(dSent).not.toBe(dBase);
    expect(dFrom).not.toBe(dBase);
    expect(dSubject).not.toBe(dBase);
    expect(dBody).not.toBe(dBase);
    expect(dAtt).not.toBe(dBase);
  });

  it('classifies Gmail/Outlook definite 4xx send failures as failed and 5xx/408 as ambiguous in runMailSendJob', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const gmailCtx = makeOAuthCtx(broker, 'gmail');

    const beginSendPlan: MailMessageBeginSendResult = {
      action: 'send',
      messageId: MESSAGE_ID,
      mailboxId: MAILBOX_ID,
      threadId: THREAD_ID,
      providerThreadId: null,
      externalCallKey: `mail_send:${MESSAGE_ID}:1`,
      sendAttempt: 1,
      rfcMessageId: '<msg-4xx@example.com>',
      inReplyTo: null,
      referencesIds: [],
      fromAddress: 'inbox@example.com',
      fromName: 'Inbox',
      toAddresses: [{ email: 'buyer@example.com', name: 'Buyer' }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Quote',
      bodyText: 'Hello',
      sanitizedHtmlKey: null,
      attachments: [],
    };

    const runWithError = async (sendErr: Error) => {
      const outcomes: Array<{ outcome: string; errorCode?: string | null | undefined }> = [];
      const runtime = {
        async query() {
          return gmailCtx;
        },
        async execute(name: string, input: Record<string, unknown>) {
          if (name === 'mail.message.begin_send') return beginSendPlan;
          if (name === 'mail.message.record_send') {
            outcomes.push({
              outcome: String(input.outcome),
              errorCode: input.errorCode as string | null | undefined,
            });
            return { messageId: MESSAGE_ID, status: input.outcome };
          }
          throw new Error(`unexpected execute ${name}`);
        },
      } as unknown as Runtime;

      await runMailSendJob(
        {
          runtime,
          store: makeMemoryStore(),
          broker,
          mailProviders: {
            gmail: {
              provider: 'gmail' as const,
              async sendRaw() {
                throw sendErr;
              },
            } as unknown as LudyMailGmailConnector,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, messageId: MESSAGE_ID },
      );
      return outcomes;
    };

    expect(
      await runWithError(
        new DomainError('MAILBOX_SEND_FAILED', 503, 'Gmail send failed (HTTP 400)', {
          definite: true,
          httpStatus: 400,
        }),
      ),
    ).toEqual([{ outcome: 'failed', errorCode: 'MAILBOX_SEND_FAILED' }]);

    expect(
      await runWithError(
        new DomainError('MAILBOX_SEND_FAILED', 503, 'Gmail send failed (HTTP 408)', {
          definite: false,
          httpStatus: 408,
        }),
      ),
    ).toEqual([{ outcome: 'ambiguous', errorCode: 'SEND_OUTCOME_AMBIGUOUS' }]);

    expect(
      await runWithError(
        new DomainError('MAILBOX_SEND_FAILED', 503, 'Gmail send failed (HTTP 503)', {
          definite: false,
          httpStatus: 503,
        }),
      ),
    ).toEqual([{ outcome: 'ambiguous', errorCode: 'SEND_OUTCOME_AMBIGUOUS' }]);
  });

  it('rotates IMAP starting folder via nextFolderIndex when shared mailbox budget stops between folders', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    let savedCursor: string | null = null;
    const syncedFoldersPass1: string[] = [];
    const syncedFoldersPass2: string[] = [];

    const makeCtx = (): MailMailboxWorkerContextView => ({
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: null,
      provider: 'imap_smtp',
      emailAddress: 'inbox@example.com',
      status: 'active',
      syncCursor: savedCursor,
      lastSyncedAt: null,
      imapHost: 'imap.example.com',
      imapPort: 993,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      credential: {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
        tokenExpiresAt: null,
      },
    });

    const makeRuntime = () =>
      ({
        async appOn() {
          return true;
        },
        async query(name: string) {
          if (name === 'mail.mailbox.worker_context') return makeCtx();
          if (name === 'mail.sync.imap_state') return { folders: [] };
          throw new Error(`unexpected query ${name}`);
        },
        async execute(name: string, input: MailSyncApplyInput) {
          expect(name).toBe('mail.sync.apply');
          const parsed = zMailSyncApplyInput.parse(input);
          if (parsed.nextCursor !== undefined) savedCursor = parsed.nextCursor;
          return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
        },
      }) as unknown as Runtime;

    const makeImapStub = (log: string[], delayMs: number) =>
      ({
        provider: 'imap_smtp' as const,
        async verifyAndListFolders() {
          return [
            { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
            { providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 },
            { providerFolderId: 'Archive', name: 'Archive', kind: 'archive' as const, sortOrder: 40 },
          ];
        },
        async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
          log.push(folderName);
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          return {
            state: {
              providerFolderId: folderName,
              uidvalidity: 10,
              uidnext: 2,
              highestmodseq: null,
              uidvalidityReset: false,
            },
            upserts: [],
            deletedUids: [],
            flagUpdates: [],
            nextFlagSweepOffset: 0,
            nextCondstoreAfterUid: 0,
            nextCondstoreTargetModseq: null,
            hasMore: false,
          };
        },
      }) as unknown as LudyMailImapSmtpConnector;

    // Pass 1: INBOX consumes the 25ms mailbox budget, leaving < minFolderSliceMs (15ms) -> stops cleanly & saves nextFolderIndex: 1.
    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: makeRuntime(),
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: {
          imapSmtp: makeImapStub(syncedFoldersPass1, 20),
          sandbox: new LudyMailSandboxConnector(),
        },
        imapMailboxSyncBudgetMs: 25,
        imapMinFolderSliceMs: 15,
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(syncedFoldersPass1).toEqual(['INBOX']);
    expect(JSON.parse(savedCursor ?? '{}')).toMatchObject({ v: 1, nextFolderIndex: 1 });

    // Pass 2: resumes at Sent -> Archive -> INBOX and resets nextFolderIndex once all folders finish.
    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: makeRuntime(),
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: {
          imapSmtp: makeImapStub(syncedFoldersPass2, 0),
          sandbox: new LudyMailSandboxConnector(),
        },
        imapMailboxSyncBudgetMs: 5_000,
        imapMinFolderSliceMs: 15,
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(syncedFoldersPass2).toEqual(['Sent', 'Archive', 'INBOX']);
    expect(JSON.parse(savedCursor ?? '{}')).toEqual({
      v: 1,
      flagOffsets: { INBOX: 0, Sent: 0, Archive: 0 },
    });
  });

  it('omits unmapped provider folder ids when resolving removed Gmail label folders (#13995)', () => {
    const folderIdByProvider = new Map<string, string>([
      ['Label_1', 'folder-vip'],
      ['Label_2', 'folder-urgent'],
    ]);
    const removed = resolveRemovedFolderIds(['Label_1', 'Label_missing', 'Label_2', 'Label_missing'], folderIdByProvider);
    expect([...removed]).toEqual(['folder-vip', 'folder-urgent']);
    expect(removed.has(undefined as unknown as string)).toBe(false);
  });

  it('passes pendingDeletedProviderUids on non-final flushes during multi-flush IMAP sync (#13943)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'user@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    const calls: MailSyncApplyInput[] = [];

    const ctxView: MailMailboxWorkerContextView = {
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: null,
      provider: 'imap_smtp',
      status: 'active',
      emailAddress: 'user@example.com',
      imapHost: 'imap.example.com',
      imapPort: 993,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      syncCursor: null,
      lastSyncedAt: null,
      credential: {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
        tokenExpiresAt: null,
      },
    };

    const upserts = Array.from({ length: 51 }, (_, idx) => ({
      providerMessageId: `imap:Sent:9:${10 + idx}`,
      providerThreadId: `imap-msg:m${idx}@example.com`,
      providerFolderIds: ['Sent'],
      providerUid: 10 + idx,
      rawRfc822: Buffer.from(`Message-ID: <m${idx}@example.com>\r\n\r\nhi`, 'utf8'),
      isRead: true,
      isFlagged: false,
      direction: 'outbound' as const,
    }));

    const imapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [{ providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 }];
      },
      async syncFolder() {
        return {
          state: { providerFolderId: 'Sent', uidvalidity: 9, uidnext: 100, highestmodseq: null, uidvalidityReset: false },
          upserts,
          deletedUids: [3],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return ctxView;
        if (name === 'mail.sync.imap_state') {
          return {
            folders: [
              {
                folderId: '00000000-0000-4000-8000-000000000010',
                providerFolderId: 'Sent',
                kind: 'sent',
                imapUidvalidity: 9,
                imapUidnext: 100,
                imapHighestmodseq: null,
                knownUids: [3],
              },
            ],
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        calls.push(zMailSyncApplyInput.parse(input));
        return { mailboxId: MAILBOX_ID, upserted: input.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]!.messages).toHaveLength(50);
    expect(calls[0]!.deletedProviderUids).toEqual([]);
    expect(calls[0]!.pendingDeletedProviderUids).toEqual([{ providerFolderId: 'Sent', uid: 3 }]);
    expect(calls[1]!.messages).toHaveLength(1);
    expect(calls[1]!.deletedProviderUids).toEqual([{ providerFolderId: 'Sent', uid: 3 }]);
  });

  it('runs slow IMAP Sent copies off the mail-send slot, isolates hosts, falls back inline on burst, and logs shutdown drops (#13943)', async () => {
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const makeTask = (label: string) => () =>
      new Promise<void>((resolve) => {
        started.push(label);
        resolvers.set(label, resolve);
      });

    const scheduler = createSentCopyScheduler({
      maxConcurrent: 2,
      maxPending: 2,
      maxPendingPerHost: 2,
      maxPendingBytes: 100,
    });

    // Two different hosts run in parallel immediately.
    expect(scheduler.schedule({ hostKey: 'slow-a.test', messageId: 'm1', estimatedBytes: 10, save: makeTask('a1') })).toBe(true);
    expect(scheduler.schedule({ hostKey: 'fast-b.test', messageId: 'm2', estimatedBytes: 10, save: makeTask('b1') })).toBe(true);
    expect(started).toEqual(['a1', 'b1']);

    // Second copy for the same host queues behind a1 instead of consuming the other slot or racing on the host.
    expect(scheduler.schedule({ hostKey: 'slow-a.test', messageId: 'm3', estimatedBytes: 10, save: makeTask('a2') })).toBe(true);
    expect(started).toEqual(['a1', 'b1']);

    // Backlog byte cap rejects oversized pending work so runMailSendJob falls back inline.
    expect(scheduler.schedule({ hostKey: 'slow-a.test', messageId: 'm4', estimatedBytes: 200, save: makeTask('a3') })).toBe(false);

    // Completing a1 starts a2 automatically.
    resolvers.get('a1')!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(['a1', 'b1', 'a2']);

    // Queue one more copy and verify drain logs dropped queued messageId.
    expect(scheduler.schedule({ hostKey: 'slow-a.test', messageId: 'drop-12345678', estimatedBytes: 10, save: makeTask('a4') })).toBe(true);
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      resolvers.get('b1')!();
      resolvers.get('a2')!();
      await scheduler.drain(1_000);
    } finally {
      console.warn = origWarn;
    }
    expect(warnings.some((line) => line.includes('drop-123') && line.includes('SHUTDOWN'))).toBe(true);

    // runMailSendJob resolves immediately without waiting for saveSentCopy when scheduleSentCopy accepts,
    // and falls back inline (never dropping the copy) when scheduleSentCopy returns false.
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'u@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    const ctxView: MailMailboxWorkerContextView = {
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: null,
      provider: 'imap_smtp',
      status: 'active',
      emailAddress: 'u@example.com',
      imapHost: 'imap.slow.test',
      imapPort: 993,
      smtpHost: 'smtp.slow.test',
      smtpPort: 587,
      syncCursor: null,
      lastSyncedAt: null,
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64'), tokenExpiresAt: null },
    };
    const beginSendPlan: MailMessageBeginSendResult = {
      action: 'send',
      messageId: MESSAGE_ID,
      mailboxId: MAILBOX_ID,
      threadId: THREAD_ID,
      externalCallKey: 'ext-key-13943',
      sendAttempt: 1,
      rfcMessageId: '<m-13943@example.com>',
      providerThreadId: null,
      fromAddress: 'u@example.com',
      fromName: 'User',
      toAddresses: [{ email: 'to@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Hello',
      bodyText: 'Body',
      sanitizedHtmlKey: null,
      inReplyTo: null,
      referencesIds: [],
      attachments: [],
    };
    let copyFinished = false;
    let releaseCopy!: () => void;
    const deferredCopy = new Promise<void>((resolve) => {
      releaseCopy = resolve;
    });
    const scheduled: Array<() => Promise<void>> = [];
    const imapStub = {
      provider: 'imap_smtp' as const,
      async sendRaw() {
        return { providerMessageId: 'smtp-13943', providerThreadId: null };
      },
      async saveSentCopy() {
        await deferredCopy;
        copyFinished = true;
      },
    } as unknown as LudyMailImapSmtpConnector;

    const sendRuntime = {
      async appOn() {
        return true;
      },
      async query() {
        return ctxView;
      },
      async execute(name: string) {
        if (name === 'mail.message.begin_send') return beginSendPlan;
        if (name === 'mail.message.record_send') return { messageId: MESSAGE_ID, status: 'sent' };
        throw new Error(`unexpected execute ${name}`);
      },
    } as unknown as Runtime;

    await runMailSendJob(
      {
        runtime: sendRuntime,
        store: makeMemoryStore(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
        scheduleSentCopy(req) {
          expect(req.hostKey).toBe('imap.slow.test');
          scheduled.push(req.save);
          return true;
        },
      },
      { orgId: ORG_ID, messageId: MESSAGE_ID },
    );

    expect(scheduled).toHaveLength(1);
    expect(copyFinished).toBe(false);
    const running = scheduled[0]!();
    releaseCopy();
    await running;
    expect(copyFinished).toBe(true);

    // Deferred copy re-checks mailbox liveness and skips saveSentCopy if the mailbox disconnected while queued.
    let disconnectedCopyCalls = 0;
    let currentStatus: 'active' | 'disconnected' = 'active';
    const disconnectedScheduled: Array<() => Promise<void>> = [];
    await runMailSendJob(
      {
        runtime: {
          async appOn() {
            return true;
          },
          async query() {
            return { ...ctxView, status: currentStatus };
          },
          async execute(name: string) {
            if (name === 'mail.message.begin_send') return beginSendPlan;
            if (name === 'mail.message.record_send') return { messageId: MESSAGE_ID, status: 'sent' };
            throw new Error(`unexpected execute ${name}`);
          },
        } as unknown as Runtime,
        store: makeMemoryStore(),
        broker,
        mailProviders: {
          imapSmtp: {
            provider: 'imap_smtp' as const,
            async sendRaw() {
              return { providerMessageId: 'smtp-13943-d', providerThreadId: null };
            },
            async saveSentCopy() {
              disconnectedCopyCalls += 1;
            },
          } as unknown as LudyMailImapSmtpConnector,
          sandbox: new LudyMailSandboxConnector(),
        },
        scheduleSentCopy(req) {
          disconnectedScheduled.push(req.save);
          return true;
        },
      },
      { orgId: ORG_ID, messageId: MESSAGE_ID },
    );
    currentStatus = 'disconnected';
    await disconnectedScheduled[0]!();
    expect(disconnectedCopyCalls).toBe(0);

    // Fallback path when scheduler returns false: saveSentCopy runs inline so no copy is dropped.
    let inlineCopyCalls = 0;
    await runMailSendJob(
      {
        runtime: sendRuntime,
        store: makeMemoryStore(),
        broker,
        mailProviders: {
          imapSmtp: {
            provider: 'imap_smtp' as const,
            async sendRaw() {
              return { providerMessageId: 'smtp-13943-b', providerThreadId: null };
            },
            async saveSentCopy() {
              inlineCopyCalls += 1;
            },
          } as unknown as LudyMailImapSmtpConnector,
          sandbox: new LudyMailSandboxConnector(),
        },
        scheduleSentCopy() {
          return false;
        },
      },
      { orgId: ORG_ID, messageId: MESSAGE_ID },
    );
    expect(inlineCopyCalls).toBe(1);
  });

  it('syncs IMAP user folders in bounded rotating batches after system folders, skips EXAMINE failures, and prunes stale cursor keys (#13850)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    let savedCursor: string | null = JSON.stringify({
      v: 1,
      flagOffsets: { INBOX: 0, DeletedFolder: 42 },
    });
    const customFlagsSeen = new Map<string, boolean | undefined>();
    const pass1: string[] = [];
    const pass2: string[] = [];
    let currentLog = pass1;

    const customFolders = Array.from({ length: 12 }, (_, i) => ({
      providerFolderId: `Projects/P${i}`,
      name: `Projects/P${i}`,
      kind: 'custom' as const,
      sortOrder: 100 + i,
    }));

    const ctxView = (): MailMailboxWorkerContextView => ({
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: null,
      provider: 'imap_smtp',
      emailAddress: 'inbox@example.com',
      status: 'active',
      syncCursor: savedCursor,
      lastSyncedAt: null,
      imapHost: 'imap.example.com',
      imapPort: 993,
      smtpHost: 'smtp.example.com',
      smtpPort: 587,
      credential: {
        keyId: sealed.keyId,
        envelope: sealed.envelope.toString('base64'),
        tokenExpiresAt: null,
      },
    });

    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return ctxView();
        if (name === 'mail.sync.imap_state') return { folders: [] };
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        if (parsed.nextCursor !== undefined) savedCursor = parsed.nextCursor;
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    const imapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
          { providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 },
          ...customFolders,
        ];
      },
      async syncFolder(
        _cfg: unknown,
        _sec: unknown,
        folderName: string,
        _state: unknown,
        opts?: { isCustomFolder?: boolean },
      ) {
        currentLog.push(folderName);
        customFlagsSeen.set(folderName, opts?.isCustomFolder);
        if (folderName === 'Projects/P3') {
          throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'IMAP EXAMINE failed for Projects/P3', {
            examineFailed: true,
          });
        }
        return {
          state: {
            providerFolderId: folderName,
            uidvalidity: 10,
            uidnext: 2,
            highestmodseq: null,
            uidvalidityReset: false,
          },
          upserts: [],
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const deps = {
      workerDb: {} as Db,
      runtime,
      store: makeMemoryStore(),
      extract: makeExtractStub(),
      broker,
      mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
      imapMailboxSyncBudgetMs: 5_000,
      imapMinFolderSliceMs: 15,
    };

    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(pass1).toEqual([
      'INBOX',
      'Sent',
      ...Array.from({ length: 10 }, (_, i) => `Projects/P${i}`),
    ]);
    expect(customFlagsSeen.get('INBOX')).toBe(false);
    expect(customFlagsSeen.get('Projects/P0')).toBe(true);
    const cursorAfterPass1 = JSON.parse(savedCursor ?? '{}') as {
      customFolderOffset?: number;
      flagOffsets?: Record<string, number>;
    };
    expect(cursorAfterPass1.customFolderOffset).toBe(10);
    expect(cursorAfterPass1.flagOffsets).not.toHaveProperty('DeletedFolder');

    currentLog = pass2;
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    // Pass 2 still reads INBOX & Sent first, then resumes custom folders at P10 (wrapping around cleanly, capped at 10).
    expect(pass2.slice(0, 4)).toEqual(['INBOX', 'Sent', 'Projects/P10', 'Projects/P11']);
    expect(pass2).toHaveLength(12);
  });

  it('passes pendingDeletedProviderMessageIds on non-final flushes and prunes custom folders only when foldersComplete is true (#13850)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({
        kind: 'oauth',
        accessToken: 'tok',
        refreshToken: null,
        scopes: ['Mail.ReadWrite'],
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'outlook'),
    );

    const runCase = async (foldersComplete: boolean) => {
      const calls: MailSyncApplyInput[] = [];
      const upserts = Array.from({ length: 51 }, (_, idx) => ({
        providerMessageId: `om-new-${idx}`,
        providerThreadId: `conv-${idx}`,
        providerFolderIds: ['Archive'],
        rawRfc822: Buffer.from(`Message-ID: <m-${idx}@example.com>\r\n\r\nhello`, 'utf8'),
        isRead: false,
        isFlagged: false,
        direction: 'inbound' as const,
      }));
      const runtime = {
        async appOn() {
          return true;
        },
        async query(name: string) {
          if (name === 'mail.mailbox.worker_context') {
            return {
              mailboxId: MAILBOX_ID,
              scope: 'private',
              ownerUserId: null,
              provider: 'outlook',
              emailAddress: 'u@example.com',
              status: 'active',
              syncCursor: null,
              lastSyncedAt: null,
              imapHost: null,
              imapPort: null,
              smtpHost: null,
              smtpPort: null,
              credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64'), tokenExpiresAt: null },
            } satisfies MailMailboxWorkerContextView;
          }
          if (name === 'mail.sync.outlook_state') {
            return { syncCursor: null, lastSyncedAt: null, folders: [] };
          }
          throw new Error(`unexpected query ${name}`);
        },
        async execute(name: string, input: MailSyncApplyInput) {
          expect(name).toBe('mail.sync.apply');
          calls.push(zMailSyncApplyInput.parse(input));
          return { mailboxId: MAILBOX_ID, upserted: input.messages.length, deleted: 0, flagUpdated: 0 };
        },
      } as unknown as Runtime;

      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: makeExtractStub(),
          broker,
          mailProviders: {
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
            outlook: {
              provider: 'outlook' as const,
              async syncIncremental() {
                return {
                  folders: [
                    { providerFolderId: 'inbox-1', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
                    { providerFolderId: 'Archive', name: 'Archive', kind: 'archive' as const, sortOrder: 40 },
                    { providerFolderId: 'deleted-sub', name: 'Deleted/Old', kind: 'custom' as const, sortOrder: 100 },
                  ],
                  foldersComplete,
                  skippedProviderFolderIds: ['deleted-sub'],
                  upserts,
                  deletedProviderMessageIds: ['om-old-0'],
                  flagUpdates: [],
                  nextCursor: '{"v":1}',
                };
              },
            } as unknown as NonNullable<MailProvidersBundle['outlook']>,
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      );
      return calls;
    };

    const completeCalls = await runCase(true);
    expect(completeCalls.length).toBe(2);
    expect(completeCalls[0]?.pendingDeletedProviderMessageIds).toEqual(['om-old-0']);
    expect(completeCalls[0]?.pruneMissingCustomFolders).toBeUndefined();
    expect(completeCalls[1]?.deletedProviderMessageIds).toEqual(['om-old-0']);
    expect(completeCalls[1]?.pruneMissingCustomFolders).toBe(true);
    expect(completeCalls[1]?.presentProviderFolderIds).toEqual(['inbox-1', 'Archive']);

    const incompleteCalls = await runCase(false);
    expect(incompleteCalls.length).toBe(2);
    expect(incompleteCalls[1]?.pruneMissingCustomFolders).toBeUndefined();
    expect(incompleteCalls[1]?.presentProviderFolderIds).toEqual([]);
  });

  it('skips IMAP custom folders that fail UID SEARCH, overflow, or time out before the shared deadline without blocking later folders (#13850)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    let savedCursor: string | null = null;
    const synced: string[] = [];

    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') {
          return {
            mailboxId: MAILBOX_ID,
            scope: 'private',
            ownerUserId: null,
            provider: 'imap_smtp',
            emailAddress: 'inbox@example.com',
            status: 'active',
            syncCursor: savedCursor,
            lastSyncedAt: null,
            imapHost: 'imap.example.com',
            imapPort: 993,
            smtpHost: 'smtp.example.com',
            smtpPort: 587,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64'), tokenExpiresAt: null },
          } satisfies MailMailboxWorkerContextView;
        }
        if (name === 'mail.sync.imap_state') return { folders: [] };
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        if (parsed.nextCursor !== undefined) savedCursor = parsed.nextCursor;
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    const imapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
          { providerFolderId: 'BadSearch', name: 'BadSearch', kind: 'custom' as const, sortOrder: 100 },
          { providerFolderId: 'BadOverflow', name: 'BadOverflow', kind: 'custom' as const, sortOrder: 101 },
          { providerFolderId: 'BadTimeout', name: 'BadTimeout', kind: 'custom' as const, sortOrder: 102 },
          { providerFolderId: 'BadClosed', name: 'BadClosed', kind: 'custom' as const, sortOrder: 103 },
          { providerFolderId: 'BadReset', name: 'BadReset', kind: 'custom' as const, sortOrder: 104 },
          { providerFolderId: 'GoodAfter', name: 'GoodAfter', kind: 'custom' as const, sortOrder: 105 },
        ];
      },
      async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
        synced.push(folderName);
        if (folderName === 'BadSearch') {
          throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'IMAP UID SEARCH failed');
        }
        if (folderName === 'BadOverflow') {
          throw new DomainError('MAILBOX_PROTOCOL_OVERFLOW', 503, 'IMAP SEARCH exceeded message limit');
        }
        if (folderName === 'BadTimeout') {
          throw new EgressError('timeout', 'per-folder timeout before mailbox deadline');
        }
        if (folderName === 'BadClosed') {
          throw new DomainError('MAILBOX_CONNECTION_CLOSED', 503, 'Mail server closed connection unexpectedly');
        }
        if (folderName === 'BadReset') {
          const err = new Error('read ECONNRESET') as NodeJS.ErrnoException;
          err.code = 'ECONNRESET';
          throw err;
        }
        return {
          state: {
            providerFolderId: folderName,
            uidvalidity: 10,
            uidnext: 2,
            highestmodseq: null,
            uidvalidityReset: false,
          },
          upserts: [],
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
        imapMailboxSyncBudgetMs: 30_000,
        imapMinFolderSliceMs: 15,
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(synced).toEqual(['INBOX', 'BadSearch', 'BadOverflow', 'BadTimeout', 'BadClosed', 'BadReset', 'GoodAfter']);
  });

  it('prunes missing IMAP custom folders before syncing remaining folders only when listing is complete (#13850)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );

    const runCase = async (foldersComplete: boolean) => {
      const events: string[] = [];
      const runtime = {
        async appOn() {
          return true;
        },
        async query(name: string) {
          if (name === 'mail.mailbox.worker_context') {
            return {
              mailboxId: MAILBOX_ID,
              scope: 'private',
              ownerUserId: null,
              provider: 'imap_smtp',
              emailAddress: 'inbox@example.com',
              status: 'active',
              syncCursor: null,
              lastSyncedAt: null,
              imapHost: 'imap.example.com',
              imapPort: 993,
              smtpHost: 'smtp.example.com',
              smtpPort: 587,
              credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64'), tokenExpiresAt: null },
            } satisfies MailMailboxWorkerContextView;
          }
          if (name === 'mail.sync.imap_state') {
            return {
              folders: [
                {
                  folderId: '00000000-0000-4000-8000-000000000011',
                  providerFolderId: 'INBOX',
                  kind: 'inbox',
                  imapUidvalidity: 1,
                  imapUidnext: 2,
                  imapHighestmodseq: null,
                  knownUids: [],
                },
                {
                  folderId: '00000000-0000-4000-8000-000000000012',
                  providerFolderId: 'OldName',
                  kind: 'custom',
                  imapUidvalidity: 1,
                  imapUidnext: 2,
                  imapHighestmodseq: null,
                  knownUids: [],
                },
              ],
            } satisfies MailSyncImapStateView;
          }
          throw new Error(`unexpected query ${name}`);
        },
        async execute(name: string, input: MailSyncApplyInput) {
          expect(name).toBe('mail.sync.apply');
          const parsed = zMailSyncApplyInput.parse(input);
          if (parsed.pruneMissingCustomFolders) {
            events.push(`prune:${parsed.presentProviderFolderIds.join(',')}`);
          } else {
            events.push(`sync:${parsed.folders.map((f) => f.providerFolderId).join(',')}`);
          }
          return { mailboxId: MAILBOX_ID, upserted: 0, deleted: 0, flagUpdated: 0 };
        },
      } as unknown as Runtime;

      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: makeExtractStub(),
          broker,
          mailProviders: {
            sandbox: new LudyMailSandboxConnector(),
            imapSmtp: {
              provider: 'imap_smtp' as const,
              async verifyAndListFoldersDetailed() {
                return {
                  folders: [
                    { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
                    { providerFolderId: 'NewName', name: 'NewName', kind: 'custom' as const, sortOrder: 100 },
                  ],
                  foldersComplete,
                };
              },
              async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
                events.push(`fetch:${folderName}`);
                return {
                  state: { providerFolderId: folderName, uidvalidity: 1, uidnext: 2, highestmodseq: null, uidvalidityReset: false },
                  upserts: [],
                  deletedUids: [],
                  flagUpdates: [],
                  nextFlagSweepOffset: 0,
                  nextCondstoreAfterUid: 0,
                  nextCondstoreTargetModseq: null,
                  hasMore: false,
                };
              },
            } as unknown as LudyMailImapSmtpConnector,
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      );
      return events;
    };

    expect(await runCase(true)).toEqual([
      'prune:INBOX,NewName',
      'fetch:INBOX',
      'fetch:NewName',
      'sync:NewName',
    ]);
    expect(await runCase(false)).toEqual([
      'fetch:INBOX',
      'fetch:NewName',
      'sync:NewName',
    ]);
  });

  it('does not mark mailbox needs_reauth on transient 503 MAILBOX_AUTH_FAILED greeting during custom folder sync (#13850)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    const statuses: Array<string | undefined> = [];
    const synced: string[] = [];

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: {
          async appOn() {
            return true;
          },
          async query(name: string) {
            if (name === 'mail.mailbox.worker_context') {
              return {
                mailboxId: MAILBOX_ID,
                scope: 'private',
                ownerUserId: null,
                provider: 'imap_smtp',
                emailAddress: 'inbox@example.com',
                status: 'active',
                syncCursor: null,
                lastSyncedAt: null,
                imapHost: 'imap.example.com',
                imapPort: 993,
                smtpHost: 'smtp.example.com',
                smtpPort: 587,
                credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64'), tokenExpiresAt: null },
              } satisfies MailMailboxWorkerContextView;
            }
            if (name === 'mail.sync.imap_state') return { folders: [] };
            throw new Error(`unexpected query ${name}`);
          },
          async execute(name: string, input: MailSyncApplyInput) {
            expect(name).toBe('mail.sync.apply');
            statuses.push(input.mailboxStatus);
            return { mailboxId: MAILBOX_ID, upserted: 0, deleted: 0, flagUpdated: 0 };
          },
        } as unknown as Runtime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: {
          sandbox: new LudyMailSandboxConnector(),
          imapSmtp: {
            provider: 'imap_smtp' as const,
            async verifyAndListFolders() {
              return [
                { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
                { providerFolderId: 'Projects/A', name: 'Projects/A', kind: 'custom' as const, sortOrder: 100 },
                { providerFolderId: 'Projects/B', name: 'Projects/B', kind: 'custom' as const, sortOrder: 101 },
              ];
            },
            async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
              synced.push(folderName);
              if (folderName === 'Projects/A') {
                throw new DomainError('MAILBOX_AUTH_FAILED', 503, 'Unexpected IMAP server greeting');
              }
              return {
                state: { providerFolderId: folderName, uidvalidity: 1, uidnext: 2, highestmodseq: null, uidvalidityReset: false },
                upserts: [],
                deletedUids: [],
                flagUpdates: [],
                nextFlagSweepOffset: 0,
                nextCondstoreAfterUid: 0,
                nextCondstoreTargetModseq: null,
                hasMore: false,
              };
            },
          } as unknown as LudyMailImapSmtpConnector,
        },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(synced).toEqual(['INBOX', 'Projects/A']);
    expect(statuses).not.toContain('needs_reauth');
  });

  it('does not mark mailbox needs_reauth on 401 login NO throttle during custom folder sync after INBOX succeeded (#13850)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    const statuses: Array<string | undefined> = [];
    const synced: string[] = [];

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: {
          async appOn() {
            return true;
          },
          async query(name: string) {
            if (name === 'mail.mailbox.worker_context') {
              return {
                mailboxId: MAILBOX_ID,
                scope: 'private',
                ownerUserId: null,
                provider: 'imap_smtp',
                emailAddress: 'inbox@example.com',
                status: 'active',
                syncCursor: null,
                lastSyncedAt: null,
                imapHost: 'imap.example.com',
                imapPort: 993,
                smtpHost: 'smtp.example.com',
                smtpPort: 587,
                credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64'), tokenExpiresAt: null },
              } satisfies MailMailboxWorkerContextView;
            }
            if (name === 'mail.sync.imap_state') return { folders: [] };
            throw new Error(`unexpected query ${name}`);
          },
          async execute(name: string, input: MailSyncApplyInput) {
            expect(name).toBe('mail.sync.apply');
            statuses.push(input.mailboxStatus);
            return { mailboxId: MAILBOX_ID, upserted: 0, deleted: 0, flagUpdated: 0 };
          },
        } as unknown as Runtime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: {
          sandbox: new LudyMailSandboxConnector(),
          imapSmtp: {
            provider: 'imap_smtp' as const,
            async verifyAndListFolders() {
              return [
                { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
                { providerFolderId: 'Projects/A', name: 'Projects/A', kind: 'custom' as const, sortOrder: 100 },
                { providerFolderId: 'Projects/B', name: 'Projects/B', kind: 'custom' as const, sortOrder: 101 },
              ];
            },
            async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
              synced.push(folderName);
              if (folderName === 'Projects/A') {
                throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'IMAP login rejected by server');
              }
              return {
                state: { providerFolderId: folderName, uidvalidity: 1, uidnext: 2, highestmodseq: null, uidvalidityReset: false },
                upserts: [],
                deletedUids: [],
                flagUpdates: [],
                nextFlagSweepOffset: 0,
                nextCondstoreAfterUid: 0,
                nextCondstoreTargetModseq: null,
                hasMore: false,
              };
            },
          } as unknown as LudyMailImapSmtpConnector,
        },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(synced).toEqual(['INBOX', 'Projects/A']);
    expect(statuses).not.toContain('needs_reauth');
  });

  it('binds deferred IMAP Sent copy jobs to the original mailbox identity while allowing password rotation (#13943)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealCred = (username: string, password: string) => {
      const sealed = broker.seal(
        JSON.stringify({ kind: 'imap_smtp', username, password }),
        mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
      );
      return { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64'), tokenExpiresAt: null };
    };
    const baseCtx: MailMailboxWorkerContextView = {
      mailboxId: MAILBOX_ID,
      scope: 'private',
      ownerUserId: '00000000-0000-4000-8000-000000000099',
      provider: 'imap_smtp',
      status: 'active',
      emailAddress: 'alice@example.com',
      imapHost: 'imap.shared.test',
      imapPort: 993,
      smtpHost: 'smtp.shared.test',
      smtpPort: 587,
      syncCursor: null,
      lastSyncedAt: null,
      credential: sealCred('alice@example.com', 'old-secret'),
    };
    const beginSendPlan: MailMessageBeginSendResult = {
      action: 'send',
      messageId: MESSAGE_ID,
      mailboxId: MAILBOX_ID,
      threadId: THREAD_ID,
      externalCallKey: 'ext-key-13943-id',
      sendAttempt: 1,
      rfcMessageId: '<m-13943-id@example.com>',
      providerThreadId: null,
      fromAddress: 'alice@example.com',
      fromName: 'Alice',
      toAddresses: [{ email: 'to@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Identity check',
      bodyText: 'Body',
      sanitizedHtmlKey: null,
      inReplyTo: null,
      referencesIds: [],
      attachments: [],
    };

    const runScenario = async (mutatedCtx: MailMailboxWorkerContextView) => {
      let currentCtx: MailMailboxWorkerContextView = baseCtx;
      const savedSecrets: Array<{ username: string; password: string }> = [];
      const scheduled: Array<() => Promise<void>> = [];
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      };
      try {
        await runMailSendJob(
          {
            runtime: {
              async appOn() {
                return true;
              },
              async query() {
                return currentCtx;
              },
              async execute(name: string) {
                if (name === 'mail.message.begin_send') return beginSendPlan;
                if (name === 'mail.message.record_send') return { messageId: MESSAGE_ID, status: 'sent' };
                throw new Error(`unexpected execute ${name}`);
              },
            } as unknown as Runtime,
            store: makeMemoryStore(),
            broker,
            mailProviders: {
              imapSmtp: {
                provider: 'imap_smtp' as const,
                async sendRaw() {
                  return { providerMessageId: 'smtp-13943-id', providerThreadId: null };
                },
                async saveSentCopy(_cfg: unknown, sec: { username: string; password: string }) {
                  savedSecrets.push({ username: sec.username, password: sec.password });
                },
              } as unknown as LudyMailImapSmtpConnector,
              sandbox: new LudyMailSandboxConnector(),
            },
            scheduleSentCopy(req) {
              scheduled.push(req.save);
              return true;
            },
          },
          { orgId: ORG_ID, messageId: MESSAGE_ID },
        );
        expect(scheduled).toHaveLength(1);
        currentCtx = mutatedCtx;
        await scheduled[0]!();
      } finally {
        console.warn = origWarn;
      }
      return { savedSecrets, warnings };
    };

    // Valid password rotation: same username, emailAddress, ownerUserId, scope -> uses fresh password.
    const rotated = await runScenario({
      ...baseCtx,
      credential: sealCred('alice@example.com', 'rotated-secret'),
    });
    expect(rotated.savedSecrets).toEqual([{ username: 'alice@example.com', password: 'rotated-secret' }]);
    expect(rotated.warnings).toHaveLength(0);

    // Different IMAP username on the same mailboxId/host/port/emailAddress -> skipped without logging secrets.
    const changedUsername = await runScenario({
      ...baseCtx,
      credential: sealCred('bob@example.com', 'bob-secret'),
    });
    expect(changedUsername.savedSecrets).toHaveLength(0);
    expect(changedUsername.warnings.some((line) => line.includes('mailbox identity changed'))).toBe(true);
    expect(changedUsername.warnings.every((line) => !line.includes('bob') && !line.includes('secret'))).toBe(true);

    // Case-only username change -> skipped because exact IMAP username comparison is required.
    const caseChangedUsername = await runScenario({
      ...baseCtx,
      credential: sealCred('Alice@example.com', 'old-secret'),
    });
    expect(caseChangedUsername.savedSecrets).toHaveLength(0);
    expect(caseChangedUsername.warnings.some((line) => line.includes('mailbox identity changed'))).toBe(true);

    // Changed emailAddress on the same mailboxId/host/port/username -> skipped without logging secrets.
    const changedEmail = await runScenario({
      ...baseCtx,
      emailAddress: 'bob@example.com',
    });
    expect(changedEmail.savedSecrets).toHaveLength(0);
    expect(changedEmail.warnings.some((line) => line.includes('mailbox identity changed'))).toBe(true);
    expect(changedEmail.warnings.every((line) => !line.includes('bob') && !line.includes('alice'))).toBe(true);

    // Changed ownerUserId or scope on the same mailboxId -> skipped.
    const changedOwner = await runScenario({
      ...baseCtx,
      ownerUserId: '00000000-0000-4000-8000-000000000088',
    });
    expect(changedOwner.savedSecrets).toHaveLength(0);
    expect(changedOwner.warnings.some((line) => line.includes('mailbox identity changed'))).toBe(true);

    const changedScope = await runScenario({
      ...baseCtx,
      scope: 'shared',
    });
    expect(changedScope.savedSecrets).toHaveLength(0);
    expect(changedScope.warnings.some((line) => line.includes('mailbox identity changed'))).toBe(true);
  });

  it('skips per-folder mail.sync.apply on idle IMAP passes and flushes at most one cursor/last_synced_at command (#14295)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    const systemFolders = [
      { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
      { providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 },
      { providerFolderId: 'Archive', name: 'Archive', kind: 'archive' as const, sortOrder: 30 },
      { providerFolderId: 'Trash', name: 'Trash', kind: 'trash' as const, sortOrder: 40 },
      { providerFolderId: 'Spam', name: 'Spam', kind: 'spam' as const, sortOrder: 50 },
    ];
    let customFolders = Array.from({ length: 10 }, (_, i) => ({
      providerFolderId: `Projects/P${i}`,
      name: `P${i}`,
      kind: 'custom' as const,
      sortOrder: 100 + i,
    }));
    const folderState = new Map<string, MailSyncImapStateView['folders'][number]>();
    let savedCursor: string | null = null;
    let applyCalls: MailSyncApplyInput[] = [];
    const serverState = new Map<string, { uidvalidity: number; uidnext: number; highestmodseq: string | null; uidvalidityReset: boolean; upserts: WebmailSyncedRawMessage[] }>();
    for (const f of [...systemFolders, ...customFolders]) {
      serverState.set(f.providerFolderId, { uidvalidity: 10, uidnext: 2, highestmodseq: '100', uidvalidityReset: false, upserts: [] });
    }

    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') {
          return {
            mailboxId: MAILBOX_ID,
            scope: 'private',
            ownerUserId: null,
            provider: 'imap_smtp',
            emailAddress: 'inbox@example.com',
            status: 'active',
            syncCursor: savedCursor,
            lastSyncedAt: null,
            imapHost: 'imap.example.com',
            imapPort: 993,
            smtpHost: 'smtp.example.com',
            smtpPort: 587,
            credential: {
              keyId: sealed.keyId,
              envelope: sealed.envelope.toString('base64'),
              tokenExpiresAt: null,
            },
          } satisfies MailMailboxWorkerContextView;
        }
        if (name === 'mail.sync.imap_state') {
          return { folders: [...folderState.values()] } satisfies MailSyncImapStateView;
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        applyCalls.push(parsed);
        for (const f of parsed.folders) {
          folderState.set(f.providerFolderId, {
            folderId: folderState.get(f.providerFolderId)?.folderId ?? `00000000-0000-4000-8000-${String(folderState.size + 1).padStart(12, '0')}`,
            providerFolderId: f.providerFolderId,
            kind: f.kind,
            name: f.name,
            sortOrder: f.sortOrder,
            imapUidvalidity: f.imapUidvalidity ?? null,
            imapUidnext: f.imapUidnext ?? null,
            imapHighestmodseq: f.imapHighestmodseq ?? null,
            knownUids: [],
          });
        }
        if (parsed.nextCursor !== undefined) savedCursor = parsed.nextCursor;
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    const imapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [...systemFolders, ...customFolders];
      },
      async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
        const st = serverState.get(folderName)!;
        return {
          state: {
            providerFolderId: folderName,
            uidvalidity: st.uidvalidity,
            uidnext: st.uidnext,
            highestmodseq: st.highestmodseq,
            uidvalidityReset: st.uidvalidityReset,
          },
          upserts: st.upserts,
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const deps = {
      workerDb: {} as Db,
      runtime,
      store: makeMemoryStore(),
      extract: makeExtractStub(),
      broker,
      mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
      imapMailboxSyncBudgetMs: 5_000,
      imapMinFolderSliceMs: 15,
    };

    // Pass 1: 15 brand-new folders -> 15 applies.
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(applyCalls).toHaveLength(15);

    // Pass 2: idle with zero changes -> exactly 1 lightweight flush with folders: [] (advancing last_synced_at).
    applyCalls = [];
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.folders).toEqual([]);
    expect(applyCalls[0]!.messages).toEqual([]);
    expect(applyCalls[0]!.nextCursor).toBeUndefined();

    // Pass 3: legacy state omitting optional name/sortOrder still skips idle per-folder flushes.
    const inboxPrev = folderState.get('INBOX')!;
    folderState.set('INBOX', {
      folderId: inboxPrev.folderId,
      providerFolderId: inboxPrev.providerFolderId,
      kind: inboxPrev.kind,
      imapUidvalidity: inboxPrev.imapUidvalidity,
      imapUidnext: inboxPrev.imapUidnext,
      imapHighestmodseq: inboxPrev.imapHighestmodseq,
      knownUids: [],
    });
    applyCalls = [];
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.folders).toEqual([]);
    folderState.set('INBOX', inboxPrev);

    // Pass 4: 1 new email in INBOX -> exactly 1 apply with that email and no extra idle flush.
    applyCalls = [];
    serverState.set('INBOX', {
      uidvalidity: 10,
      uidnext: 3,
      highestmodseq: '101',
      uidvalidityReset: false,
      upserts: [
        {
          providerMessageId: 'imap:INBOX:10:2',
          providerThreadId: 'imap:INBOX:10:2',
          providerFolderIds: ['INBOX'],
          providerUid: 2,
          isRead: false,
          isFlagged: false,
          rawRfc822: Buffer.from('From: a@example.com\r\nTo: inbox@example.com\r\nSubject: Hi\r\n\r\nHello', 'utf8'),
        },
      ],
    });
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.folders.map((f) => f.providerFolderId)).toEqual(['INBOX']);
    expect(applyCalls[0]!.messages).toHaveLength(1);

    // Pass 5: folder rename / uidnext / highestmodseq / sortOrder change triggers flush for only that folder.
    serverState.get('INBOX')!.upserts = [];
    customFolders = customFolders.map((f) => (f.providerFolderId === 'Projects/P0' ? { ...f, name: 'Renamed P0' } : f));
    applyCalls = [];
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.folders.map((f) => f.providerFolderId)).toEqual(['Projects/P0']);
    expect(applyCalls[0]!.folders[0]!.name).toBe('Renamed P0');

    // Pass 6: >10 idle custom folders rotates customFolderOffset in one lightweight flush.
    const extraCustom = Array.from({ length: 2 }, (_, i) => {
      const f = { providerFolderId: `Projects/P${10 + i}`, name: `P${10 + i}`, kind: 'custom' as const, sortOrder: 110 + i };
      serverState.set(f.providerFolderId, { uidvalidity: 10, uidnext: 2, highestmodseq: '100', uidvalidityReset: false, upserts: [] });
      folderState.set(f.providerFolderId, {
        folderId: `00000000-0000-4000-8000-${String(folderState.size + 1).padStart(12, '0')}`,
        providerFolderId: f.providerFolderId,
        kind: f.kind,
        name: f.name,
        sortOrder: f.sortOrder,
        imapUidvalidity: 10,
        imapUidnext: 2,
        imapHighestmodseq: '100',
        knownUids: [],
      });
      return f;
    });
    customFolders = [...customFolders, ...extraCustom];
    applyCalls = [];
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.folders).toEqual([]);
    expect(JSON.parse(applyCalls[0]!.nextCursor ?? '{}')).toMatchObject({ v: 1, customFolderOffset: 10 });
  });

  it('persists nextFolderIndex on mid-pass budget timeout even when earlier IMAP folders were unchanged (#14295)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'inbox@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    const folders = [
      { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
      { providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 },
    ];
    let savedCursor: string | null = JSON.stringify({ v: 1, flagOffsets: { INBOX: 0, Sent: 0 } });
    const applyCalls: MailSyncApplyInput[] = [];
    const synced: string[] = [];

    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') {
          return {
            mailboxId: MAILBOX_ID,
            scope: 'private',
            ownerUserId: null,
            provider: 'imap_smtp',
            emailAddress: 'inbox@example.com',
            status: 'active',
            syncCursor: savedCursor,
            lastSyncedAt: null,
            imapHost: 'imap.example.com',
            imapPort: 993,
            smtpHost: 'smtp.example.com',
            smtpPort: 587,
            credential: {
              keyId: sealed.keyId,
              envelope: sealed.envelope.toString('base64'),
              tokenExpiresAt: null,
            },
          } satisfies MailMailboxWorkerContextView;
        }
        if (name === 'mail.sync.imap_state') {
          return {
            folders: folders.map((f, i) => ({
              folderId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
              providerFolderId: f.providerFolderId,
              kind: f.kind,
              name: f.name,
              sortOrder: f.sortOrder,
              imapUidvalidity: 10,
              imapUidnext: 2,
              imapHighestmodseq: null,
              knownUids: [],
            })),
          } satisfies MailSyncImapStateView;
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        applyCalls.push(parsed);
        if (parsed.nextCursor !== undefined) savedCursor = parsed.nextCursor;
        return { mailboxId: MAILBOX_ID, upserted: 0, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    const imapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return folders;
      },
      async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
        synced.push(folderName);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          state: { providerFolderId: folderName, uidvalidity: 10, uidnext: 2, highestmodseq: null, uidvalidityReset: false },
          upserts: [],
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
        imapMailboxSyncBudgetMs: 25,
        imapMinFolderSliceMs: 15,
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(synced).toEqual(['INBOX']);
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.folders).toEqual([]);
    expect(JSON.parse(savedCursor ?? '{}')).toMatchObject({ v: 1, nextFolderIndex: 1 });
  });


  it('passes expectedSyncCursor and expectedLastSyncedAt on Outlook best-effort extraction-failure flush (#14304)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const baseCtx = makeOAuthCtx(broker, 'outlook');
    const outlookCtx: MailMailboxWorkerContextView = {
      ...baseCtx,
      syncCursor: '{"delta":"old"}',
      lastSyncedAt: '2026-12-30T00:00:00.000Z',
    };
    const applyCalls: MailSyncApplyInput[] = [];
    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return outlookCtx;
        if (name === 'mail.sync.outlook_state') {
          return {
            syncCursor: '{"delta":"old"}',
            lastSyncedAt: '2026-12-30T00:00:00.000Z',
            folders: [],
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        applyCalls.push(parsed);
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    let extractCalls = 0;
    const baseExtract = makeExtractStub();
    const failingExtract: ExtractClient = {
      async extract(kind, bytes) {
        extractCalls += 1;
        if (extractCalls === 2) {
          throw new Error('extract service unavailable');
        }
        return baseExtract.extract(kind, bytes);
      },
    };
    const outlookStub = {
      provider: 'outlook' as const,
      async syncIncremental() {
        return {
          folders: [{ providerFolderId: 'inbox-1', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }],
          upserts: [
            {
              providerMessageId: 'om-ok',
              providerThreadId: 'ot-ok',
              providerFolderIds: ['inbox-1'],
              rawRfc822: new Uint8Array(Buffer.from('Subject: Ok\r\n\r\nFirst', 'utf8')),
              isRead: false,
              isFlagged: false,
              internalDate: '2026-12-30T01:00:00Z',
            },
            {
              providerMessageId: 'om-fail',
              providerThreadId: 'ot-fail',
              providerFolderIds: ['inbox-1'],
              rawRfc822: new Uint8Array(Buffer.from('Subject: Fail\r\n\r\nSecond', 'utf8')),
              isRead: false,
              isFlagged: false,
              internalDate: '2026-12-30T01:01:00Z',
            },
          ],
          deletedProviderMessageIds: [],
          flagUpdates: [],
          nextCursor: '{"delta":"new"}',
        };
      },
    } as unknown as LudyMailOutlookConnector;

    await expect(
      runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: failingExtract,
          broker,
          extractTransientRetries: 0,
          mailProviders: {
            outlook: outlookStub,
            imapSmtp: {} as LudyMailImapSmtpConnector,
            sandbox: new LudyMailSandboxConnector(),
          },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      ),
    ).rejects.toThrow('extract service unavailable');

    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]!.messages).toHaveLength(1);
    expect(applyCalls[0]!.expectedSyncCursor).toBe('{"delta":"old"}');
    expect(applyCalls[0]!.expectedLastSyncedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(applyCalls[0]!.nextCursor).toBeUndefined();
    expect(applyCalls[0]!.mailboxStatus).toBeUndefined();
  });

  it('prevents slow IMAP system folders from starving custom folders across ticks (#14304)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'slow@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );

    const runScenario = async (systemFolders: Array<{ providerFolderId: string; name: string; kind: 'inbox' | 'sent' | 'archive'; sortOrder: number }>) => {
      let savedCursor: string | null = null;
      const passes: string[][] = [];
      const makeRuntime = () =>
        ({
          async appOn() {
            return true;
          },
          async query(name: string) {
            if (name === 'mail.mailbox.worker_context') {
              return {
                mailboxId: MAILBOX_ID,
                scope: 'private',
                ownerUserId: null,
                provider: 'imap_smtp',
                emailAddress: 'slow@example.com',
                status: 'active',
                syncCursor: savedCursor,
                lastSyncedAt: null,
                imapHost: 'imap.example.com',
                imapPort: 993,
                smtpHost: 'smtp.example.com',
                smtpPort: 587,
                credential: {
                  keyId: sealed.keyId,
                  envelope: sealed.envelope.toString('base64'),
                  tokenExpiresAt: null,
                },
              } satisfies MailMailboxWorkerContextView;
            }
            if (name === 'mail.sync.imap_state') return { folders: [] };
            throw new Error(`unexpected query ${name}`);
          },
          async execute(name: string, input: MailSyncApplyInput) {
            expect(name).toBe('mail.sync.apply');
            const parsed = zMailSyncApplyInput.parse(input);
            if (parsed.nextCursor !== undefined) savedCursor = parsed.nextCursor;
            return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
          },
        }) as unknown as Runtime;

      for (let p = 0; p < 3; p += 1) {
        const log: string[] = [];
        passes.push(log);
        const imapStub = {
          provider: 'imap_smtp' as const,
          async verifyAndListFolders() {
            return [
              ...systemFolders,
              { providerFolderId: 'Projects/A', name: 'Projects/A', kind: 'custom' as const, sortOrder: 100 },
              { providerFolderId: 'Projects/B', name: 'Projects/B', kind: 'custom' as const, sortOrder: 101 },
            ];
          },
          async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
            log.push(folderName);
            await new Promise((resolve) => setTimeout(resolve, 20));
            return {
              state: {
                providerFolderId: folderName,
                uidvalidity: 10,
                uidnext: 2,
                highestmodseq: null,
                uidvalidityReset: false,
              },
              upserts: [],
              deletedUids: [],
              flagUpdates: [],
              nextFlagSweepOffset: 0,
              nextCondstoreAfterUid: 0,
              nextCondstoreTargetModseq: null,
              hasMore: false,
            };
          },
        } as unknown as LudyMailImapSmtpConnector;

        await runMailSyncJob(
          {
            workerDb: {} as Db,
            runtime: makeRuntime(),
            store: makeMemoryStore(),
            extract: makeExtractStub(),
            broker,
            mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
            imapMailboxSyncBudgetMs: 25,
            imapMinFolderSliceMs: 15,
          },
          { orgId: ORG_ID, mailboxId: MAILBOX_ID },
        );
      }
      return { passes, savedCursor };
    };

    // Case 1: Multiple slow system folders stop before finishing all of them -> pass 2 runs a custom folder first,
    // pass 3 resumes Sent without starving either system or custom folders.
    const multi = await runScenario([
      { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
      { providerFolderId: 'Sent', name: 'Sent', kind: 'sent', sortOrder: 20 },
      { providerFolderId: 'Archive', name: 'Archive', kind: 'archive', sortOrder: 40 },
    ]);
    expect(multi.passes[0]).toEqual(['INBOX']);
    expect(multi.passes[1]).toEqual(['Projects/A']);
    expect(multi.passes[2]).toEqual(['Sent']);

    // Case 2: Single slow system folder eats the whole budget -> pass 1 marks customTurnDue,
    // pass 2 gives Projects/A a turn first, pass 3 advances cleanly to INBOX.
    const single = await runScenario([
      { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
    ]);
    expect(single.passes[0]).toEqual(['INBOX']);
    expect(single.passes[1]).toEqual(['Projects/A']);
    expect(single.passes[2]).toEqual(['INBOX']);
  });

  it('does not let an extraction failure in the custom-first slice block INBOX sync and preserves offset on throttle stop (#14304)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'custom@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );

    let savedCursor: string | null = JSON.stringify({
      v: 1,
      flagOffsets: { INBOX: 0, 'Projects/Bad': 5 },
      customTurnDue: true,
    });
    const syncedFolders: string[] = [];
    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') {
          return {
            mailboxId: MAILBOX_ID,
            scope: 'private',
            ownerUserId: null,
            provider: 'imap_smtp',
            emailAddress: 'custom@example.com',
            status: 'active',
            syncCursor: savedCursor,
            lastSyncedAt: null,
            imapHost: 'imap.example.com',
            imapPort: 993,
            smtpHost: 'smtp.example.com',
            smtpPort: 587,
            credential: {
              keyId: sealed.keyId,
              envelope: sealed.envelope.toString('base64'),
              tokenExpiresAt: null,
            },
          } satisfies MailMailboxWorkerContextView;
        }
        if (name === 'mail.sync.imap_state') return { folders: [] };
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        if (parsed.nextCursor !== undefined) savedCursor = parsed.nextCursor;
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    const imapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
          { providerFolderId: 'Projects/Bad', name: 'Projects/Bad', kind: 'custom' as const, sortOrder: 100 },
          { providerFolderId: 'Projects/Good', name: 'Projects/Good', kind: 'custom' as const, sortOrder: 101 },
        ];
      },
      async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
        syncedFolders.push(folderName);
        const upserts =
          folderName === 'Projects/Bad'
            ? [
                {
                  providerMessageId: 'imap:Projects/Bad:1:1',
                  providerThreadId: 'imap:Projects/Bad:1:1',
                  providerFolderIds: ['Projects/Bad'],
                  providerUid: 1,
                  rawRfc822: new Uint8Array(Buffer.from('Subject: Boom\r\n\r\nBad', 'utf8')),
                  isRead: false,
                  isFlagged: false,
                  internalDate: '2026-12-30T01:00:00Z',
                },
              ]
            : [];
        return {
          state: {
            providerFolderId: folderName,
            uidvalidity: 1,
            uidnext: 2,
            highestmodseq: null,
            uidvalidityReset: false,
          },
          upserts,
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: folderName === 'Projects/Bad' ? 99 : 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const baseExtract = makeExtractStub();
    const internalFailExtract: ExtractClient = {
      async extract(kind, bytes) {
        const text = Buffer.from(bytes).toString('utf8');
        if (text.includes('Boom')) {
          return { ok: false, code: 'internal', message: 'parser crashed' };
        }
        return baseExtract.extract(kind, bytes);
      },
    };

    await expect(
      runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: internalFailExtract,
          broker,
          extractTransientRetries: 0,
          mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
          imapMailboxSyncBudgetMs: 5_000,
          imapMinFolderSliceMs: 15,
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      ),
    ).rejects.toThrow();

    expect(syncedFolders).toEqual(['Projects/Bad', 'INBOX']);
    const parsedAfter = JSON.parse(savedCursor ?? '{}') as {
      customTurnDue?: boolean;
      customFolderOffset?: number;
      flagOffsets?: Record<string, number>;
    };
    expect(parsedAfter.customTurnDue).toBeUndefined();
    expect(parsedAfter.customFolderOffset).toBe(1);
    expect(parsedAfter.flagOffsets?.['Projects/Bad']).toBe(5);

    // Throttle stop on custom folder B after skipping custom folder A must still flush offset past A.
    savedCursor = JSON.stringify({ v: 1, flagOffsets: { INBOX: 0 } });
    const throttleImapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
          { providerFolderId: 'Projects/A', name: 'Projects/A', kind: 'custom' as const, sortOrder: 100 },
          { providerFolderId: 'Projects/B', name: 'Projects/B', kind: 'custom' as const, sortOrder: 101 },
        ];
      },
      async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
        if (folderName === 'Projects/A') {
          throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'EXAMINE failed');
        }
        if (folderName === 'Projects/B') {
          throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'NO [LIMIT] Throttled');
        }
        return {
          state: {
            providerFolderId: folderName,
            uidvalidity: 1,
            uidnext: 2,
            highestmodseq: null,
            uidvalidityReset: false,
          },
          upserts: [],
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;
    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime,
        store: makeMemoryStore(),
        extract: baseExtract,
        broker,
        mailProviders: { imapSmtp: throttleImapStub, sandbox: new LudyMailSandboxConnector() },
        imapMailboxSyncBudgetMs: 5_000,
        imapMinFolderSliceMs: 15,
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );
    expect((JSON.parse(savedCursor ?? '{}') as { customFolderOffset?: number }).customFolderOffset).toBe(1);

    // Custom-first skipped folder followed by INBOX EgressError('timeout') must still have cleared
    // customTurnDue and advanced customFolderOffset before INBOX ran.
    savedCursor = JSON.stringify({ v: 1, flagOffsets: { INBOX: 0 }, customTurnDue: true });
    const statusesSeen: string[] = [];
    const timeoutAfterSkipRuntime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        return runtime.query(name, { mailboxId: MAILBOX_ID }, { actor: { type: 'system', component: 'mail.sync' }, orgId: ORG_ID });
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        const parsed = zMailSyncApplyInput.parse(input);
        if (parsed.mailboxStatus) statusesSeen.push(parsed.mailboxStatus);
        if (parsed.nextCursor !== undefined) savedCursor = parsed.nextCursor;
        return { mailboxId: MAILBOX_ID, upserted: parsed.messages.length, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;
    const timeoutAfterSkipImap = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
          ...Array.from({ length: 11 }, (_, i) => ({
            providerFolderId: `Projects/P${i}`,
            name: `Projects/P${i}`,
            kind: 'custom' as const,
            sortOrder: 100 + i,
          })),
        ];
      },
      async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
        if (folderName.startsWith('Projects/')) {
          throw new DomainError('MAILBOX_SYNC_FAILED', 503, 'EXAMINE failed');
        }
        if (folderName === 'INBOX') {
          throw new EgressError('timeout', 'IMAP INBOX timed out');
        }
        return {
          state: {
            providerFolderId: folderName,
            uidvalidity: 1,
            uidnext: 2,
            highestmodseq: null,
            uidvalidityReset: false,
          },
          upserts: [],
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;
    await expect(
      runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime: timeoutAfterSkipRuntime,
          store: makeMemoryStore(),
          extract: baseExtract,
          broker,
          mailProviders: { imapSmtp: timeoutAfterSkipImap, sandbox: new LudyMailSandboxConnector() },
          imapMailboxSyncBudgetMs: 5_000,
          imapMinFolderSliceMs: 15,
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      ),
    ).rejects.toThrow('IMAP INBOX timed out');
    const afterTimeoutCursor = JSON.parse(savedCursor ?? '{}') as {
      customTurnDue?: boolean;
      customFolderOffset?: number;
    };
    expect(afterTimeoutCursor.customTurnDue).toBeUndefined();
    expect(afterTimeoutCursor.customFolderOffset).toBe(10);

    // Custom-first MAILBOX_AUTH_FAILED throttle before anything commits must NOT mark needs_reauth
    // and must clear customTurnDue so the next pass starts with INBOX.
    savedCursor = JSON.stringify({ v: 1, flagOffsets: { INBOX: 0 }, customTurnDue: true });
    statusesSeen.length = 0;
    const customFirstThrottleImap = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
          { providerFolderId: 'Projects/A', name: 'Projects/A', kind: 'custom' as const, sortOrder: 100 },
        ];
      },
      async syncFolder() {
        throw new DomainError('MAILBOX_AUTH_FAILED', 401, 'NO [LIMIT] Throttled');
      },
    } as unknown as LudyMailImapSmtpConnector;
    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: timeoutAfterSkipRuntime,
        store: makeMemoryStore(),
        extract: baseExtract,
        broker,
        mailProviders: { imapSmtp: customFirstThrottleImap, sandbox: new LudyMailSandboxConnector() },
        imapMailboxSyncBudgetMs: 5_000,
        imapMinFolderSliceMs: 15,
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );
    expect(statusesSeen).toEqual([]);
    expect((JSON.parse(savedCursor ?? '{}') as { customTurnDue?: boolean }).customTurnDue).toBeUndefined();
  });

  it('reuses a single ImapSyncSession across listing and folders and always closes it (#14296)', async () => {
    const folders = [
      { providerFolderId: 'INBOX', name: 'INBOX', kind: 'inbox' as const, sortOrder: 10 },
      { providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 },
      { providerFolderId: 'Archive', name: 'Archive', kind: 'archive' as const, sortOrder: 30 },
    ];
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'u@example.com', password: 'secret' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    const makeRuntime = () =>
      ({
        async appOn() {
          return true;
        },
        async query(name: string) {
          if (name === 'mail.mailbox.worker_context') {
            return {
              mailboxId: MAILBOX_ID,
              scope: 'private',
              ownerUserId: null,
              provider: 'imap_smtp',
              emailAddress: 'u@example.com',
              status: 'active',
              syncCursor: null,
              lastSyncedAt: null,
              imapHost: 'imap.example.com',
              imapPort: 993,
              smtpHost: 'smtp.example.com',
              smtpPort: 465,
              credential: {
                keyId: sealed.keyId,
                envelope: sealed.envelope.toString('base64'),
                tokenExpiresAt: null,
              },
            } satisfies MailMailboxWorkerContextView;
          }
          if (name === 'mail.sync.imap_state') {
            return {
              folders: folders.map((f, idx) => ({
                folderId: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
                providerFolderId: f.providerFolderId,
                name: f.name,
                kind: f.kind,
                sortOrder: f.sortOrder,
                imapUidvalidity: 10,
                imapUidnext: 2,
                imapHighestmodseq: null,
                knownUids: [],
              })),
            } satisfies MailSyncImapStateView;
          }
          throw new Error(`unexpected query ${name}`);
        },
        async execute(name: string, input: MailSyncApplyInput) {
          expect(name).toBe('mail.sync.apply');
          zMailSyncApplyInput.parse(input);
          return { mailboxId: MAILBOX_ID, upserted: 0, deleted: 0, flagUpdated: 0 };
        },
      }) as unknown as Runtime;

    // Happy path: session is opened once, lists folders, syncs all 3 folders, and closes once.
    let openCount = 0;
    let listCount = 0;
    let closeCount = 0;
    let legacyListCount = 0;
    let legacySyncCount = 0;
    const synced: string[] = [];
    const imapStub = {
      provider: 'imap_smtp' as const,
      openSyncSession() {
        openCount += 1;
        return {
          async listFoldersDetailed() {
            listCount += 1;
            return { folders, foldersComplete: true };
          },
          async syncFolder(folderName: string) {
            synced.push(folderName);
            return {
              state: { providerFolderId: folderName, uidvalidity: 10, uidnext: 2, highestmodseq: null, uidvalidityReset: false },
              upserts: [],
              deletedUids: [],
              flagUpdates: [],
              nextFlagSweepOffset: 0,
              nextCondstoreAfterUid: 0,
              nextCondstoreTargetModseq: null,
              hasMore: false,
            };
          },
          async close() {
            closeCount += 1;
          },
        };
      },
      async verifyAndListFolders() {
        legacyListCount += 1;
        return folders;
      },
      async syncFolder() {
        legacySyncCount += 1;
        throw new Error('legacy syncFolder should not be called');
      },
    } as unknown as LudyMailImapSmtpConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: makeRuntime(),
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID },
    );

    expect(openCount).toBe(1);
    expect(listCount).toBe(1);
    expect(synced).toEqual(['INBOX', 'Sent', 'Archive']);
    expect(closeCount).toBe(1);
    expect(legacyListCount).toBe(0);
    expect(legacySyncCount).toBe(0);

    // Error path: close() still runs when syncFolder throws.
    let errCloseCount = 0;
    const failingStub = {
      provider: 'imap_smtp' as const,
      openSyncSession() {
        return {
          async listFoldersDetailed() {
            return { folders, foldersComplete: true };
          },
          async syncFolder() {
            throw new Error('boom');
          },
          async close() {
            errCloseCount += 1;
          },
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    await expect(
      runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime: makeRuntime(),
          store: makeMemoryStore(),
          extract: makeExtractStub(),
          broker,
          mailProviders: { imapSmtp: failingStub, sandbox: new LudyMailSandboxConnector() },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID },
      ),
    ).rejects.toThrow('boom');
    expect(errCloseCount).toBe(1);
  });

  it('flushes pending writebacks in writebackOnly mode and records failures without aborting the batch (#13642)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const secret = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };
    const sealed = broker.seal(JSON.stringify(secret), mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'));
    const executed: Array<{ cmd: string; input: Record<string, unknown> }> = [];
    let listCalls = 0;
    let syncCalls = 0;
    let wbCalls = 0;
    let claimCall = 0;
    const claimedItems = [
      {
        threadId: '00000000-0000-4000-8000-000000000101',
        writebackGen: 3,
        providerThreadId: 'imap:INBOX:77:10',
        pendingMoveFolderId: '00000000-0000-4000-8000-000000000201',
        pendingMoveGen: 3,
        targetFolderKind: 'archive',
        targetProviderFolderId: 'Archive',
        targetFolderMissing: false,
        removeProviderFolderIds: [],
        pendingRead: true,
        pendingReadGen: 2,
        pendingFlag: null,
        pendingFlagGen: null,
        attempts: 0,
        hasMoreMessages: false,
        nextMessageCursor: null,
        messages: [
          {
            messageId: '00000000-0000-4000-8000-000000000301',
            folderId: '00000000-0000-4000-8000-000000000200',
            folderKind: 'inbox',
            providerFolderId: 'INBOX',
            providerMessageId: 'imap:INBOX:77:10',
            providerUid: 10,
            expectedUidvalidity: 77,
            rfcMessageId: '<m1@example.com>',
            eligibleForMove: true,
            eligibleForRead: true,
            duplicateUids: [],
          },
        ],
      },
      {
        threadId: '00000000-0000-4000-8000-000000000102',
        providerThreadId: 'imap:INBOX:77:11',
        pendingMoveFolderId: null,
        pendingMoveGen: null,
        targetFolderKind: null,
        targetProviderFolderId: null,
        targetFolderMissing: false,
        removeProviderFolderIds: [],
        pendingRead: false,
        pendingReadGen: 1,
        pendingFlag: null,
        pendingFlagGen: null,
        attempts: 0,
        hasMoreMessages: false,
        nextMessageCursor: null,
        messages: [
          {
            messageId: '00000000-0000-4000-8000-000000000302',
            folderId: '00000000-0000-4000-8000-000000000200',
            folderKind: 'inbox',
            providerFolderId: 'INBOX',
            providerMessageId: 'imap:INBOX:77:11',
            providerUid: 11,
            expectedUidvalidity: 77,
            rfcMessageId: '<m2@example.com>',
            eligibleForMove: true,
            eligibleForRead: true,
            duplicateUids: [],
          },
        ],
      },
    ];
    const makeRuntime = () =>
      ({
        appOn: async () => true,
        query: async (name: string) => {
          if (name === 'mail.mailbox.worker_context') {
            return {
              mailboxId: MAILBOX_ID,
              scope: 'private',
              ownerUserId: null,
              provider: 'imap_smtp',
              emailAddress: 'u@example.com',
              status: 'active',
              syncCursor: null,
              lastSyncedAt: null,
              imapHost: 'imap.example.com',
              imapPort: 993,
              smtpHost: 'smtp.example.com',
              smtpPort: 465,
              credential: {
                keyId: sealed.keyId,
                envelope: sealed.envelope.toString('base64'),
                tokenExpiresAt: null,
              },
            } satisfies MailMailboxWorkerContextView;
          }
          return null;
        },
        execute: async (cmd: string, input: Record<string, unknown>) => {
          if (cmd === 'mail.sync.writeback_claim') {
            const next = claimedItems[claimCall++];
            return { items: next ? [next] : [] };
          }
          executed.push({ cmd, input });
          return {};
        },
      }) as unknown as Runtime;

    const imapStub = {
      provider: 'imap_smtp' as const,
      openSyncSession() {
        return {
          async listFoldersDetailed() {
            listCalls += 1;
            return { folders: [], foldersComplete: true };
          },
          async syncFolder() {
            syncCalls += 1;
            throw new Error('should not sync');
          },
          async applyThreadChanges() {
            wbCalls += 1;
            if (wbCalls === 2) {
              throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, 'temp failure', { permanent: false });
            }
            return {
              movedMessages: [
                {
                  messageId: '00000000-0000-4000-8000-000000000301',
                  providerUid: 55,
                  destinationUidvalidity: '77',
                },
              ],
            };
          },
          async close() {},
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: makeRuntime(),
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID, writebackOnly: true },
    );

    expect(listCalls).toBe(0);
    expect(syncCalls).toBe(0);
    expect(wbCalls).toBe(2);
    expect(executed).toHaveLength(2);
    expect(executed[0]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        mailboxId: MAILBOX_ID,
        threadId: '00000000-0000-4000-8000-000000000101',
        appliedMoveGen: 3,
        movedFolderId: '00000000-0000-4000-8000-000000000201',
        appliedReadGen: 2,
        movedMessages: [
          {
            messageId: '00000000-0000-4000-8000-000000000301',
            providerUid: 55,
            providerMessageId: 'imap:Archive:77:55',
          },
        ],
      },
    });
    expect(executed[1]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        mailboxId: MAILBOX_ID,
        threadId: '00000000-0000-4000-8000-000000000102',
        errorCode: 'MAILBOX_WRITEBACK_FAILED',
        permanent: false,
        appliedReadGen: 1,
      },
    });
  });

  it('defers flag ack on non-final page move-only failure and backs off deferred provider IDs (#13642)', async () => {
    const executed: Array<{ cmd: string; input: Record<string, unknown> }> = [];
    const cursor = { createdAt: '2026-10-20T00:00:00.000Z', id: '00000000-0000-4000-8000-000000000399' };
    const claimedItems = [
      {
        threadId: '00000000-0000-4000-8000-000000000111',
        writebackGen: 2,
        providerThreadId: 'imap:INBOX:77:11',
        pendingMoveFolderId: '00000000-0000-4000-8000-000000000201',
        pendingMoveGen: 2,
        targetFolderKind: 'archive',
        targetProviderFolderId: 'Archive',
        targetFolderMissing: false,
        removeProviderFolderIds: [],
        pendingRead: true,
        pendingReadGen: 1,
        pendingFlag: true,
        pendingFlagGen: 1,
        attempts: 0,
        hasMoreMessages: true,
        nextMessageCursor: cursor,
        messages: [
          {
            messageId: '00000000-0000-4000-8000-000000000311',
            folderId: '00000000-0000-4000-8000-000000000200',
            folderKind: 'inbox',
            providerFolderId: 'INBOX',
            providerMessageId: 'imap:INBOX:77:11',
            providerUid: 11,
            expectedUidvalidity: 77,
            rfcMessageId: '<m11@example.com>',
            eligibleForMove: true,
            eligibleForRead: true,
            duplicateUids: [],
          },
        ],
      },
      {
        threadId: '00000000-0000-4000-8000-000000000112',
        writebackGen: 1,
        providerThreadId: 'imap:INBOX:77:12',
        pendingMoveFolderId: '00000000-0000-4000-8000-000000000201',
        pendingMoveGen: 1,
        targetFolderKind: 'archive',
        targetProviderFolderId: 'Archive',
        targetFolderMissing: false,
        removeProviderFolderIds: [],
        pendingRead: null,
        pendingReadGen: null,
        pendingFlag: null,
        pendingFlagGen: null,
        attempts: 0,
        hasMoreMessages: false,
        nextMessageCursor: null,
        messages: [
          {
            messageId: '00000000-0000-4000-8000-000000000312',
            folderId: '00000000-0000-4000-8000-000000000200',
            folderKind: 'inbox',
            providerFolderId: 'INBOX',
            providerMessageId: 'imap:INBOX:77:12',
            providerUid: 12,
            expectedUidvalidity: 77,
            rfcMessageId: '<m12@example.com>',
            eligibleForMove: true,
            eligibleForRead: true,
            duplicateUids: [],
          },
        ],
      },
    ];
    let claimIdx = 0;
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const secret = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };
    const sealed = broker.seal(JSON.stringify(secret), mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'));
    const makeRuntime = () =>
      ({
        appOn: async () => true,
        query: async (name: string) => {
          if (name === 'mail.mailbox.worker_context') {
            return {
              mailboxId: MAILBOX_ID,
              scope: 'private',
              ownerUserId: null,
              provider: 'imap_smtp',
              emailAddress: 'u@example.com',
              status: 'active',
              syncCursor: null,
              lastSyncedAt: null,
              imapHost: 'imap.example.com',
              imapPort: 993,
              smtpHost: 'smtp.example.com',
              smtpPort: 465,
              credential: {
                keyId: sealed.keyId,
                envelope: sealed.envelope.toString('base64'),
                tokenExpiresAt: null,
              },
            } satisfies MailMailboxWorkerContextView;
          }
          return null;
        },
        execute: async (cmd: string, input: Record<string, unknown>) => {
          if (cmd === 'mail.sync.writeback_claim') {
            const next = claimIdx < claimedItems.length ? [claimedItems[claimIdx++]!] : [];
            return { items: next };
          }
          executed.push({ cmd, input });
          return {};
        },
      }) as unknown as Runtime;

    let wbCalls = 0;
    const imapStub = {
      provider: 'imap_smtp' as const,
      openSyncSession() {
        return {
          async listFoldersDetailed() {
            return { folders: [], foldersComplete: true };
          },
          async syncFolder() {
            throw new Error('should not sync');
          },
          async applyThreadChanges() {
            wbCalls += 1;
            if (wbCalls === 1) {
              throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, 'move failed after flags', {
                permanent: false,
                failedMoveOnly: true,
                flagsApplied: true,
                movedMessages: [
                  {
                    messageId: '00000000-0000-4000-8000-000000000311',
                    providerUid: 88,
                    destinationUidvalidity: '77',
                  },
                ],
              });
            }
            return {
              movedMessages: [],
              hasDeferredMessages: true,
            };
          },
          async close() {},
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: makeRuntime(),
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID, writebackOnly: true },
    );

    expect(wbCalls).toBe(2);
    expect(executed[0]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: '00000000-0000-4000-8000-000000000111',
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
        movedFolderId: '00000000-0000-4000-8000-000000000201',
        movedMessages: [
          {
            messageId: '00000000-0000-4000-8000-000000000311',
            providerUid: 88,
            providerMessageId: 'imap:Archive:77:88',
          },
        ],
      },
    });
    expect(executed[1]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: '00000000-0000-4000-8000-000000000111',
        errorCode: 'MAILBOX_WRITEBACK_FAILED',
        appliedReadGen: null,
        appliedFlagGen: null,
      },
    });
    expect(executed[2]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: '00000000-0000-4000-8000-000000000112',
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
      },
    });
    expect(executed[3]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: '00000000-0000-4000-8000-000000000112',
        errorCode: 'MAILBOX_WRITEBACK_DEFERRED_ID',
        permanent: false,
        appliedMoveGen: 1,
      },
    });
  });

  it('advances writeback pagination past unlocated moved UIDs without stalling or wiping flags (#14406)', async () => {
    const executed: Array<{ cmd: string; input: Record<string, unknown> }> = [];
    const page1Cursor = { createdAt: '2027-01-01T00:00:00.000Z', id: '00000000-0000-4000-8000-000000000321' };
    const claimedItems: MailSyncWritebackPendingView['items'] = [
      // Claim 1: intermediate page with unlocated moved UID only -> advance cursor, do not record fail.
      {
        threadId: '00000000-0000-4000-8000-000000000121',
        writebackGen: 2,
        providerThreadId: 'imap:INBOX:77:21',
        pendingMoveFolderId: '00000000-0000-4000-8000-000000000201',
        pendingMoveGen: 1,
        targetFolderKind: 'archive',
        targetProviderFolderId: 'Archive',
        targetFolderMissing: false,
        removeProviderFolderIds: [],
        pendingRead: true,
        pendingReadGen: 2,
        pendingFlag: true,
        pendingFlagGen: 3,
        attempts: 0,
        hasMoreMessages: true,
        nextMessageCursor: page1Cursor,
        messages: [
          {
            messageId: '00000000-0000-4000-8000-000000000321',
            folderId: '00000000-0000-4000-8000-000000000200',
            folderKind: 'inbox',
            providerFolderId: 'INBOX',
            providerMessageId: 'imap:INBOX:77:21',
            providerUid: 21,
            expectedUidvalidity: 77,
            rfcMessageId: '<m21@example.com>',
            eligibleForMove: true,
            eligibleForRead: true,
            duplicateUids: [],
          },
        ],
      },
      // Claim 2: final page with unlocated moved UID -> ack flags, keep move retryable, omit cursor, fail with UNLOCATED_MOVE.
      {
        threadId: '00000000-0000-4000-8000-000000000122',
        writebackGen: 3,
        providerThreadId: 'imap:INBOX:77:22',
        pendingMoveFolderId: '00000000-0000-4000-8000-000000000201',
        pendingMoveGen: 4,
        targetFolderKind: 'archive',
        targetProviderFolderId: 'Archive',
        targetFolderMissing: false,
        removeProviderFolderIds: [],
        pendingRead: true,
        pendingReadGen: 5,
        pendingFlag: false,
        pendingFlagGen: 6,
        attempts: 0,
        hasMoreMessages: false,
        nextMessageCursor: null,
        messages: [
          {
            messageId: '00000000-0000-4000-8000-000000000322',
            folderId: '00000000-0000-4000-8000-000000000200',
            folderKind: 'inbox',
            providerFolderId: 'INBOX',
            providerMessageId: 'imap:INBOX:77:22',
            providerUid: 22,
            expectedUidvalidity: 77,
            rfcMessageId: '<m22@example.com>',
            eligibleForMove: true,
            eligibleForRead: true,
            duplicateUids: [],
          },
        ],
      },
      // Claim 3: intermediate page with both unattempted (deferred) and unlocated -> hold cursor and record DEFERRED_ID.
      {
        threadId: '00000000-0000-4000-8000-000000000123',
        writebackGen: 4,
        providerThreadId: 'imap:INBOX:77:23',
        pendingMoveFolderId: '00000000-0000-4000-8000-000000000201',
        pendingMoveGen: 7,
        targetFolderKind: 'archive',
        targetProviderFolderId: 'Archive',
        targetFolderMissing: false,
        removeProviderFolderIds: [],
        pendingRead: true,
        pendingReadGen: 8,
        pendingFlag: true,
        pendingFlagGen: 9,
        attempts: 0,
        hasMoreMessages: true,
        nextMessageCursor: page1Cursor,
        messages: [
          {
            messageId: '00000000-0000-4000-8000-000000000323',
            folderId: '00000000-0000-4000-8000-000000000200',
            folderKind: 'inbox',
            providerFolderId: 'INBOX',
            providerMessageId: 'imap:INBOX:77:23',
            providerUid: 23,
            expectedUidvalidity: 77,
            rfcMessageId: '<m23@example.com>',
            eligibleForMove: true,
            eligibleForRead: true,
            duplicateUids: [],
          },
        ],
      },
    ];
    let claimIdx = 0;
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const secret = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };
    const sealed = broker.seal(JSON.stringify(secret), mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'));
    const makeRuntime = () =>
      ({
        appOn: async () => true,
        query: async (name: string) => {
          if (name === 'mail.mailbox.worker_context') {
            return {
              mailboxId: MAILBOX_ID,
              scope: 'private',
              ownerUserId: null,
              provider: 'imap_smtp',
              emailAddress: 'u@example.com',
              status: 'active',
              syncCursor: null,
              lastSyncedAt: null,
              imapHost: 'imap.example.com',
              imapPort: 993,
              smtpHost: 'smtp.example.com',
              smtpPort: 465,
              credential: {
                keyId: sealed.keyId,
                envelope: sealed.envelope.toString('base64'),
                tokenExpiresAt: null,
              },
            } satisfies MailMailboxWorkerContextView;
          }
          return null;
        },
        execute: async (cmd: string, input: Record<string, unknown>) => {
          if (cmd === 'mail.sync.writeback_claim') {
            const next = claimIdx < claimedItems.length ? [claimedItems[claimIdx++]!] : [];
            return { items: next };
          }
          executed.push({ cmd, input });
          return {};
        },
      }) as unknown as Runtime;

    let wbCalls = 0;
    const imapStub = {
      provider: 'imap_smtp' as const,
      openSyncSession() {
        return {
          async listFoldersDetailed() {
            return { folders: [], foldersComplete: true };
          },
          async syncFolder() {
            throw new Error('should not sync');
          },
          async applyThreadChanges() {
            wbCalls += 1;
            if (wbCalls === 1) {
              return {
                movedMessages: [
                  {
                    messageId: '00000000-0000-4000-8000-000000000321',
                    providerUid: 91,
                    destinationUidvalidity: '77',
                  },
                ],
                hasUnlocatedMovedMessages: true,
              };
            }
            if (wbCalls === 2) {
              return {
                movedMessages: [],
                hasUnlocatedMovedMessages: true,
              };
            }
            return {
              movedMessages: [],
              hasDeferredMessages: true,
              hasUnlocatedMovedMessages: true,
            };
          },
          async close() {},
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: makeRuntime(),
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID, writebackOnly: true },
    );

    expect(wbCalls).toBe(3);
    expect(executed).toHaveLength(5);
    expect(executed[0]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: '00000000-0000-4000-8000-000000000121',
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
        nextMessageCursor: page1Cursor,
        movedFolderId: '00000000-0000-4000-8000-000000000201',
        movedMessages: [
          {
            messageId: '00000000-0000-4000-8000-000000000321',
            providerUid: 91,
            providerMessageId: 'imap:Archive:77:91',
          },
        ],
      },
    });
    expect(executed[1]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: '00000000-0000-4000-8000-000000000122',
        appliedMoveGen: null,
        appliedReadGen: 5,
        appliedFlagGen: 6,
      },
    });
    expect(executed[1]!.input).not.toHaveProperty('nextMessageCursor');
    expect(executed[2]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: '00000000-0000-4000-8000-000000000122',
        errorCode: 'MAILBOX_WRITEBACK_UNLOCATED_MOVE',
        permanent: false,
        appliedMoveGen: 4,
        appliedReadGen: null,
        appliedFlagGen: null,
      },
    });
    expect(executed[3]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: '00000000-0000-4000-8000-000000000123',
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
      },
    });
    expect(executed[3]!.input).not.toHaveProperty('nextMessageCursor');
    expect(executed[4]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: '00000000-0000-4000-8000-000000000123',
        errorCode: 'MAILBOX_WRITEBACK_DEFERRED_ID',
        permanent: false,
        appliedMoveGen: 7,
        appliedReadGen: 8,
        appliedFlagGen: 9,
      },
    });
  });

  it('tracks hasUnlocatedMovedMessages per thread across IMAP move pages without falsely acking appliedMoveGen (#14447)', async () => {
    const executed: Array<{ cmd: string; input: Record<string, unknown> }> = [];
    const warnings: string[] = [];
    const page1Cursor = { createdAt: '2027-01-01T00:00:00.000Z', id: '00000000-0000-4000-8000-000000000401' };
    const page2Cursor = { createdAt: '2027-01-01T00:05:00.000Z', id: '00000000-0000-4000-8000-000000000402' };
    const thread1 = '00000000-0000-4000-8000-000000000131';
    const thread2 = '00000000-0000-4000-8000-000000000132';
    const thread3 = '00000000-0000-4000-8000-000000000133';
    const thread4 = '00000000-0000-4000-8000-000000000134';
    const thread5 = '00000000-0000-4000-8000-000000000135';
    const makeMsg = (id: string, uid: number) => ({
      messageId: id,
      folderId: '00000000-0000-4000-8000-000000000200',
      folderKind: 'inbox' as const,
      providerFolderId: 'INBOX',
      providerMessageId: `imap:INBOX:77:${uid}`,
      providerUid: uid,
      expectedUidvalidity: 77,
      rfcMessageId: `<m${uid}@example.com>`,
      eligibleForMove: true,
      eligibleForRead: true,
      duplicateUids: [],
    });
    const makeItem = (
      overrides: Partial<MailSyncWritebackPendingView['items'][number]> & {
        threadId: string;
        pendingMoveGen: number | null;
      },
    ): MailSyncWritebackPendingView['items'][number] => ({
      writebackGen: 10,
      providerThreadId: `imap:INBOX:77:${overrides.threadId.slice(-3)}`,
      pendingMoveFolderId: '00000000-0000-4000-8000-000000000201',
      targetFolderKind: 'archive',
      targetProviderFolderId: 'Archive',
      targetFolderMissing: false,
      removeProviderFolderIds: [],
      pendingRead: true,
      pendingReadGen: 2,
      pendingFlag: true,
      pendingFlagGen: 3,
      attempts: 0,
      hasMoreMessages: false,
      nextMessageCursor: null,
      messages: [makeMsg('00000000-0000-4000-8000-000000000401', 41)],
      ...overrides,
    });

    const claimedItems: MailSyncWritebackPendingView['items'] = [
      // 1. thread1 page 1 (hasMore): unlocated moved UID -> record per-thread pendingMoveGen=1, advance cursor, warn once.
      makeItem({
        threadId: thread1,
        pendingMoveGen: 1,
        hasMoreMessages: true,
        nextMessageCursor: page1Cursor,
        messages: [makeMsg('00000000-0000-4000-8000-000000000401', 41)],
      }),
      // 2. Interleaved thread2 (clean single-page move): must ack appliedMoveGen=5 cleanly (per-thread isolation).
      makeItem({
        threadId: thread2,
        pendingMoveGen: 5,
        pendingReadGen: 6,
        pendingFlagGen: 7,
        messages: [makeMsg('00000000-0000-4000-8000-000000000402', 42)],
      }),
      // 3. thread1 page 2 (intermediate clean page): preserves prior unlocated state without duplicate warning, advances cursor.
      makeItem({
        threadId: thread1,
        pendingMoveGen: 1,
        hasMoreMessages: true,
        nextMessageCursor: page2Cursor,
        messages: [makeMsg('00000000-0000-4000-8000-000000000403', 43)],
      }),
      // 4. thread1 page 3 (final clean page): must NOT ack appliedMoveGen, MUST ack flags, persist movedMessages,
      //    rewind nextMessageCursor to null, and record MAILBOX_WRITEBACK_UNLOCATED_MOVE.
      makeItem({
        threadId: thread1,
        pendingMoveGen: 1,
        hasMoreMessages: false,
        nextMessageCursor: null,
        messages: [makeMsg('00000000-0000-4000-8000-000000000404', 44)],
      }),
      // 5. thread3 page 1 (unlocated, gen 10) followed by newer move gen 11 (clean final page): stale gen 10 must not block gen 11.
      makeItem({
        threadId: thread3,
        pendingMoveGen: 10,
        hasMoreMessages: true,
        nextMessageCursor: page1Cursor,
        messages: [makeMsg('00000000-0000-4000-8000-000000000405', 45)],
      }),
      makeItem({
        threadId: thread3,
        writebackGen: 11,
        pendingMoveGen: 11,
        pendingReadGen: 12,
        pendingFlagGen: 13,
        hasMoreMessages: false,
        nextMessageCursor: null,
        messages: [makeMsg('00000000-0000-4000-8000-000000000406', 46)],
      }),
      // 6. thread4 page 1 (unlocated, gen 20) followed by empty final page (messages: []): must defer move ack & fail UNLOCATED_MOVE.
      makeItem({
        threadId: thread4,
        pendingMoveGen: 20,
        pendingReadGen: 21,
        pendingFlagGen: 22,
        hasMoreMessages: true,
        nextMessageCursor: page1Cursor,
        messages: [makeMsg('00000000-0000-4000-8000-000000000407', 47)],
      }),
      makeItem({
        threadId: thread4,
        pendingMoveGen: 20,
        pendingReadGen: 21,
        pendingFlagGen: 22,
        hasMoreMessages: false,
        nextMessageCursor: null,
        messages: [],
      }),
      // 7. thread5 page 1 (unlocated, gen 30) followed by throwing page 2: catch path rewinds nextMessageCursor to null.
      makeItem({
        threadId: thread5,
        pendingMoveGen: 30,
        pendingReadGen: 31,
        pendingFlagGen: 32,
        hasMoreMessages: true,
        nextMessageCursor: page1Cursor,
        messages: [makeMsg('00000000-0000-4000-8000-000000000408', 48)],
      }),
      makeItem({
        threadId: thread5,
        pendingMoveGen: 30,
        pendingReadGen: 31,
        pendingFlagGen: 32,
        hasMoreMessages: false,
        nextMessageCursor: null,
        messages: [makeMsg('00000000-0000-4000-8000-000000000409', 49)],
      }),
    ];

    let claimIdx = 0;
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const secret = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };
    const sealed = broker.seal(JSON.stringify(secret), mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'));
    const runtime = {
      appOn: async () => true,
      query: async (name: string) => {
        if (name === 'mail.mailbox.worker_context') {
          return {
            mailboxId: MAILBOX_ID,
            scope: 'private',
            ownerUserId: null,
            provider: 'imap_smtp',
            emailAddress: 'u@example.com',
            status: 'active',
            syncCursor: null,
            lastSyncedAt: null,
            imapHost: 'imap.example.com',
            imapPort: 993,
            smtpHost: 'smtp.example.com',
            smtpPort: 465,
            credential: {
              keyId: sealed.keyId,
              envelope: sealed.envelope.toString('base64'),
              tokenExpiresAt: null,
            },
          } satisfies MailMailboxWorkerContextView;
        }
        return null;
      },
      execute: async (cmd: string, input: Record<string, unknown>) => {
        if (cmd === 'mail.sync.writeback_claim') {
          const next = claimIdx < claimedItems.length ? [claimedItems[claimIdx++]!] : [];
          return { items: next };
        }
        executed.push({ cmd, input });
        return {};
      },
    } as unknown as Runtime;

    let wbCalls = 0;
    const imapStub = {
      provider: 'imap_smtp' as const,
      openSyncSession() {
        return {
          async listFoldersDetailed() {
            return { folders: [], foldersComplete: true };
          },
          async syncFolder() {
            throw new Error('should not sync');
          },
          async applyThreadChanges() {
            wbCalls += 1;
            if (wbCalls === 1) {
              // thread1 page 1: unlocated
              return { movedMessages: [], hasUnlocatedMovedMessages: true };
            }
            if (wbCalls === 2) {
              // thread2: clean
              return {
                movedMessages: [
                  { messageId: '00000000-0000-4000-8000-000000000402', providerUid: 142, destinationUidvalidity: '77' },
                ],
              };
            }
            if (wbCalls === 3) {
              // thread1 page 2: clean intermediate page
              return {
                movedMessages: [
                  { messageId: '00000000-0000-4000-8000-000000000403', providerUid: 143, destinationUidvalidity: '77' },
                ],
              };
            }
            if (wbCalls === 4) {
              // thread1 page 3: clean final page
              return {
                movedMessages: [
                  { messageId: '00000000-0000-4000-8000-000000000404', providerUid: 144, destinationUidvalidity: '77' },
                ],
              };
            }
            if (wbCalls === 5) {
              // thread3 gen 10 page 1: unlocated
              return { movedMessages: [], hasUnlocatedMovedMessages: true };
            }
            if (wbCalls === 6) {
              // thread3 gen 11 final page: clean
              return {
                movedMessages: [
                  { messageId: '00000000-0000-4000-8000-000000000406', providerUid: 146, destinationUidvalidity: '77' },
                ],
              };
            }
            if (wbCalls === 7) {
              // thread4 gen 20 page 1: unlocated (page 2 has messages: [] so applyThreadChanges is skipped)
              return { movedMessages: [], hasUnlocatedMovedMessages: true };
            }
            if (wbCalls === 8) {
              // thread5 gen 30 page 1: unlocated
              return { movedMessages: [], hasUnlocatedMovedMessages: true };
            }
            // thread5 gen 30 page 2: transient IMAP error
            throw new DomainError('MAILBOX_WRITEBACK_FAILED', 503, 'transient IMAP error', {
              permanent: false,
              failedMoveOnly: true,
              flagsApplied: false,
              movedMessages: [],
            });
          },
          async close() {},
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };
    try {
      await runMailSyncJob(
        {
          workerDb: {} as Db,
          runtime,
          store: makeMemoryStore(),
          extract: makeExtractStub(),
          broker,
          mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
        },
        { orgId: ORG_ID, mailboxId: MAILBOX_ID, writebackOnly: true },
      );
    } finally {
      console.warn = origWarn;
    }

    expect(wbCalls).toBe(9);
    // Warnings emitted only on the 4 intermediate pages that actually saw unlocated moved UIDs (not thread1 page 2).
    expect(warnings.filter((w) => w.includes('advancing past unlocated moved UID(s)'))).toHaveLength(4);

    // thread1 page 1: advance cursor, persist unlocatedMoveGen, no fail.
    expect(executed[0]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread1,
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
        nextMessageCursor: page1Cursor,
        unlocatedMoveGen: 1,
      },
    });
    // thread2: interleaved clean thread acks appliedMoveGen normally.
    expect(executed[1]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread2,
        appliedMoveGen: 5,
        appliedReadGen: 6,
        appliedFlagGen: 7,
        nextMessageCursor: null,
      },
    });
    // thread1 page 2 (intermediate clean page): advances cursor, preserves unlocatedMoveGen, still does not fail.
    expect(executed[2]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread1,
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
        nextMessageCursor: page2Cursor,
        unlocatedMoveGen: 1,
      },
    });
    // thread1 page 3 (final clean page): defers appliedMoveGen, acks flags, persists page 3 movedMessages,
    // rewinds nextMessageCursor to null, and records MAILBOX_WRITEBACK_UNLOCATED_MOVE.
    expect(executed[3]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread1,
        appliedMoveGen: null,
        appliedReadGen: 2,
        appliedFlagGen: 3,
        nextMessageCursor: null,
        movedFolderId: '00000000-0000-4000-8000-000000000201',
        movedMessages: [
          {
            messageId: '00000000-0000-4000-8000-000000000404',
            providerUid: 144,
            providerMessageId: 'imap:Archive:77:144',
          },
        ],
      },
    });
    expect(executed[4]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: thread1,
        errorCode: 'MAILBOX_WRITEBACK_UNLOCATED_MOVE',
        permanent: false,
        appliedMoveGen: 1,
        appliedReadGen: null,
        appliedFlagGen: null,
      },
    });
    // thread3: gen 10 unlocated page 1 advances; newer gen 11 clean final page acks appliedMoveGen=11 cleanly.
    expect(executed[5]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: { threadId: thread3, appliedMoveGen: null, nextMessageCursor: page1Cursor, unlocatedMoveGen: 10 },
    });
    expect(executed[6]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread3,
        appliedMoveGen: 11,
        appliedReadGen: 12,
        appliedFlagGen: 13,
        nextMessageCursor: null,
      },
    });
    // thread4: page 1 unlocated + empty final page defers appliedMoveGen, acks flags, rewinds cursor, fails UNLOCATED_MOVE.
    expect(executed[7]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: { threadId: thread4, appliedMoveGen: null, nextMessageCursor: page1Cursor, unlocatedMoveGen: 20 },
    });
    expect(executed[8]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread4,
        appliedMoveGen: null,
        appliedReadGen: 21,
        appliedFlagGen: 22,
        nextMessageCursor: null,
      },
    });
    expect(executed[9]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: thread4,
        errorCode: 'MAILBOX_WRITEBACK_UNLOCATED_MOVE',
        permanent: false,
        appliedMoveGen: 20,
        appliedReadGen: null,
        appliedFlagGen: null,
      },
    });
    // thread5: page 1 unlocated + page 2 error rewinds cursor via writeback_ack before recording writeback_fail.
    expect(executed[10]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: { threadId: thread5, appliedMoveGen: null, nextMessageCursor: page1Cursor, unlocatedMoveGen: 30 },
    });
    expect(executed[11]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread5,
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
        nextMessageCursor: null,
      },
    });
    expect(executed[12]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: thread5,
        errorCode: 'MAILBOX_WRITEBACK_FAILED',
        permanent: false,
        appliedMoveGen: 30,
        appliedReadGen: null,
        appliedFlagGen: null,
      },
    });
    expect(executed).toHaveLength(13);

    // Cross-pass / separate runMailSyncJob calls + empty intermediate page + priorUnlocatedMoved && deferred:
    // Job A runs unlocated page 1; Job B (fresh invocation with empty in-memory map) claims page 2 with
    // DB-persisted hasPriorUnlocatedMove: true (empty intermediate page -> clean final page) and a second
    // thread whose page 2 returns hasDeferredMessages: true.
    const crossJobExecuted: Array<{ cmd: string; input: Record<string, unknown> }> = [];
    const thread6 = '00000000-0000-4000-8000-000000000136';
    const thread7 = '00000000-0000-4000-8000-000000000137';
    let jobBClaims: MailSyncWritebackPendingView['items'] = [
      makeItem({
        threadId: thread6,
        pendingMoveGen: 40,
        pendingReadGen: 41,
        pendingFlagGen: 42,
        hasMoreMessages: true,
        nextMessageCursor: page1Cursor,
        messages: [makeMsg('00000000-0000-4000-8000-000000000410', 50)],
      }),
    ];
    let crossClaimIdx = 0;
    const crossRuntime = {
      appOn: async () => true,
      query: async (name: string) =>
        name === 'mail.mailbox.worker_context'
          ? ({
              mailboxId: MAILBOX_ID,
              scope: 'private',
              ownerUserId: null,
              provider: 'imap_smtp',
              emailAddress: 'u@example.com',
              status: 'active',
              syncCursor: null,
              lastSyncedAt: null,
              imapHost: 'imap.example.com',
              imapPort: 993,
              smtpHost: 'smtp.example.com',
              smtpPort: 465,
              credential: {
                keyId: sealed.keyId,
                envelope: sealed.envelope.toString('base64'),
                tokenExpiresAt: null,
              },
            } satisfies MailMailboxWorkerContextView)
          : null,
      execute: async (cmd: string, input: Record<string, unknown>) => {
        if (cmd === 'mail.sync.writeback_claim') {
          const next = crossClaimIdx < jobBClaims.length ? [jobBClaims[crossClaimIdx++]!] : [];
          return { items: next };
        }
        crossJobExecuted.push({ cmd, input });
        return {};
      },
    } as unknown as Runtime;
    let crossWbCalls = 0;
    const crossImapStub = {
      provider: 'imap_smtp' as const,
      openSyncSession() {
        return {
          async listFoldersDetailed() {
            return { folders: [], foldersComplete: true };
          },
          async syncFolder() {
            throw new Error('should not sync');
          },
          async applyThreadChanges() {
            crossWbCalls += 1;
            if (crossWbCalls === 1) {
              return { movedMessages: [], hasUnlocatedMovedMessages: true };
            }
            if (crossWbCalls === 2) {
              return {
                movedMessages: [
                  { messageId: '00000000-0000-4000-8000-000000000411', providerUid: 151, destinationUidvalidity: '77' },
                ],
              };
            }
            return { movedMessages: [], hasDeferredMessages: true };
          },
          async close() {},
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    // Job A: page 1 unlocated persists unlocatedMoveGen: 40 alongside cursor.
    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: crossRuntime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: crossImapStub, sandbox: new LudyMailSandboxConnector() },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID, writebackOnly: true },
    );

    // Job B (separate invocation): resumes thread6 via DB-persisted hasPriorUnlocatedMove: true across an empty
    // intermediate page into a clean final page, and also verifies priorUnlocatedMoved && deferred rewinds cursor.
    jobBClaims = [
      makeItem({
        threadId: thread6,
        pendingMoveGen: 40,
        pendingReadGen: 41,
        pendingFlagGen: 42,
        hasMoreMessages: true,
        nextMessageCursor: page2Cursor,
        hasPriorUnlocatedMove: true,
        messages: [],
      }),
      makeItem({
        threadId: thread6,
        pendingMoveGen: 40,
        pendingReadGen: 41,
        pendingFlagGen: 42,
        hasMoreMessages: false,
        nextMessageCursor: null,
        hasPriorUnlocatedMove: true,
        messages: [makeMsg('00000000-0000-4000-8000-000000000411', 51)],
      }),
      makeItem({
        threadId: thread7,
        pendingMoveGen: 50,
        pendingReadGen: 51,
        pendingFlagGen: 52,
        hasMoreMessages: true,
        nextMessageCursor: page2Cursor,
        hasPriorUnlocatedMove: true,
        messages: [makeMsg('00000000-0000-4000-8000-000000000412', 52)],
      }),
    ];
    crossClaimIdx = 0;
    await runMailSyncJob(
      {
        workerDb: {} as Db,
        runtime: crossRuntime,
        store: makeMemoryStore(),
        extract: makeExtractStub(),
        broker,
        mailProviders: { imapSmtp: crossImapStub, sandbox: new LudyMailSandboxConnector() },
      },
      { orgId: ORG_ID, mailboxId: MAILBOX_ID, writebackOnly: true },
    );

    expect(crossWbCalls).toBe(3);
    expect(crossJobExecuted[0]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: { threadId: thread6, appliedMoveGen: null, nextMessageCursor: page1Cursor, unlocatedMoveGen: 40 },
    });
    // Empty intermediate page preserves unlocatedMoveGen across DB persistence.
    expect(crossJobExecuted[1]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: { threadId: thread6, appliedMoveGen: null, nextMessageCursor: page2Cursor, unlocatedMoveGen: 40 },
    });
    // Clean final page in separate job still defers appliedMoveGen and fails UNLOCATED_MOVE.
    expect(crossJobExecuted[2]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread6,
        appliedMoveGen: null,
        appliedReadGen: 41,
        appliedFlagGen: 42,
        nextMessageCursor: null,
      },
    });
    expect(crossJobExecuted[3]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: thread6,
        errorCode: 'MAILBOX_WRITEBACK_UNLOCATED_MOVE',
        permanent: false,
        appliedMoveGen: 40,
        appliedReadGen: null,
        appliedFlagGen: null,
      },
    });
    // priorUnlocatedMoved && deferred rewinds nextMessageCursor to null (never skips deferred page) and fails DEFERRED_ID.
    expect(crossJobExecuted[4]).toMatchObject({
      cmd: 'mail.sync.writeback_ack',
      input: {
        threadId: thread7,
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
        nextMessageCursor: null,
      },
    });
    expect(crossJobExecuted[5]).toMatchObject({
      cmd: 'mail.sync.writeback_fail',
      input: {
        threadId: thread7,
        errorCode: 'MAILBOX_WRITEBACK_DEFERRED_ID',
        permanent: false,
        appliedMoveGen: 50,
        appliedReadGen: 51,
        appliedFlagGen: 52,
      },
    });
    expect(crossJobExecuted).toHaveLength(6);
  });

  it('persists and clears per-folder condstoreSynced marker across idle and transition IMAP sync passes (#14317)', async () => {
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'u@example.com', password: 'pw' }),
      mailCredentialBinding(ORG_ID, MAILBOX_ID, 'imap_smtp'),
    );
    const folders = [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 }];
    let savedCursor: string | null = JSON.stringify({
      v: 1,
      flagOffsets: { INBOX: 200 },
      condstoreSynced: ['DeletedFolder'],
      condstoreFullSweeps: ['DeletedFolder'],
    });
    let returnCondstoreSynced = true;
    let returnNextCondstoreAfterUid = 0;
    let returnNextCondstoreTargetModseq: string | null = null;
    let returnNextCondstoreFullSweep = false;
    const seenPrior: Array<{ condstoreSynced?: boolean | undefined; condstoreFullSweep?: boolean | undefined }> = [];

    const runtime = {
      async appOn() {
        return true;
      },
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') {
          return {
            mailboxId: MAILBOX_ID,
            scope: 'private',
            ownerUserId: null,
            provider: 'imap_smtp',
            emailAddress: 'u@example.com',
            status: 'active',
            syncCursor: savedCursor,
            lastSyncedAt: null,
            imapHost: 'imap.example.com',
            imapPort: 993,
            smtpHost: 'smtp.example.com',
            smtpPort: 465,
            credential: {
              keyId: sealed.keyId,
              envelope: sealed.envelope.toString('base64'),
              tokenExpiresAt: null,
            },
          } satisfies MailMailboxWorkerContextView;
        }
        if (name === 'mail.sync.imap_state') {
          return {
            folders: [
              {
                folderId: '00000000-0000-4000-8000-000000000001',
                providerFolderId: 'INBOX',
                name: 'Inbox',
                kind: 'inbox',
                sortOrder: 10,
                imapUidvalidity: 77,
                imapUidnext: 601,
                imapHighestmodseq: '500',
                knownUids: [1, 2, 3],
              },
            ],
          } satisfies MailSyncImapStateView;
        }
        throw new Error(`unexpected query ${name}`);
      },
      async execute(name: string, input: MailSyncApplyInput) {
        expect(name).toBe('mail.sync.apply');
        zMailSyncApplyInput.parse(input);
        if (input.nextCursor !== undefined) savedCursor = input.nextCursor;
        return { mailboxId: MAILBOX_ID, upserted: 0, deleted: 0, flagUpdated: 0 };
      },
    } as unknown as Runtime;

    const imapStub = {
      provider: 'imap_smtp' as const,
      openSyncSession() {
        return {
          async listFoldersDetailed() {
            return { folders, foldersComplete: true };
          },
          async syncFolder(_folderName: string, prior: { condstoreSynced?: boolean | undefined; condstoreFullSweep?: boolean | undefined }) {
            seenPrior.push({
              condstoreSynced: prior.condstoreSynced,
              condstoreFullSweep: prior.condstoreFullSweep,
            });
            return {
              state: {
                providerFolderId: 'INBOX',
                uidvalidity: 77,
                uidnext: 601,
                highestmodseq: '500',
                uidvalidityReset: false,
              },
              upserts: [],
              deletedUids: [],
              flagUpdates: [],
              nextFlagSweepOffset: 0,
              nextCondstoreAfterUid: returnNextCondstoreAfterUid,
              nextCondstoreTargetModseq: returnNextCondstoreTargetModseq,
              condstoreSynced: returnCondstoreSynced,
              nextCondstoreFullSweep: returnNextCondstoreFullSweep,
              hasMore: returnNextCondstoreFullSweep,
            };
          },
          async close() {},
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const deps = {
      workerDb: {} as Db,
      runtime,
      store: makeMemoryStore(),
      extract: makeExtractStub(),
      broker,
      mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
    };

    // Pass 1: interrupted full sweep persists condstoreFullSweeps: ['INBOX'] and prunes DeletedFolder markers.
    returnCondstoreSynced = false;
    returnNextCondstoreAfterUid = 500;
    returnNextCondstoreTargetModseq = '500';
    returnNextCondstoreFullSweep = true;
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(seenPrior).toEqual([{ condstoreSynced: false, condstoreFullSweep: false }]);
    expect(JSON.parse(savedCursor ?? '{}')).toEqual({
      v: 1,
      flagOffsets: { INBOX: 0 },
      condstoreAfterUids: { INBOX: 500 },
      condstoreTargets: { INBOX: '500' },
      condstoreFullSweeps: ['INBOX'],
    });

    // Pass 2: resumed full sweep receives condstoreFullSweep: true; completion clears it and persists condstoreSynced.
    returnCondstoreSynced = true;
    returnNextCondstoreAfterUid = 0;
    returnNextCondstoreTargetModseq = null;
    returnNextCondstoreFullSweep = false;
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(seenPrior).toEqual([
      { condstoreSynced: false, condstoreFullSweep: false },
      { condstoreSynced: false, condstoreFullSweep: true },
    ]);
    expect(JSON.parse(savedCursor ?? '{}')).toEqual({
      v: 1,
      flagOffsets: { INBOX: 0 },
      condstoreSynced: ['INBOX'],
    });

    // Pass 3: saved marker passes condstoreSynced: true; returning false clears the field cleanly.
    returnCondstoreSynced = false;
    await runMailSyncJob(deps, { orgId: ORG_ID, mailboxId: MAILBOX_ID });
    expect(seenPrior).toEqual([
      { condstoreSynced: false, condstoreFullSweep: false },
      { condstoreSynced: false, condstoreFullSweep: true },
      { condstoreSynced: true, condstoreFullSweep: false },
    ]);
    expect(JSON.parse(savedCursor ?? '{}')).toEqual({
      v: 1,
      flagOffsets: { INBOX: 0 },
    });
  });
});
