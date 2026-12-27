// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Wave J4 2-Way Sales Rep Mailbox Sync (#13251, #13111):
// 1. Excluded-domain privacy filter fails closed whenever recipient headers exceed 200 addresses,
//    exceed 32 KB, contain unbalanced quotes/comments, multiple From addresses, unseparated multi-addr
//    segments, or unparseable '@' segments (such as quoted local-parts or >254-char addresses).
// 2. Bcc recipients are kept isolated from toEmails in both Gmail and Outlook adapters so they are
//    checked against excludedDomains without leaking into persisted to_emails or contact matching.
// 3. Sandbox-queued outbound replies (`pending:sandbox:*`) are NEVER transmitted through a live provider
//    adapter in runRepMailboxSyncJob after a sandbox-to-live mailbox upgrade.
// Self-contained under test/invariant/: imports only the code under test and workspace packages.
import { describe, expect, it } from 'vitest';
import type { CredentialBroker, Runtime } from '@ludy/kernel-runtime';
import {
  GmailMailboxAdapter,
  OutlookMailboxAdapter,
  extractEmailListWithTruncation,
} from '../../src/rep-mailbox-adapters.ts';
import { runRepMailboxSyncJob } from '../../src/rep-mailbox-sync.ts';

describe('Rep mailbox privacy & sandbox-to-live security invariants (#13251)', () => {
  it('fails closed on >200 recipients, >32KB headers, malformed/quoted-local addresses, multi-From, and isolates Bcc', async () => {
    // 1. Direct helper check: exact 200 unique addresses is not truncated; 201st unique or >32KB sets truncated=true.
    const exact200 = Array.from({ length: 200 }, (_, i) => `u${i}@client.example`).join(', ');
    const res200 = extractEmailListWithTruncation(exact200);
    expect(res200.emails).toHaveLength(200);
    expect(res200.truncated).toBe(false);

    const with201AndExcluded = `${exact200}, secret@blocked.example`;
    const res201 = extractEmailListWithTruncation(with201AndExcluded);
    expect(res201.emails).toHaveLength(200);
    expect(res201.truncated).toBe(true);

    const over32kHeader = `${'A'.repeat(33_000)} <buyer@client.example>, secret@blocked.example`;
    const resOver32k = extractEmailListWithTruncation(over32kHeader);
    expect(resOver32k.truncated).toBe(true);

    // 1b. Fail-closed header edge cases: cross-header unclosed quote, semicolons, multi-addr segment, quoted local-part, >254-char address.
    const crossHeaderUnclosedQuote = extractEmailListWithTruncation([
      '"Unclosed Display <buyer@client.example>',
      'secret@blocked.example',
    ]);
    expect(crossHeaderUnclosedQuote.truncated).toBe(true);
    expect(crossHeaderUnclosedQuote.emails).toContain('secret@blocked.example');

    const semicolonSeparated = extractEmailListWithTruncation('buyer@client.example; secret@blocked.example');
    expect(semicolonSeparated.truncated).toBe(false);
    expect(semicolonSeparated.emails).toEqual(['buyer@client.example', 'secret@blocked.example']);

    const unseparatedMultiAddr = extractEmailListWithTruncation('<buyer@client.example> <secret@blocked.example>');
    expect(unseparatedMultiAddr.truncated).toBe(true);

    const quotedLocalPart = extractEmailListWithTruncation('buyer@client.example, "hr.team"@blocked.example');
    expect(quotedLocalPart.truncated).toBe(true);

    const over254Address = extractEmailListWithTruncation(`buyer@client.example, ${'a'.repeat(250)}@blocked.example`);
    expect(over254Address.truncated).toBe(true);

    // 2. Gmail adapter sets recipientsTruncated=true for >200 recipients, >32KB headers, multi-From, and keeps Bcc separate.
    const gmailTruncAdapter = new GmailMailboxAdapter({
      clientId: 'gmail-cid',
      clientSecret: 'gmail-secret',
      requestFn: async (url) => {
        if (url.endsWith('/profile')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ emailAddress: 'rep@sales.example', historyId: '7001' })),
            truncated: false,
          };
        }
        if (url.includes('/messages?')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(
              JSON.stringify({
                messages: [
                  { id: 'gm-201', threadId: 'th-201' },
                  { id: 'gm-32k', threadId: 'th-32k' },
                  { id: 'gm-multi-from', threadId: 'th-mf' },
                  { id: 'gm-bcc-sep', threadId: 'th-bcc' },
                ],
              }),
            ),
            truncated: false,
          };
        }
        if (url.includes('/messages/gm-201')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(
              JSON.stringify({
                id: 'gm-201',
                threadId: 'th-201',
                labelIds: ['INBOX'],
                internalDate: String(Date.parse('2026-12-26T10:00:00.000Z')),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'buyer@client.example' },
                    { name: 'To', value: exact200 },
                    { name: 'Cc', value: 'secret@blocked.example' },
                    { name: 'Subject', value: '201 recipients' },
                  ],
                  body: { data: Buffer.from('Body 201', 'utf8').toString('base64url') },
                },
              }),
            ),
            truncated: false,
          };
        }
        if (url.includes('/messages/gm-32k')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(
              JSON.stringify({
                id: 'gm-32k',
                threadId: 'th-32k',
                labelIds: ['INBOX'],
                internalDate: String(Date.parse('2026-12-26T10:01:00.000Z')),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'buyer@client.example' },
                    { name: 'To', value: `rep@sales.example, "${'x'.repeat(33_000)}" <pad@client.example>, secret@blocked.example` },
                    { name: 'Subject', value: 'Over 32KB header' },
                  ],
                  body: { data: Buffer.from('Body 32k', 'utf8').toString('base64url') },
                },
              }),
            ),
            truncated: false,
          };
        }
        if (url.includes('/messages/gm-multi-from')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(
              JSON.stringify({
                id: 'gm-multi-from',
                threadId: 'th-mf',
                labelIds: ['INBOX'],
                internalDate: String(Date.parse('2026-12-26T10:02:00.000Z')),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'buyer@client.example, secret@blocked.example' },
                    { name: 'To', value: 'rep@sales.example' },
                    { name: 'Subject', value: 'Multi-From header' },
                  ],
                  body: { data: Buffer.from('Body multi from', 'utf8').toString('base64url') },
                },
              }),
            ),
            truncated: false,
          };
        }
        if (url.includes('/messages/gm-bcc-sep')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(
              JSON.stringify({
                id: 'gm-bcc-sep',
                threadId: 'th-bcc',
                labelIds: ['SENT'],
                internalDate: String(Date.parse('2026-12-26T10:03:00.000Z')),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'rep@sales.example' },
                    { name: 'To', value: 'buyer@client.example' },
                    { name: 'Bcc', value: 'hidden.boss@external.example' },
                    { name: 'Subject', value: 'Separate Bcc' },
                  ],
                  body: { data: Buffer.from('Body bcc', 'utf8').toString('base64url') },
                },
              }),
            ),
            truncated: false,
          };
        }
        return { url, status: 404, contentType: 'application/json', headers: {}, body: Buffer.from('{}'), truncated: false };
      },
    });
    const gmailTruncSync = await gmailTruncAdapter.syncDelta({
      accessToken: 'at',
      mailboxEmail: 'rep@sales.example',
      cursor: null,
    });
    expect(gmailTruncSync.messages).toHaveLength(4);
    expect(gmailTruncSync.messages[0]?.recipientsTruncated).toBe(true);
    expect(gmailTruncSync.messages[1]?.recipientsTruncated).toBe(true);
    expect(gmailTruncSync.messages[2]?.recipientsTruncated).toBe(true);
    expect(gmailTruncSync.messages[3]?.toEmails).toEqual(['buyer@client.example']);
    expect(gmailTruncSync.messages[3]?.bccEmails).toEqual(['hidden.boss@external.example']);
    expect(gmailTruncSync.messages[3]?.recipientsTruncated).toBeUndefined();

    // 3. Outlook adapter sets recipientsTruncated=true for >200 recipients / oversized strings and keeps bccRecipients separate.
    const outlook201Recipients = Array.from({ length: 200 }, (_, i) => ({
      emailAddress: { address: `o${i}@client.example` },
    }));
    const outlookTruncAdapter = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: async (url) => {
        if (url.includes('/mailFolders/')) {
          return { url, status: 404, contentType: 'application/json', headers: {}, body: Buffer.from('{}'), truncated: false };
        }
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              value: [
                {
                  id: 'ms-201',
                  conversationId: 'ms-conv-201',
                  isDraft: false,
                  subject: 'Outlook 201 recipients',
                  lastModifiedDateTime: '2026-12-26T10:00:00Z',
                  from: { emailAddress: { address: 'buyer@client.example' } },
                  toRecipients: outlook201Recipients,
                  ccRecipients: [{ emailAddress: { address: 'secret@blocked.example' } }],
                  body: { contentType: 'text', content: 'Must flag recipientsTruncated' },
                },
                {
                  id: 'ms-oversized-addr',
                  conversationId: 'ms-conv-ov',
                  isDraft: false,
                  subject: 'Outlook >32KB recipient',
                  lastModifiedDateTime: '2026-12-26T10:01:00Z',
                  from: { emailAddress: { address: 'buyer@client.example' } },
                  toRecipients: [
                    { emailAddress: { address: 'rep@company.example' } },
                    { emailAddress: { address: `${'z'.repeat(33_000)}@blocked.example` } },
                  ],
                  body: { contentType: 'text', content: 'Must flag recipientsTruncated on >32KB address' },
                },
                {
                  id: 'ms-bcc-sep',
                  conversationId: 'ms-conv-bcc',
                  isDraft: false,
                  subject: 'Outlook separate Bcc',
                  lastModifiedDateTime: '2026-12-26T10:02:00Z',
                  from: { emailAddress: { address: 'rep@company.example' } },
                  toRecipients: [{ emailAddress: { address: 'buyer@client.example' } }],
                  bccRecipients: [{ emailAddress: { address: 'hidden.boss@external.example' } }],
                  body: { contentType: 'text', content: 'Keep Bcc out of toEmails' },
                },
              ],
            }),
          ),
          truncated: false,
        };
      },
    });
    const outlookTruncSync = await outlookTruncAdapter.syncDelta({
      accessToken: 'at',
      mailboxEmail: 'rep@company.example',
      cursor: null,
    });
    expect(outlookTruncSync.messages).toHaveLength(3);
    expect(outlookTruncSync.messages[0]?.toEmails).toHaveLength(200);
    expect(outlookTruncSync.messages[0]?.recipientsTruncated).toBe(true);
    expect(outlookTruncSync.messages[1]?.recipientsTruncated).toBe(true);
    expect(outlookTruncSync.messages[2]?.toEmails).toEqual(['buyer@client.example']);
    expect(outlookTruncSync.messages[2]?.bccEmails).toEqual(['hidden.boss@external.example']);
    expect(outlookTruncSync.messages[2]?.recipientsTruncated).toBeUndefined();
  });

  it('refuses to transmit pending:sandbox:* replies through a live adapter in runRepMailboxSyncJob', async () => {
    let liveSendCalled = false;
    const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
    const liveRuntime = {
      query: async () => ({
        connection: {
          id: '00000000-0000-4000-8000-000000000951',
          memberId: '00000000-0000-4000-8000-000000000952',
          provider: 'gmail' as const,
          mailboxEmail: 'rep@sales.example',
          displayName: 'Live Rep',
          syncCursor: '100',
          status: 'active' as const,
          sandboxMode: false,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          lastSyncedAt: '2026-12-26T10:00:00.000Z',
          connectedAt: '2026-12-26T10:05:00.000Z',
          updatedAt: '2026-12-26T10:05:00.000Z',
        },
        credential: { keyId: 'k1', envelope: Buffer.from('sealed').toString('base64') },
        pendingReplies: [
          {
            id: '00000000-0000-4000-8000-000000000953',
            providerMessageId: 'pending:sandbox:00000000-0000-4000-8000-000000000954',
            threadId: 'ludy-thread-1',
            replyToProviderMessageId: null,
            fromEmail: 'rep@sales.example',
            toEmails: ['buyer@client.example'],
            subject: 'Stale sandbox email',
            bodyText: 'Must never hit Gmail sendReply',
            createdAt: new Date().toISOString(),
          },
        ],
        sampleContacts: [],
      }),
      execute: async (name: string, input: Record<string, unknown>) => {
        executed.push({ name, input });
        if (name === 'crm.rep_mailbox.ingest_batch') return { ingested: 0 };
        return { updated: true };
      },
    } as unknown as Runtime;
    const liveBroker = {
      id: 'k1',
      open: () =>
        JSON.stringify({
          accessToken: 'live-access-token',
          refreshToken: 'live-refresh-token',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
    } as unknown as CredentialBroker;
    const liveAdapter = {
      provider: 'gmail' as const,
      authorizeUrl: () => '',
      exchangeCode: async () => {
        throw new Error('unused');
      },
      refreshToken: async () => {
        throw new Error('unused');
      },
      revokeMailboxToken: async () => ({ revoked: true as const }),
      syncDelta: async () => ({ messages: [], nextCursor: '100' }),
      sendReply: async () => {
        liveSendCalled = true;
        return { providerMessageId: 'should-not-send', threadId: 'th' };
      },
    };

    const res = await runRepMailboxSyncJob(
      {
        runtime: liveRuntime,
        broker: liveBroker,
        workerDb: {} as never,
        adapters: { gmail: liveAdapter },
      },
      { orgId: '00000000-0000-4000-8000-000000000950', connectionId: '00000000-0000-4000-8000-000000000951' },
    );
    expect(liveSendCalled).toBe(false);
    expect(res).toEqual({ synced: true, sent: 0, ingested: 0, disconnected: false });
    expect(executed.some((c) => c.name === 'crm.rep_mailbox.reply_claim')).toBe(false);
    expect(executed).toContainEqual({
      name: 'crm.rep_mailbox.reply_mark',
      input: {
        messageId: '00000000-0000-4000-8000-000000000953',
        deliveryStatus: 'send_failed',
        expectedDeliveryStatus: 'pending_send',
        sendError: 'sandbox_transition_cancelled: Sandbox-queued reply cannot be sent through a live mailbox',
      },
    });
  });
});
