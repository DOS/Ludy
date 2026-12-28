// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mail-worker Batch 105 P1 hardening (#13572, Refs #13355):
// - Bounded raw-message RAM buffering in runMailSyncJob (per-folder + per-byte-cap flushing).
// - Isolated post-send recordOutcome in runMailSendJob (transient DB errors never downgrade 'sent' to 'ambiguous').
import { describe, expect, it } from 'vitest';
import type { Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import type {
  MailMailboxWorkerContextView,
  MailMessageBeginSendResult,
  MailSyncApplyInput,
  MailSyncImapStateView,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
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
  type WebmailSyncedRawMessage,
} from '@ludy/mail';
import { runMailSendJob, runMailSyncJob, type MailProvidersBundle } from '../src/mail-worker.ts';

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
      async execute(_name: string, input: MailSyncApplyInput) {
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
      bccAddresses: [],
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

    const imapStub = {
      provider: 'imap_smtp' as const,
      async sendRaw() {
        providerSendCalls += 1;
        return { providerMessageId: 'smtp-accepted-123', providerThreadId: null };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const runtimeTransient = {
      async query(name: string) {
        if (name === 'mail.mailbox.worker_context') return ctxView;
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
