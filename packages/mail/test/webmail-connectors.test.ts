// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for @ludy/mail shared OAuth PKCE, RFC 5322 parsing, Gmail/Outlook, IMAP/SMTP SSRF, and Sandbox connectors (#13414, #13572).
import { EventEmitter } from 'node:events';
import type tls from 'node:tls';
import { describe, expect, it } from 'vitest';
import {
  LudyMailGmailConnector,
  LudyMailImapSmtpConnector,
  LudyMailOutlookConnector,
  LudyMailSandboxConnector,
  assertAllowedOAuthMailboxUrl,
  buildOutboundRfc822,
  buildUidSequenceChunks,
  createPkcePair,
  decodeImapFolderName,
  extractBareEmail,
  extractEmailListWithTruncation,
  mailCredentialBinding,
  sanitizeRfcMessageId,
} from '../src/index.ts';

const createMockImapSocket = (handler: (line: string, emit: (data: string) => void) => void) => {
  const ee = new EventEmitter();
  const commands: string[] = [];
  let pending = '';
  let greeted = false;
  const emit = (data: string) => {
    queueMicrotask(() => {
      ee.emit('data', Buffer.from(data, 'utf8'));
    });
  };
  // Emit greeting only once LineSocketReader attaches its 'data' listener (avoid losing it across await connectFn).
  ee.on('newListener', (event: string | symbol) => {
    if (event === 'data' && !greeted) {
      greeted = true;
      emit('* OK mock IMAP ready\r\n');
    }
  });
  const sock = Object.assign(ee, {
    write(chunk: string): boolean {
      pending += chunk;
      for (;;) {
        const idx = pending.indexOf('\r\n');
        if (idx === -1) break;
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + 2);
        commands.push(line);
        handler(line, emit);
      }
      return true;
    },
    destroy(): void {
      ee.emit('close');
    },
  });
  return { socket: sock as unknown as tls.TLSSocket, commands };
};

describe('@ludy/mail webmail connectors', () => {
  it('generates S256 PKCE pairs and binds CredentialBroker AAD to orgId, provider, and mailboxId', () => {
    const pkce = createPkcePair();
    expect(pkce.method).toBe('S256');
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pkce.codeChallenge).not.toBe(pkce.codeVerifier);

    const binding = mailCredentialBinding('org-1', 'mb-1', 'gmail');
    expect(binding).toEqual({
      orgId: 'org-1',
      provider: 'mail_gmail',
      externalAccountId: 'mb-1',
    });
  });

  it('blocks non-allowlisted or non-HTTPS OAuth provider URLs', () => {
    expect(() => assertAllowedOAuthMailboxUrl('gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/profile')).not.toThrow();
    expect(() => assertAllowedOAuthMailboxUrl('outlook', 'https://graph.microsoft.com/v1.0/me')).not.toThrow();
    expect(() => assertAllowedOAuthMailboxUrl('gmail', 'http://gmail.googleapis.com/gmail/v1/users/me/profile')).toThrow();
    expect(() => assertAllowedOAuthMailboxUrl('gmail', 'https://evil.example/token')).toThrow();
    expect(() => assertAllowedOAuthMailboxUrl('outlook', 'https://169.254.169.254/latest/meta-data')).toThrow();
  });

  it('parses RFC 5322 headers safely without trusting spoofed display names', () => {
    expect(extractBareEmail('"CEO <ceo@victim.example>" <attacker@evil.example>')).toBe('attacker@evil.example');
    const parsed = extractEmailListWithTruncation('Alice <alice@example.com>, Bob <bob@example.com>');
    expect(parsed).toEqual({ emails: ['alice@example.com', 'bob@example.com'], truncated: false });
  });

  it('builds PKCE authorize URLs for Gmail (gmail.modify + gmail.send) and Outlook (Mail.ReadWrite + Mail.Send)', () => {
    const gmail = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec' });
    const gUrl = new URL(gmail.authorizeUrl({ state: 'st1', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'ch1' }));
    expect(gUrl.origin).toBe('https://accounts.google.com');
    expect(gUrl.searchParams.get('scope')).toContain('gmail.modify');
    expect(gUrl.searchParams.get('scope')).toContain('gmail.send');
    expect(gUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(gUrl.searchParams.get('login_hint')).toBeNull();

    const gHintUrl = new URL(
      gmail.authorizeUrl({
        state: 'st1',
        redirectUri: 'https://app.ludy.vn/cb',
        codeChallenge: 'ch1',
        loginHint: ' sales@example.com ',
      }),
    );
    expect(gHintUrl.searchParams.get('login_hint')).toBe('sales@example.com');

    const outlook = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', tenant: 'common' });
    const oUrl = new URL(outlook.authorizeUrl({ state: 'st2', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'ch2' }));
    expect(oUrl.origin).toBe('https://login.microsoftonline.com');
    expect(oUrl.searchParams.get('scope')).toContain('Mail.ReadWrite');
    expect(oUrl.searchParams.get('scope')).toContain('Mail.Send');
    expect(oUrl.searchParams.get('login_hint')).toBeNull();

    const oHintUrl = new URL(
      outlook.authorizeUrl({
        state: 'st2',
        redirectUri: 'https://app.ludy.vn/cb',
        codeChallenge: 'ch2',
        loginHint: ' team@example.com ',
      }),
    );
    expect(oHintUrl.searchParams.get('login_hint')).toBe('team@example.com');
  });

  it('refuses IMAP/SMTP connections to private IPs and cleartext ports (143, 25)', async () => {
    const connector = new LudyMailImapSmtpConnector({ timeoutMs: 2000 });
    await expect(
      connector.verifyAndListFolders(
        { imapHost: '127.0.0.1', imapPort: 993, smtpHost: 'smtp.example.com', smtpPort: 587 },
        { kind: 'imap_smtp', username: 'u@example.com', password: 'secret' },
      ),
    ).rejects.toMatchObject({ code: 'blocked' });

    await expect(
      connector.verifyAndListFolders(
        { imapHost: 'imap.example.com', imapPort: 143 as 993, smtpHost: 'smtp.example.com', smtpPort: 587 },
        { kind: 'imap_smtp', username: 'u@example.com', password: 'secret' },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_PORT_BLOCKED' });

    await expect(
      connector.verifySmtp(
        { imapHost: 'imap.example.com', imapPort: 993, smtpHost: 'smtp.example.com', smtpPort: 25 as 587 },
        { kind: 'imap_smtp', username: 'u@example.com', password: 'secret' },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_PORT_BLOCKED' });
  });

  it('runs LudyMailSandboxConnector with zero network calls', async () => {
    const sandbox = new LudyMailSandboxConnector();
    const folders = await sandbox.listFolders();
    expect(folders.map((f) => f.kind)).toEqual(['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash']);
    const sent = await sandbox.sendRaw({
      fromAddress: 'demo@sandbox.ludy.local',
      recipients: ['client@example.com'],
      rawRfc822: 'From: demo@sandbox.ludy.local\r\nTo: client@example.com\r\nSubject: Hi\r\n\r\nHello',
    });
    expect(sent.providerMessageId).toMatch(/^sandbox-msg-/);
    expect(await sandbox.revokeOAuthToken()).toEqual({ revoked: true });
  });

  it('fails closed when OAuth token exchange omits required mail scopes', async () => {
    const mockRequest = async () => ({
      status: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), 'utf8'),
    });
    const gmail = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec', requestFn: mockRequest as never });
    await expect(
      gmail.exchangeCode({ code: 'c', redirectUri: 'https://app.ludy.vn/cb', codeVerifier: 'v' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SCOPE_MISSING', status: 422 });

    const outlook = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', requestFn: mockRequest as never });
    await expect(
      outlook.exchangeCode({ code: 'c', redirectUri: 'https://app.ludy.vn/cb', codeVerifier: 'v' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SCOPE_MISSING', status: 422 });
  });

  it('paginates Microsoft Graph folders using well-known endpoints (no wellKnownName $select), traverses childFolders, and blocks off-host @odata.nextLink', async () => {
    const calls: string[] = [];
    const wellKnownIds: Record<string, string> = {
      inbox: 'inbox-1',
      sentitems: 'sent-1',
      drafts: 'drafts-1',
      junkemail: 'spam-1',
      deleteditems: 'trash-1',
    };
    const mockRequest = async (url: string) => {
      calls.push(url);
      expect(url).not.toContain('wellKnownName');
      const wkMatch = /\/me\/mailFolders\/([a-z]+)\?\$select=id$/.exec(url);
      if (wkMatch) {
        const id = wellKnownIds[wkMatch[1]!];
        return id
          ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id }), 'utf8') }
          : { status: 404, headers: {}, body: Buffer.from('{}', 'utf8') };
      }
      if (url.includes('/childFolders')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              value: [{ id: 'child-1', displayName: 'VIP', childFolderCount: 0 }],
            }),
            'utf8',
          ),
        };
      }
      if (url.includes('$skip=1')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              value: [{ id: 'sent-1', displayName: 'Thư đã gửi', childFolderCount: 0 }],
            }),
            'utf8',
          ),
        };
      }
      return {
        status: 200,
        headers: {},
        body: Buffer.from(
          JSON.stringify({
            value: [{ id: 'inbox-1', displayName: 'Hộp thư đến', childFolderCount: 1 }],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders?$skip=1',
          }),
          'utf8',
        ),
      };
    };
    const outlook = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', requestFn: mockRequest as never });
    const folders = await outlook.listFolders('access-tok');
    expect(folders.map((f) => [f.providerFolderId, f.name, f.kind])).toEqual([
      ['inbox-1', 'Hộp thư đến', 'inbox'],
      ['sent-1', 'Thư đã gửi', 'sent'],
      ['child-1', 'Hộp thư đến/VIP', 'custom'],
    ]);
    expect(calls).toHaveLength(12);

    const evilRequest = async (url: string) => {
      if (url.endsWith('?$select=id')) {
        return { status: 404, headers: {}, body: Buffer.from('{}', 'utf8') };
      }
      return {
        status: 200,
        headers: {},
        body: Buffer.from(
          JSON.stringify({
            value: [],
            '@odata.nextLink': 'https://evil.example/steal-token',
          }),
          'utf8',
        ),
      };
    };
    const evilOutlook = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', requestFn: evilRequest as never });
    await expect(evilOutlook.listFolders('access-tok')).rejects.toMatchObject({ code: 'MAILBOX_HOST_BLOCKED' });
  });

  it('rejects SMTP envelope injection and NUL bytes in sendRaw before opening a socket', async () => {
    let connectCalled = false;
    const connector = new LudyMailImapSmtpConnector({
      connectFn: (async () => {
        connectCalled = true;
        throw new Error('should not connect');
      }) as never,
    });
    const cfg = { imapHost: 'imap.example.com', imapPort: 993 as const, smtpHost: 'smtp.example.com', smtpPort: 587 as const };
    const sec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };

    await expect(
      connector.sendRaw(cfg, sec, {
        fromAddress: 'a@example.com> SIZE=999 <x',
        recipients: ['b@example.com'],
        rawRfc822: 'Subject: Test\r\n\r\nHi',
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_INVALID' });

    await expect(
      connector.sendRaw(cfg, sec, {
        fromAddress: 'a@example.com',
        recipients: ['b@example.com'],
        rawRfc822: 'Subject: Test\r\n\r\nBad\0Byte',
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_INVALID' });
    expect(connectCalled).toBe(false);
  });

  it('skips Gmail DRAFT messages across initial sync, history sync, label updates, and pendingIds drain (#13572)', async () => {
    const rawMsg = (subject: string) =>
      Buffer.from(`From: user@example.com\r\nTo: peer@example.com\r\nSubject: ${subject}\r\n\r\nBody`, 'utf8').toString('base64url');
    const seenUrls: string[] = [];

    const mockRequest = async (url: string) => {
      seenUrls.push(url);
      if (url.endsWith('/labels')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'SENT', name: 'SENT', type: 'system' }, { id: 'DRAFT', name: 'DRAFT', type: 'system' }] }), 'utf8'),
        };
      }
      if (url.endsWith('/profile')) {
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ historyId: '100' }), 'utf8') };
      }
      if (url.includes('/messages?')) {
        // Initial list returns both an inbox message and a draft ID to prove getMessageRaw also filters DRAFT.
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ messages: [{ id: 'msg-inbox-1' }, { id: 'msg-draft-1' }, { id: 'msg-sent-1' }] }), 'utf8'),
        };
      }
      if (url.includes('/history?')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              historyId: '200',
              history: [
                {
                  messagesAdded: [
                    { message: { id: 'hist-draft-inline', labelIds: ['DRAFT'] } },
                    { message: { id: 'hist-draft-nolabels' } },
                    { message: { id: 'hist-inbox-2', labelIds: ['INBOX', 'UNREAD'] } },
                  ],
                  labelsAdded: [
                    { message: { id: 'label-draft-inline', labelIds: ['DRAFT'] }, labelIds: ['STARRED'] },
                    { message: { id: 'label-draft-minimal' }, labelIds: ['STARRED'] },
                    { message: { id: 'label-inbox-existing' }, labelIds: ['STARRED'] },
                  ],
                  labelsRemoved: [{ message: { id: 'label-inbox-existing' }, labelIds: ['UNREAD', 'Label_1'] }],
                },
              ],
            }),
            'utf8',
          ),
        };
      }
      if (url.includes('format=minimal')) {
        if (url.includes('/label-draft-minimal?')) {
          return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: 'label-draft-minimal', labelIds: ['DRAFT', 'STARRED'] }), 'utf8') };
        }
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: 'label-inbox-existing', labelIds: ['INBOX', 'STARRED'] }), 'utf8') };
      }
      if (url.includes('/msg-draft-1?') || url.includes('/hist-draft-nolabels?') || url.includes('/pending-draft?')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ id: 'draft-x', threadId: 'thr-draft', labelIds: ['DRAFT'], internalDate: '1700000000000', raw: rawMsg('Secret Draft') }), 'utf8'),
        };
      }
      if (url.includes('/msg-sent-1?')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ id: 'msg-sent-1', threadId: 'thr-sent', labelIds: ['SENT'], internalDate: '1700000001000', raw: rawMsg('Sent Note') }), 'utf8'),
        };
      }
      const idMatch = /\/messages\/([^?]+)\?/.exec(url);
      const id = idMatch?.[1] ?? 'msg-unknown';
      return {
        status: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ id, threadId: `thr-${id}`, labelIds: ['INBOX', 'UNREAD', ...(id === 'msg-inbox-1' ? ['IMPORTANT'] : [])], internalDate: '1700000002000', raw: rawMsg(`Inbox ${id}`) }), 'utf8'),
      };
    };

    const gmail = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec', requestFn: mockRequest as never });

    // 1) Initial sync excludes drafts in search query AND skips DRAFT-labeled messages returned by getMessageRaw.
    const initial = await gmail.syncIncremental('access-tok', null, { maxMessages: 10 });
    expect(seenUrls.some((u) => u.includes('/messages?') && decodeURIComponent(u).includes('-in:drafts'))).toBe(true);
    expect(initial.upserts.map((m) => [m.providerMessageId, m.direction])).toEqual([
      ['msg-inbox-1', 'inbound'],
      ['msg-sent-1', 'outbound'],
    ]);
    // Gmail's IMPORTANT label is a mark on the email, not a folder or a label (#14024).
    expect(initial.upserts.map((m) => m.isImportant)).toEqual([true, false]);
    expect(initial.upserts[0]!.providerFolderIds).toEqual(['INBOX']);
    expect(initial.upserts[0]!.labels).toEqual(['INBOX']);

    // 2) History sync skips DRAFT messagesAdded (inline and without labelIds) and DRAFT label updates.
    seenUrls.length = 0;
    const hist = await gmail.syncIncremental('access-tok', '100', { maxMessages: 10 });
    expect(seenUrls.some((u) => u.includes('/hist-draft-inline?'))).toBe(false);
    expect(seenUrls.some((u) => u.includes('/label-draft-inline?'))).toBe(false);
    expect(hist.upserts.map((m) => m.providerMessageId)).toEqual(['hist-inbox-2']);
    expect(hist.flagUpdates.map((f) => f.providerMessageId)).toEqual(['label-inbox-existing']);
    // The labels taken off are named, without states such as UNREAD (#13992).
    expect(hist.flagUpdates[0]!.removedProviderFolderIds).toEqual(['Label_1']);

    // 3) PendingIds drain skips DRAFT-labeled messages cleanly.
    const pendingCursor = JSON.stringify({ mode: 'history', historyId: '200', pendingIds: ['pending-draft', 'pending-real'], targetHistoryId: '201' });
    const drained = await gmail.syncIncremental('access-tok', pendingCursor, { maxMessages: 10 });
    expect(drained.upserts.map((m) => m.providerMessageId)).toEqual(['pending-real']);
    expect(drained.nextCursor).toBe('201');
  });

  it('orders Gmail system folders ahead of custom labels, includes 14d Spam/Trash on new initial syncs, preserves legacy pageTokens, and clears removedLabels on 404 reset (#13995)', async () => {
    const rawMsg = (subject: string) =>
      Buffer.from(`From: customer@example.com\r\nTo: owner@example.com\r\nSubject: ${subject}\r\n\r\nBody`, 'utf8').toString('base64url');
    const seenUrls: string[] = [];
    let historyPage = 0;

    const mockRequest = async (url: string) => {
      seenUrls.push(url);
      if (url.endsWith('/labels')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              labels: [
                { id: 'INBOX', name: 'INBOX', type: 'system' },
                { id: 'SENT', name: 'SENT', type: 'system' },
                { id: 'SPAM', name: 'SPAM', type: 'system' },
                { id: 'TRASH', name: 'TRASH', type: 'system' },
                { id: 'Label_1', name: 'VIP', type: 'user' },
                { id: 'Label_2', name: 'Urgent', type: 'user' },
              ],
            }),
            'utf8',
          ),
        };
      }
      if (url.endsWith('/profile')) {
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ historyId: '500' }), 'utf8') };
      }
      if (url.includes('/messages?')) {
        const parsed = new URL(url);
        if (parsed.searchParams.get('pageToken') === 'legacy-page-2') {
          return {
            status: 200,
            headers: {},
            body: Buffer.from(JSON.stringify({ messages: [{ id: 'msg-legacy-2' }] }), 'utf8'),
          };
        }
        if (parsed.searchParams.get('pageToken') === 'spam-page-2') {
          return {
            status: 200,
            headers: {},
            body: Buffer.from(JSON.stringify({ messages: [{ id: 'msg-trash-1' }] }), 'utf8'),
          };
        }
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              messages: [{ id: 'msg-labelled-inbox' }, { id: 'msg-spam-1' }],
              nextPageToken: 'spam-page-2',
            }),
            'utf8',
          ),
        };
      }
      if (url.includes('/history?')) {
        historyPage += 1;
        if (historyPage === 1) {
          return {
            status: 200,
            headers: {},
            body: Buffer.from(
              JSON.stringify({
                historyId: '600',
                nextPageToken: 'hist-p2',
                history: [
                  {
                    labelsRemoved: [{ message: { id: 'msg-stale-removed' }, labelIds: ['Label_1'] }],
                  },
                ],
              }),
              'utf8',
            ),
          };
        }
        return { status: 404, headers: {}, body: Buffer.from('{}', 'utf8') };
      }
      if (url.includes('/msg-labelled-inbox?')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              id: 'msg-labelled-inbox',
              threadId: 'thr-1',
              labelIds: ['Label_2', 'SENT', 'INBOX', 'Label_1', 'INBOX', 'UNREAD'],
              internalDate: '1700000000000',
              raw: rawMsg('Labelled Inbox'),
            }),
            'utf8',
          ),
        };
      }
      if (url.includes('/msg-spam-1?')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              id: 'msg-spam-1',
              threadId: 'thr-spam',
              labelIds: ['Label_1', 'SPAM'],
              internalDate: '1700000001000',
              raw: rawMsg('Spam Email'),
            }),
            'utf8',
          ),
        };
      }
      if (url.includes('/msg-trash-1?')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              id: 'msg-trash-1',
              threadId: 'thr-trash',
              labelIds: ['Label_1', 'SENT', 'TRASH'],
              internalDate: '1700000002000',
              raw: rawMsg('Trash Email'),
            }),
            'utf8',
          ),
        };
      }
      if (url.includes('/msg-legacy-2?')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              id: 'msg-legacy-2',
              threadId: 'thr-legacy',
              labelIds: ['Label_1', 'INBOX'],
              internalDate: '1700000003000',
              raw: rawMsg('Legacy Page 2'),
            }),
            'utf8',
          ),
        };
      }
      throw new Error(`unexpected gmail url ${url}`);
    };

    const gmail = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec', requestFn: mockRequest as never });

    // 1) New initial read sets includeSpamTrash=true with 14d query, orders system folders first, and persists flag in cursor.
    const pass1 = await gmail.syncIncremental('access-tok', null, { maxMessages: 1 });
    const firstListUrl = new URL(seenUrls.find((u) => u.includes('/messages?'))!);
    expect(firstListUrl.searchParams.get('includeSpamTrash')).toBe('true');
    expect(firstListUrl.searchParams.get('q')).toBe('newer_than:14d -in:drafts');
    expect(pass1.upserts[0]?.providerFolderIds).toEqual(['INBOX', 'SENT', 'Label_2', 'Label_1']);
    const cursor1 = JSON.parse(pass1.nextCursor ?? '{}') as Record<string, unknown>;
    expect(cursor1).toMatchObject({
      mode: 'initial',
      historyId: '500',
      pendingIds: ['msg-spam-1'],
      listPageToken: 'spam-page-2',
      includeSpamTrash: true,
    });

    // 2) Draining pendingIds keeps includeSpamTrash=true in the resumed listPageToken cursor.
    // Spam drops custom label folders so labelled spam stays out of All mail and label views.
    const pass2 = await gmail.syncIncremental('access-tok', pass1.nextCursor, { maxMessages: 1 });
    expect(pass2.upserts[0]?.providerFolderIds).toEqual(['SPAM']);
    expect(JSON.parse(pass2.nextCursor ?? '{}')).toEqual({
      mode: 'initial',
      historyId: '500',
      listPageToken: 'spam-page-2',
      includeSpamTrash: true,
    });

    // 3) Next initial page keeps includeSpamTrash=true, ranks TRASH ahead of SENT, and omits custom labels.
    seenUrls.length = 0;
    const pass3 = await gmail.syncIncremental('access-tok', pass2.nextCursor, { maxMessages: 10 });
    const page2Url = new URL(seenUrls.find((u) => u.includes('/messages?'))!);
    expect(page2Url.searchParams.get('includeSpamTrash')).toBe('true');
    expect(page2Url.searchParams.get('pageToken')).toBe('spam-page-2');
    expect(pass3.upserts[0]?.providerFolderIds).toEqual(['TRASH', 'SENT']);
    expect(pass3.nextCursor).toBe('500');

    // 4) Legacy in-flight initial read (no includeSpamTrash flag) finishes without changing includeSpamTrash mid-pagination.
    seenUrls.length = 0;
    const legacyCursor = JSON.stringify({ mode: 'initial', historyId: '400', listPageToken: 'legacy-page-2' });
    const legacyPass = await gmail.syncIncremental('access-tok', legacyCursor, { maxMessages: 10 });
    const legacyUrl = new URL(seenUrls.find((u) => u.includes('/messages?'))!);
    expect(legacyUrl.searchParams.has('includeSpamTrash')).toBe(false);
    expect(legacyUrl.searchParams.get('pageToken')).toBe('legacy-page-2');
    expect(legacyPass.upserts[0]?.providerFolderIds).toEqual(['INBOX', 'Label_1']);
    expect(legacyPass.nextCursor).toBe('400');

    // 5) History 404 mid-pagination triggers full re-sync, clears removedLabels, and sets includeSpamTrash=true.
    seenUrls.length = 0;
    const resetPass = await gmail.syncIncremental('access-tok', '450', { maxMessages: 10 });
    const resetListUrl = new URL(seenUrls.find((u) => u.includes('/messages?'))!);
    expect(resetListUrl.searchParams.get('includeSpamTrash')).toBe('true');
    expect(resetPass.flagUpdates).toEqual([]);
    expect(seenUrls.some((u) => u.includes('msg-stale-removed'))).toBe(false);
  });

  it('bounds IMAP UID SEARCH across >13k-UID folders without overflowing the 65,536-byte line buffer and enforces maxRawBytes (#13572)', async () => {
    // Case 1: 15,000-message folder with EXISTS + UIDNEXT -> uses immutable UID ranges (UID 1:4000 .. UID 12001:15000).
    const TOTAL_UIDS = 15_000;
    const sampleBody = 'From: a@example.com\r\nTo: b@example.com\r\nSubject: Big Folder\r\n\r\nHello';
    const seenSearchCriteria: string[] = [];
    let maxServerLineBytes = 0;

    const { socket: sock1 } = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (upper === 'EXAMINE') {
        emit(`* ${TOTAL_UIDS} EXISTS\r\n* OK [UIDVALIDITY 42]\r\n* OK [UIDNEXT ${TOTAL_UIDS + 1}]\r\n${tag} OK EXAMINE completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        const criteria = rest.slice(1).join(' ');
        seenSearchCriteria.push(criteria);
        const rangeMatch = /^UID (\d+):(\d+)$/i.exec(criteria);
        expect(rangeMatch).not.toBeNull();
        const start = Number(rangeMatch![1]);
        const end = Number(rangeMatch![2]);
        const uids: number[] = [];
        for (let u = start; u <= end; u += 1) uids.push(u);
        const searchLine = `* SEARCH ${uids.join(' ')}`;
        maxServerLineBytes = Math.max(maxServerLineBytes, Buffer.byteLength(searchLine, 'utf8'));
        emit(`${searchLine}\r\n${tag} OK SEARCH completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        const arg = rest.slice(1).join(' ');
        if (arg.includes('RFC822.SIZE')) {
          const uids = rest[1]!.split(',').map(Number);
          for (const u of uids) {
            emit(`* ${u} FETCH (UID ${u} RFC822.SIZE ${Buffer.byteLength(sampleBody, 'utf8')})\r\n`);
          }
          emit(`${tag} OK FETCH completed\r\n`);
        } else if (arg.includes('BODY.PEEK[]')) {
          const uid = Number(rest[1]);
          emit(`* ${uid} FETCH (UID ${uid} FLAGS (\\Seen) INTERNALDATE "01-Jan-2026 00:00:00 +0000" BODY[] {${Buffer.byteLength(sampleBody, 'utf8')}}\r\n${sampleBody}\r\n)\r\n${tag} OK FETCH completed\r\n`);
        } else {
          // Flag sweep
          emit(`${tag} OK FETCH completed\r\n`);
        }
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      }
    });

    const knownUids: number[] = [];
    for (let u = 1; u <= TOTAL_UIDS - 2; u += 1) knownUids.push(u);

    const connector1 = new LudyMailImapSmtpConnector({
      connectFn: (async () => sock1) as never,
    });
    const cfg = { imapHost: 'imap.example.com', imapPort: 993 as const, smtpHost: 'smtp.example.com', smtpPort: 587 as const };
    const sec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };

    const res1 = await connector1.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 42, uidnext: TOTAL_UIDS - 1, highestmodseq: null, knownUids },
      { maxMessages: 50 },
    );

    expect(seenSearchCriteria).toEqual(['UID 1:4000', 'UID 4001:8000', 'UID 8001:12000', 'UID 12001:15000']);
    expect(maxServerLineBytes).toBeLessThan(65_536);
    expect(res1.deletedUids).toEqual([]);
    expect(res1.upserts.map((m) => m.providerUid)).toEqual([14_999, 15_000]);
    expect(res1.hasMore).toBe(false);

    // Case 2: Server omits EXISTS & UIDNEXT and sends a >65,536-byte single `* SEARCH` line across TCP chunks.
    const { socket: sock2 } = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (upper === 'EXAMINE') {
        emit(`* OK [UIDVALIDITY 99]\r\n${tag} OK EXAMINE completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        const uids: number[] = [];
        for (let u = 1; u <= 15_000; u += 1) uids.push(u);
        const oversizedLine = `* SEARCH ${uids.join(' ')}\r\n`;
        expect(Buffer.byteLength(oversizedLine, 'utf8')).toBeGreaterThan(65_536);
        // Split across multiple chunks so the streaming parser handles mid-digit chunk boundaries.
        const mid = 35_003;
        emit(oversizedLine.slice(0, mid));
        emit(oversizedLine.slice(mid));
        emit(`${tag} OK SEARCH completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        const arg = rest.slice(1).join(' ');
        if (arg.includes('RFC822.SIZE')) {
          const uids = rest[1]!.split(',').map(Number);
          for (const u of uids) emit(`* ${u} FETCH (UID ${u} RFC822.SIZE 1000)\r\n`);
          emit(`${tag} OK FETCH completed\r\n`);
        } else if (arg.includes('BODY.PEEK[]')) {
          const uid = Number(rest[1]);
          const body = `From: a@example.com\r\nSubject: U${uid}\r\n\r\n${'x'.repeat(960)}`;
          emit(`* ${uid} FETCH (UID ${uid} FLAGS () BODY[] {${Buffer.byteLength(body, 'utf8')}}\r\n${body}\r\n)\r\n${tag} OK FETCH completed\r\n`);
        } else {
          emit(`${tag} OK FETCH completed\r\n`);
        }
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      }
    });

    const connector2 = new LudyMailImapSmtpConnector({
      connectFn: (async () => sock2) as never,
    });
    const res2 = await connector2.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 99, uidnext: null, highestmodseq: null, knownUids: knownUids.slice(0, 14_995) },
      { maxMessages: 50, maxRawBytes: 1_500 },
    );

    // Streaming parser parsed all 15,000 UIDs without overflowing MAX_LINE_BYTES, and maxRawBytes capped fetch at 1 message.
    expect(res2.deletedUids).toEqual([]);
    expect(res2.upserts.map((m) => m.providerUid)).toEqual([14_996]);
    expect(res2.hasMore).toBe(true);
  });

  it('bounds Outlook syncIncremental by maxRawBytes and drains buffered pendingItems across passes without refetching (#13572)', async () => {
    const mimeFetchOrder: string[] = [];
    let deltaCalls = 0;
    const mockRequest = async (url: string) => {
      const wkMatch = /\/me\/mailFolders\/([a-z]+)\?\$select=id$/.exec(url);
      if (wkMatch) {
        return wkMatch[1] === 'inbox'
          ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: 'inbox-1' }), 'utf8') }
          : { status: 404, headers: {}, body: Buffer.from('{}', 'utf8') };
      }
      if (url.includes('/me/mailFolders?')) {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({ value: [{ id: 'inbox-1', displayName: 'Inbox', childFolderCount: 0 }] }),
            'utf8',
          ),
        };
      }
      if (url.includes('/messages/delta')) {
        deltaCalls += 1;
        if (url.includes('$deltatoken=done')) {
          return {
            status: 200,
            headers: {},
            body: Buffer.from(
              JSON.stringify({
                value: [],
                '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox-1/messages/delta?$deltatoken=done',
              }),
              'utf8',
            ),
          };
        }
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              value: [
                { id: 'om-1', conversationId: 'c-1', isRead: false, parentFolderId: 'inbox-1' },
                { id: 'om-2', conversationId: 'c-2', isRead: true, parentFolderId: 'inbox-1' },
                { id: 'om-3', conversationId: 'c-3', isRead: false, parentFolderId: 'inbox-1' },
              ],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox-1/messages/delta?$deltatoken=done',
            }),
            'utf8',
          ),
        };
      }
      const mimeMatch = /\/me\/messages\/([^/]+)\/\$value$/.exec(url);
      if (mimeMatch?.[1]) {
        mimeFetchOrder.push(mimeMatch[1]);
        return {
          status: 200,
          headers: {},
          body: Buffer.from(`Subject: ${mimeMatch[1]}\r\n\r\n${'M'.repeat(800)}`, 'utf8'),
        };
      }
      throw new Error(`unexpected outlook url ${url}`);
    };

    const outlook = new LudyMailOutlookConnector({
      clientId: 'oid',
      clientSecret: 'osec',
      requestFn: mockRequest as never,
    });

    // Pass 1: maxRawBytes = 1000 fetches om-1 (~820 bytes), sees om-2 would exceed 1000, buffers om-2 & om-3 in cursor.
    const pass1 = await outlook.syncIncremental('access-tok', null, { maxMessages: 50, maxRawBytes: 1_000 });
    expect(pass1.upserts.map((m) => m.providerMessageId)).toEqual(['om-1']);
    expect(deltaCalls).toBe(1);

    // Pass 2: drains om-2 from pendingItems without re-hitting the delta page or refetching om-1.
    const pass2 = await outlook.syncIncremental('access-tok', pass1.nextCursor, { maxMessages: 50, maxRawBytes: 1_000 });
    expect(pass2.upserts.map((m) => m.providerMessageId)).toEqual(['om-2']);
    expect(deltaCalls).toBe(1);

    // Pass 3: drains om-3 and leaves a clean deltaLink cursor with no pendingItems.
    const pass3 = await outlook.syncIncremental('access-tok', pass2.nextCursor, { maxMessages: 50, maxRawBytes: 1_000 });
    expect(pass3.upserts.map((m) => m.providerMessageId)).toEqual(['om-3']);
    expect(JSON.parse(pass3.nextCursor ?? '{}')).toEqual({
      folderDeltaLinks: {
        'inbox-1': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox-1/messages/delta?$deltatoken=done',
      },
    });
    expect(mimeFetchOrder).toContain('om-1');
    expect(mimeFetchOrder).toContain('om-2');
    expect(mimeFetchOrder).toContain('om-3');
  });

  it('chunks IMAP CONDSTORE flag sweeps >= 1,000 changed flags below readImapTagged cap and skips unchanged HIGHESTMODSEQ (#13583)', async () => {
    // 1) Pure sequence-set chunking bounds both UID count and command length.
    const seq1250 = Array.from({ length: 1_250 }, (_, i) => i + 1);
    expect(buildUidSequenceChunks(seq1250, 500, 4_000)).toEqual(['1:500', '501:1000', '1001:1250']);
    const sparse = [1, 2, 10, 11, 12, 20, 30, 40, 50];
    expect(buildUidSequenceChunks(sparse, 4, 4_000)).toEqual(['1:2,10:11', '12,20,30,40', '50']);
    expect(buildUidSequenceChunks([1, 3, 5, 7, 9, 11, 13, 15, 17, 19], 500, 16)).toEqual([
      '1,3,5,7,9,11,13',
      '15,17,19',
    ]);

    const createMockImapSocket = (handler: (line: string, emit: (data: string) => void) => void) => {
      const ee = new EventEmitter();
      let pending = '';
      let greeted = false;
      const emit = (data: string) => {
        queueMicrotask(() => {
          ee.emit('data', Buffer.from(data, 'utf8'));
        });
      };
      ee.on('newListener', (event: string | symbol) => {
        if (event === 'data' && !greeted) {
          greeted = true;
          emit('* OK mock CONDSTORE IMAP ready\r\n');
        }
      });
      const sock = Object.assign(ee, {
        write(chunk: string): boolean {
          pending += chunk;
          for (;;) {
            const idx = pending.indexOf('\r\n');
            if (idx === -1) break;
            const line = pending.slice(0, idx);
            pending = pending.slice(idx + 2);
            handler(line, emit);
          }
          return true;
        },
        destroy(): void {
          ee.emit('close');
        },
      });
      return sock as unknown as tls.TLSSocket;
    };

    const expandSeqSet = (seqSet: string): number[] => {
      const out: number[] = [];
      for (const part of seqSet.split(',')) {
        const range = /^(\d+):(\d+)$/.exec(part);
        if (range) {
          const s = Number(range[1]);
          const e = Number(range[2]);
          for (let u = s; u <= e; u += 1) out.push(u);
        } else if (/^\d+$/.test(part)) {
          out.push(Number(part));
        }
      }
      return out;
    };

    const cfg = { imapHost: 'imap.example.com', imapPort: 993 as const, smtpHost: 'smtp.example.com', smtpPort: 587 as const };
    const sec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };

    // 2) 1,250 changed flags since MODSEQ 500 -> chunked into 3 CHANGEDSINCE fetches (never `1:*`).
    const seenCondstoreCmds: string[] = [];
    const sock1 = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1 CONDSTORE\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (upper === 'EXAMINE') {
        emit(`* 1250 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 1251]\r\n* OK [HIGHESTMODSEQ 900]\r\n${tag} OK EXAMINE completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH ${seq1250.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        const joined = rest.slice(1).join(' ');
        seenCondstoreCmds.push(joined);
        const uids = expandSeqSet(rest[1]!);
        expect(uids.length).toBeLessThanOrEqual(500);
        for (const u of uids) {
          const flags = u % 2 === 0 ? '\\Seen \\Flagged' : '\\Seen';
          emit(`* ${u} FETCH (UID ${u} FLAGS (${flags}))\r\n`);
        }
        emit(`${tag} OK FETCH completed\r\n`);
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      }
    });

    const connector1 = new LudyMailImapSmtpConnector({ connectFn: (async () => sock1) as never });
    const res1 = await connector1.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 77, uidnext: 1251, highestmodseq: '500', knownUids: seq1250, condstoreSynced: true },
      { maxMessages: 50 },
    );

    expect(seenCondstoreCmds).toEqual([
      '1:500 (UID FLAGS) (CHANGEDSINCE 500)',
      '501:1000 (UID FLAGS) (CHANGEDSINCE 500)',
      '1001:1250 (UID FLAGS) (CHANGEDSINCE 500)',
    ]);
    expect(res1.flagUpdates).toHaveLength(1_250);
    expect(res1.flagUpdates[0]).toEqual({ providerUid: 1, providerFolderId: 'INBOX', isRead: true, isFlagged: false });
    expect(res1.flagUpdates[1_249]).toEqual({ providerUid: 1_250, providerFolderId: 'INBOX', isRead: true, isFlagged: true });
    expect(res1.state.highestmodseq).toBe('900');
    expect(res1.condstoreSynced).toBe(true);
    expect(res1.hasMore).toBe(false);

    // 3) Identical HIGHESTMODSEQ (900 === 900) skips CHANGEDSINCE sweep completely.
    const unchangedFetchCmds: string[] = [];
    const sock2 = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1 CONDSTORE\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (upper === 'EXAMINE') {
        emit(`* 1250 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 1251]\r\n* OK [HIGHESTMODSEQ 900]\r\n${tag} OK EXAMINE completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH ${seq1250.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        unchangedFetchCmds.push(rest.slice(1).join(' '));
        emit(`${tag} OK FETCH completed\r\n`);
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      }
    });

    const connector2 = new LudyMailImapSmtpConnector({ connectFn: (async () => sock2) as never });
    const res2 = await connector2.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 77, uidnext: 1251, highestmodseq: '900', knownUids: seq1250, condstoreSynced: true },
      { maxMessages: 50 },
    );
    expect(unchangedFetchCmds).toEqual([]);
    expect(res2.state.highestmodseq).toBe('900');
    expect(res2.condstoreSynced).toBe(true);
    expect(res2.hasMore).toBe(false);

    // 4) Failed CONDSTORE chunk (NO) holds prior highestmodseq and sets hasMore: true.
    let chunkCalls = 0;
    const sock3 = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1 CONDSTORE\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (upper === 'EXAMINE') {
        emit(`* 1250 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 1251]\r\n* OK [HIGHESTMODSEQ 950]\r\n${tag} OK EXAMINE completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH ${seq1250.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        chunkCalls += 1;
        if (chunkCalls === 2) {
          emit(`${tag} NO temporary backend error\r\n`);
        } else {
          emit(`* 1 FETCH (UID 1 FLAGS (\\Seen))\r\n${tag} OK FETCH completed\r\n`);
        }
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      }
    });

    const connector3 = new LudyMailImapSmtpConnector({ connectFn: (async () => sock3) as never });
    const res3 = await connector3.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 77, uidnext: 1251, highestmodseq: '900', knownUids: seq1250, condstoreSynced: true },
      { maxMessages: 50 },
    );
    expect(res3.state.highestmodseq).toBe('900');
    expect(res3.hasMore).toBe(true);
    expect(res3.flagUpdates).toHaveLength(1);
    expect(res3.nextFlagSweepOffset).toBe(0);
    expect(res3.nextCondstoreAfterUid).toBe(500);
    expect(res3.nextCondstoreTargetModseq).toBe('950');
    expect(res3.condstoreSynced).toBe(true);

    // 5) Resuming CONDSTORE from condstoreAfterUid: 500 when server HIGHESTMODSEQ rises to 960 mid-sweep
    // (e.g. UID 10 changed between passes) commits strictly pass-1 target 950 and sets hasMore: true
    // so pass 3 runs CHANGEDSINCE 950 and never loses UID 10's flag update.
    const resumedCmds: string[] = [];
    const sock3b = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1 CONDSTORE\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (upper === 'EXAMINE') {
        emit(`* 1250 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 1251]\r\n* OK [HIGHESTMODSEQ 960]\r\n${tag} OK EXAMINE completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH ${seq1250.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        resumedCmds.push(rest.slice(1).join(' '));
        const uids = expandSeqSet(rest[1]!);
        emit(`* ${uids[0]} FETCH (UID ${uids[0]} FLAGS (\\Seen))\r\n${tag} OK FETCH completed\r\n`);
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      }
    });

    const connector3b = new LudyMailImapSmtpConnector({ connectFn: (async () => sock3b) as never });
    const res3b = await connector3b.syncFolder(
      cfg,
      sec,
      'INBOX',
      {
        uidvalidity: 77,
        uidnext: 1251,
        highestmodseq: '900',
        knownUids: seq1250,
        condstoreAfterUid: 500,
        condstoreTargetModseq: '950',
        condstoreSynced: res3.condstoreSynced,
      },
      { maxMessages: 50 },
    );
    expect(resumedCmds).toEqual([
      '501:1000 (UID FLAGS) (CHANGEDSINCE 900)',
      '1001:1250 (UID FLAGS) (CHANGEDSINCE 900)',
    ]);
    expect(res3b.state.highestmodseq).toBe('950');
    expect(res3b.nextCondstoreAfterUid).toBe(0);
    expect(res3b.nextCondstoreTargetModseq).toBeNull();
    expect(res3b.hasMore).toBe(true);

    // 5b) Pass 3 runs CHANGEDSINCE 950 from the beginning and catches UID 10's modseq-960 flag change.
    const pass3Cmds: string[] = [];
    const sock3c = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1 CONDSTORE\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (upper === 'EXAMINE') {
        emit(`* 1250 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 1251]\r\n* OK [HIGHESTMODSEQ 960]\r\n${tag} OK EXAMINE completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH ${seq1250.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        pass3Cmds.push(rest.slice(1).join(' '));
        if (rest[1] === '1:500') {
          emit(`* 10 FETCH (UID 10 FLAGS (\\Seen))\r\n`);
        }
        emit(`${tag} OK FETCH completed\r\n`);
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      }
    });

    const connector3c = new LudyMailImapSmtpConnector({ connectFn: (async () => sock3c) as never });
    const res3c = await connector3c.syncFolder(
      cfg,
      sec,
      'INBOX',
      {
        uidvalidity: 77,
        uidnext: 1251,
        highestmodseq: res3b.state.highestmodseq,
        knownUids: seq1250,
        condstoreAfterUid: res3b.nextCondstoreAfterUid,
        condstoreTargetModseq: res3b.nextCondstoreTargetModseq,
        condstoreSynced: res3b.condstoreSynced,
      },
      { maxMessages: 50 },
    );
    expect(pass3Cmds[0]).toBe('1:500 (UID FLAGS) (CHANGEDSINCE 950)');
    expect(res3c.flagUpdates).toEqual([{ providerUid: 10, providerFolderId: 'INBOX', isRead: true, isFlagged: false }]);
    expect(res3c.state.highestmodseq).toBe('960');
    expect(res3c.hasMore).toBe(false);

    // 6) [NOMODSEQ] / [HIGHESTMODSEQ 0] falls back to rotating UID FETCH and clears highestmodseq to null.
    const noModseqCmds: string[] = [];
    const sock4 = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1 CONDSTORE\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (upper === 'EXAMINE') {
        emit(`* 3 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 4]\r\n* OK [NOMODSEQ]\r\n* OK [HIGHESTMODSEQ 0]\r\n${tag} OK EXAMINE completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH 1 2 3\r\n${tag} OK SEARCH completed\r\n`);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        noModseqCmds.push(rest.slice(1).join(' '));
        emit(`* 1 FETCH (UID 1 FLAGS (\\Seen))\r\n${tag} OK FETCH completed\r\n`);
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      }
    });

    const connector4 = new LudyMailImapSmtpConnector({ connectFn: (async () => sock4) as never });
    const res4 = await connector4.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 77, uidnext: 4, highestmodseq: '100', knownUids: [1, 2, 3] },
      { maxMessages: 50 },
    );
    expect(noModseqCmds).toEqual(['1,2,3 (UID FLAGS)']);
    expect(res4.state.highestmodseq).toBeNull();
  });

  it('uses per-operation and per-message IMAP timeouts and preserves partial progress on later message stall (#13583)', async () => {
    const createDelayedImapSocket = (handler: (line: string, emit: (data: string, delayMs?: number) => void) => void) => {
      const ee = new EventEmitter();
      const timers: Array<ReturnType<typeof setTimeout>> = [];
      let pending = '';
      let greeted = false;
      let closed = false;
      const emit = (data: string, delayMs = 0) => {
        if (closed) return;
        if (delayMs <= 0) {
          queueMicrotask(() => {
            if (!closed) ee.emit('data', Buffer.from(data, 'utf8'));
          });
          return;
        }
        const t = setTimeout(() => {
          if (!closed) ee.emit('data', Buffer.from(data, 'utf8'));
        }, delayMs);
        timers.push(t);
      };
      ee.on('newListener', (event: string | symbol) => {
        if (event === 'data' && !greeted) {
          greeted = true;
          emit('* OK slow IMAP ready\r\n', 15);
        }
      });
      const sock = Object.assign(ee, {
        write(chunk: string): boolean {
          pending += chunk;
          for (;;) {
            const idx = pending.indexOf('\r\n');
            if (idx === -1) break;
            const line = pending.slice(0, idx);
            pending = pending.slice(idx + 2);
            handler(line, emit);
          }
          return true;
        },
        destroy(): void {
          closed = true;
          for (const t of timers) clearTimeout(t);
          ee.emit('close');
        },
      });
      return sock as unknown as tls.TLSSocket;
    };

    const cfg = { imapHost: 'imap.example.com', imapPort: 993 as const, smtpHost: 'smtp.example.com', smtpPort: 587 as const };
    const sec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };

    // Case 1: Total session duration (~220ms across 6 phases + 3 slow messages) exceeds single operation timeoutMs (120ms),
    // yet succeeds cleanly because each operation and each message gets its own bounded timeout under syncCeilingMs.
    const sock1 = createDelayedImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY\r\n`, 25);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN\r\n`, 25);
      } else if (upper === 'EXAMINE') {
        emit(`* 3 EXISTS\r\n* OK [UIDVALIDITY 10]\r\n* OK [UIDNEXT 4]\r\n${tag} OK EXAMINE\r\n`, 25);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH 1 2 3\r\n${tag} OK SEARCH\r\n`, 25);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        const arg = rest.slice(1).join(' ');
        if (arg.includes('RFC822.SIZE')) {
          emit(`* 1 FETCH (UID 1 RFC822.SIZE 40)\r\n* 2 FETCH (UID 2 RFC822.SIZE 40)\r\n* 3 FETCH (UID 3 RFC822.SIZE 40)\r\n${tag} OK FETCH\r\n`, 20);
        } else if (arg.includes('BODY.PEEK[]')) {
          const uid = Number(rest[1]);
          const body = `From: a@example.com\r\nSubject: M${uid}\r\n\r\nHi`;
          emit(`* ${uid} FETCH (UID ${uid} FLAGS (\\Seen) BODY[] {${Buffer.byteLength(body, 'utf8')}}\r\n${body}\r\n)\r\n${tag} OK FETCH\r\n`, 45);
        }
      } else if (upper === 'LOGOUT') {
        emit(`* BYE\r\n${tag} OK LOGOUT\r\n`, 0);
      }
    });

    const connector1 = new LudyMailImapSmtpConnector({
      timeoutMs: 120,
      messageTimeoutMs: 200,
      syncCeilingMs: 2_000,
      connectFn: (async () => sock1) as never,
    });
    const res1 = await connector1.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 10, uidnext: 1, highestmodseq: null, knownUids: [] },
      { maxMessages: 10 },
    );
    expect(res1.upserts.map((m) => m.providerUid)).toEqual([1, 2, 3]);
    expect(res1.hasMore).toBe(false);

    // Case 2: Message 1 downloads cleanly, message 2 stalls past messageTimeoutMs -> returns [1] with hasMore: true.
    const sock2 = createDelayedImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY\r\n`, 5);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN\r\n`, 5);
      } else if (upper === 'EXAMINE') {
        emit(`* 2 EXISTS\r\n* OK [UIDVALIDITY 10]\r\n* OK [UIDNEXT 3]\r\n${tag} OK EXAMINE\r\n`, 5);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH 1 2\r\n${tag} OK SEARCH\r\n`, 5);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        const arg = rest.slice(1).join(' ');
        if (arg.includes('RFC822.SIZE')) {
          emit(`* 1 FETCH (UID 1 RFC822.SIZE 40)\r\n* 2 FETCH (UID 2 RFC822.SIZE 40)\r\n${tag} OK FETCH\r\n`, 5);
        } else if (arg.includes('BODY.PEEK[]')) {
          const uid = Number(rest[1]);
          if (uid === 1) {
            const body = 'From: a@example.com\r\nSubject: Fast1\r\n\r\nOk';
            emit(`* 1 FETCH (UID 1 FLAGS () BODY[] {${Buffer.byteLength(body, 'utf8')}}\r\n${body}\r\n)\r\n${tag} OK FETCH\r\n`, 5);
          }
          // UID 2 intentionally never responds (stalled download).
        }
      }
    });

    const connector2 = new LudyMailImapSmtpConnector({
      timeoutMs: 120,
      messageTimeoutMs: 80,
      syncCeilingMs: 2_000,
      connectFn: (async () => sock2) as never,
    });
    const res2 = await connector2.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 10, uidnext: 1, highestmodseq: null, knownUids: [] },
      { maxMessages: 10 },
    );
    expect(res2.upserts.map((m) => m.providerUid)).toEqual([1]);
    expect(res2.hasMore).toBe(true);

    // Case 3: First message stalls (zero progress) -> throws EgressError timeout rather than silently succeeding.
    const sock3 = createDelayedImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY\r\n`, 5);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN\r\n`, 5);
      } else if (upper === 'EXAMINE') {
        emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 10]\r\n* OK [UIDNEXT 2]\r\n${tag} OK EXAMINE\r\n`, 5);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH 1\r\n${tag} OK SEARCH\r\n`, 5);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        const arg = rest.slice(1).join(' ');
        if (arg.includes('RFC822.SIZE')) {
          emit(`* 1 FETCH (UID 1 RFC822.SIZE 40)\r\n${tag} OK FETCH\r\n`, 5);
        }
        // UID 1 BODY.PEEK[] intentionally stalls.
      }
    });

    const connector3 = new LudyMailImapSmtpConnector({
      timeoutMs: 120,
      messageTimeoutMs: 80,
      syncCeilingMs: 2_000,
      connectFn: (async () => sock3) as never,
    });
    await expect(
      connector3.syncFolder(
        cfg,
        sec,
        'INBOX',
        { uidvalidity: 10, uidnext: 1, highestmodseq: null, knownUids: [] },
        { maxMessages: 10 },
      ),
    ).rejects.toMatchObject({ code: 'timeout' });

    // Case 4: Timeout mid-CONDSTORE chunk inside readImapTagged preserves chunk 1 flagUpdates & nextFlagSweepOffset.
    let condstoreAttempt = 0;
    const seq800 = Array.from({ length: 800 }, (_, i) => i + 1);
    const sock4 = createDelayedImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const upper = cmd.toUpperCase();
      if (upper === 'CAPABILITY') {
        emit(`* CAPABILITY IMAP4rev1 CONDSTORE\r\n${tag} OK CAPABILITY\r\n`, 2);
      } else if (upper === 'LOGIN') {
        emit(`${tag} OK LOGIN\r\n`, 2);
      } else if (upper === 'EXAMINE') {
        emit(`* 800 EXISTS\r\n* OK [UIDVALIDITY 10]\r\n* OK [UIDNEXT 801]\r\n* OK [HIGHESTMODSEQ 200]\r\n${tag} OK EXAMINE\r\n`, 2);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
        emit(`* SEARCH ${seq800.join(' ')}\r\n${tag} OK SEARCH\r\n`, 2);
      } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
        condstoreAttempt += 1;
        if (condstoreAttempt === 1) {
          emit(`* 1 FETCH (UID 1 FLAGS (\\Seen))\r\n${tag} OK FETCH\r\n`, 2);
        }
        // Chunk 2 intentionally stalls past timeoutMs.
      }
    });

    const connector4 = new LudyMailImapSmtpConnector({
      timeoutMs: 70,
      messageTimeoutMs: 100,
      syncCeilingMs: 2_000,
      connectFn: (async () => sock4) as never,
    });
    const res4 = await connector4.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 10, uidnext: 801, highestmodseq: '100', knownUids: seq800, condstoreSynced: true },
      { maxMessages: 10 },
    );
    expect(res4.flagUpdates).toEqual([{ providerUid: 1, providerFolderId: 'INBOX', isRead: true, isFlagged: false }]);
    expect(res4.nextFlagSweepOffset).toBe(0);
    expect(res4.nextCondstoreAfterUid).toBe(500);
    expect(res4.nextCondstoreTargetModseq).toBe('200');
    expect(res4.state.highestmodseq).toBe('100');
    expect(res4.hasMore).toBe(true);

    // Case 5: sendRaw enforces overall syncCeilingMs across slow multi-recipient RCPT TO loops.
    const smtpEe = new EventEmitter();
    const smtpTimers: Array<ReturnType<typeof setTimeout>> = [];
    let smtpPending = '';
    let smtpClosed = false;
    const smtpEmit = (data: string, delayMs: number) => {
      if (smtpClosed) return;
      smtpTimers.push(
        setTimeout(() => {
          if (!smtpClosed) smtpEe.emit('data', Buffer.from(data, 'utf8'));
        }, delayMs),
      );
    };
    const smtpSock = Object.assign(smtpEe, {
      write(chunk: string): boolean {
        smtpPending += chunk;
        for (;;) {
          const idx = smtpPending.indexOf('\r\n');
          if (idx === -1) break;
          const line = smtpPending.slice(0, idx);
          smtpPending = smtpPending.slice(idx + 2);
          const upper = line.toUpperCase();
          if (upper.startsWith('EHLO')) smtpEmit('250-smtp.example.com\r\n250 AUTH PLAIN\r\n', 15);
          else if (upper.startsWith('AUTH PLAIN')) smtpEmit('235 OK\r\n', 15);
          else if (upper.startsWith('MAIL FROM')) smtpEmit('250 OK\r\n', 15);
          else if (upper.startsWith('RCPT TO')) smtpEmit('250 OK\r\n', 40);
          else if (upper === 'DATA') smtpEmit('354 Go ahead\r\n', 15);
          else if (line === '.') smtpEmit('250 Queued\r\n', 15);
        }
        return true;
      },
      destroy(): void {
        smtpClosed = true;
        for (const t of smtpTimers) clearTimeout(t);
        smtpEe.emit('close');
      },
    }) as unknown as tls.TLSSocket;
    const smtpConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 120,
      messageTimeoutMs: 120,
      syncCeilingMs: 110,
      connectFn: (async () => smtpSock) as never,
    });
    await expect(
      smtpConnector.sendRaw(cfg, sec, {
        fromAddress: 'a@example.com',
        recipients: ['r1@example.com', 'r2@example.com', 'r3@example.com', 'r4@example.com', 'r5@example.com'],
        rawRfc822: 'From: a@example.com\r\nTo: r1@example.com\r\nSubject: Hi\r\n\r\nBody',
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('guards non-conforming inbound Message-IDs on reply while still rejecting CR/LF header injection (#13583)', () => {
    expect(sanitizeRfcMessageId('<valid-1@example.com>')).toBe('<valid-1@example.com>');
    expect(sanitizeRfcMessageId('valid-2@example.com')).toBe('<valid-2@example.com>');
    expect(sanitizeRfcMessageId('broken-no-at')).toBeNull();
    expect(sanitizeRfcMessageId('<has space@example.com>')).toBeNull();
    expect(sanitizeRfcMessageId('<<nested@example.com>>')).toBeNull();
    expect(sanitizeRfcMessageId('<@missing-local.example>')).toBeNull();
    expect(sanitizeRfcMessageId('<missing-domain@>')).toBeNull();
    expect(sanitizeRfcMessageId('<ok@example.com>\r\nBcc: evil@example.com')).toBeNull();
    // Wrapped length boundary: 510-char bare id wraps to 512 chars (valid); 511-char bare id would wrap to 513 (dropped).
    const bare510 = `${'a'.repeat(499)}@ex.co.test`;
    const bare511 = `${'a'.repeat(500)}@ex.co.test`;
    expect(bare510.length).toBe(510);
    expect(bare511.length).toBe(511);
    expect(sanitizeRfcMessageId(bare510)).toBe(`<${bare510}>`);
    expect(sanitizeRfcMessageId(bare511)).toBeNull();

    const built = buildOutboundRfc822({
      from: { email: 'sales@example.com', name: 'Sales' },
      to: [{ email: 'client@example.com', name: 'Client' }],
      subject: 'Re: Inquiry',
      bodyText: 'Thanks for reaching out.',
      rfcMessageId: '<reply-1@example.com>',
      inReplyTo: 'non-conforming-mailer-id',
      references: ['<root@example.com>', 'bad id without brackets', '<root@example.com>', '<child@example.com>'],
    });
    expect(built.rawRfc822).not.toContain('In-Reply-To:');
    expect(built.rawRfc822).toContain('References: <root@example.com> <child@example.com>');

    // Security invariant: CR/LF/NUL control chars in In-Reply-To or References MUST still fail closed.
    expect(() =>
      buildOutboundRfc822({
        from: { email: 'sales@example.com' },
        to: [{ email: 'client@example.com' }],
        subject: 'Re: Inquiry',
        bodyText: 'Hi',
        rfcMessageId: '<reply-2@example.com>',
        inReplyTo: '<ok@example.com>\r\nBcc: attacker@evil.test',
      }),
    ).toThrow(/Header Message-ID/);

    expect(() =>
      buildOutboundRfc822({
        from: { email: 'sales@example.com' },
        to: [{ email: 'client@example.com' }],
        subject: 'Re: Inquiry',
        bodyText: 'Hi',
        rfcMessageId: '<reply-3@example.com>',
        references: ['<ok@example.com>\nX-Evil: 1'],
      }),
    ).toThrow(/Header Message-ID/);
  });

  it('classifies Gmail and Outlook 4xx send rejections (except 408) as definite: true and 5xx/408/empty-2xx as definite: false (#13583)', async () => {
    const makeMock = (status: number, bodyObj: Record<string, unknown> = {}) =>
      (async () => ({
        status,
        headers: {},
        body: Buffer.from(JSON.stringify(bodyObj), 'utf8'),
      })) as never;

    const gmail400 = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec', requestFn: makeMock(400) });
    await expect(
      gmail400.sendRaw({ accessToken: 'tok', rawRfc822: 'Subject: Hi\r\n\r\nBody' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: true, httpStatus: 400 } });

    const gmail403 = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec', requestFn: makeMock(403) });
    await expect(
      gmail403.sendRaw({ accessToken: 'tok', rawRfc822: 'Subject: Hi\r\n\r\nBody' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: true, httpStatus: 403 } });

    const gmail408 = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec', requestFn: makeMock(408) });
    await expect(
      gmail408.sendRaw({ accessToken: 'tok', rawRfc822: 'Subject: Hi\r\n\r\nBody' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: false, httpStatus: 408 } });

    const gmail503 = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec', requestFn: makeMock(503) });
    await expect(
      gmail503.sendRaw({ accessToken: 'tok', rawRfc822: 'Subject: Hi\r\n\r\nBody' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: false, httpStatus: 503 } });

    const gmail200NoId = new LudyMailGmailConnector({ clientId: 'gid', clientSecret: 'gsec', requestFn: makeMock(200, {}) });
    await expect(
      gmail200NoId.sendRaw({ accessToken: 'tok', rawRfc822: 'Subject: Hi\r\n\r\nBody' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: false, httpStatus: 200 } });

    const outlook400 = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', requestFn: makeMock(400) });
    await expect(
      outlook400.sendMime({ accessToken: 'tok', rawRfc822: 'Subject: Hi\r\n\r\nBody' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: true, httpStatus: 400 } });

    const outlook408 = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', requestFn: makeMock(408) });
    await expect(
      outlook408.sendMime({ accessToken: 'tok', rawRfc822: 'Subject: Hi\r\n\r\nBody' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: false, httpStatus: 408 } });

    const outlook502 = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', requestFn: makeMock(502) });
    await expect(
      outlook502.sendMime({ accessToken: 'tok', rawRfc822: 'Subject: Hi\r\n\r\nBody' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED', details: { definite: false, httpStatus: 502 } });
  });

  // One folder listing against a fake IMAP server.
  const listImapFolders = async (opts: {
    capability?: string;
    plain?: string[];
    extended?: string[] | 'refuse';
  }) => {
    const { socket, commands } = createMockImapSocket((line, emit) => {
      const [tag = '', cmd = '', ...rest] = line.split(' ');
      const answer = (rows: string[]) => emit(`${rows.map((row) => `* LIST ${row}\r\n`).join('')}${tag} OK LIST completed\r\n`);
      if (cmd === 'CAPABILITY') {
        emit(`* CAPABILITY ${opts.capability ?? 'IMAP4rev1'}\r\n${tag} OK CAPABILITY completed\r\n`);
      } else if (cmd === 'LOGIN') {
        emit(`${tag} OK LOGIN completed\r\n`);
      } else if (cmd === 'LIST' && rest.includes('RETURN')) {
        if (opts.extended === 'refuse' || !opts.extended) emit(`${tag} BAD unknown LIST option\r\n`);
        else answer(opts.extended);
      } else if (cmd === 'LIST') {
        answer(opts.plain ?? []);
      }
    });
    const connector = new LudyMailImapSmtpConnector({ connectFn: (async () => socket) as never, timeoutMs: 2000 });
    const folders = await connector.verifyAndListFolders(
      { imapHost: 'imap.example.com', imapPort: 993, smtpHost: 'smtp.example.com', smtpPort: 587 },
      { kind: 'imap_smtp', username: 'u@example.com', password: 'pw' },
    );
    return { folders, commands };
  };
  const kindsOf = (folders: Array<{ providerFolderId: string; kind: string }>) =>
    Object.fromEntries(folders.map((folder) => [folder.providerFolderId, folder.kind]));

  it('decodes IMAP folder names from modified UTF-7 and leaves unusable names unchanged (#13790)', () => {
    expect(decodeImapFolderName('INBOX.Sent')).toBe('INBOX.Sent');
    expect(decodeImapFolderName('Th&AbA- r&AOE-c')).toBe('Thư rác');
    expect(decodeImapFolderName('R&-D')).toBe('R&D');
    // Odd byte count, an encoded line break, an encoded bidirectional override and a lone surrogate.
    for (const name of ['A&B-C', 'x&AAo-y', 'x&IC4-y', 'x&2AA-y']) expect(decodeImapFolderName(name)).toBe(name);
  });

  it('recognises system folders kept under INBOX, whatever the separator, and leaves nested ones custom (#13790)', async () => {
    const { folders, commands } = await listImapFolders({
      plain: [
        '(\\HasChildren) "." INBOX',
        '(\\HasNoChildren) "." INBOX.Drafts',
        '(\\HasNoChildren) "." INBOX.Junk',
        '(\\HasNoChildren) "." "INBOX.Sent"',
        '(\\HasNoChildren) "." INBOX.Trash',
        '(\\HasNoChildren) "." INBOX.Archive',
        '(\\HasNoChildren) "." INBOX.Projects.Sent',
        '(\\Noselect) "." INBOX.Spam',
      ],
    });
    expect(folders.map((folder) => [folder.providerFolderId, folder.kind])).toEqual([
      ['INBOX', 'inbox'],
      ['INBOX.Sent', 'sent'],
      ['INBOX.Drafts', 'drafts'],
      ['INBOX.Archive', 'archive'],
      ['INBOX.Junk', 'spam'],
      ['INBOX.Trash', 'trash'],
      ['INBOX.Projects.Sent', 'custom'],
    ]);
    // The server did not advertise SPECIAL-USE, so the extended form is never sent.
    expect(commands.filter((line) => line.includes(' LIST '))).toEqual(['A003 LIST "" "*"']);

    const slash = await listImapFolders({ plain: ['() "/" INBOX/Sent', '() "/" Projects/Sent', '() NIL INBOX.Sent'] });
    expect(kindsOf(slash.folders)).toEqual({ 'INBOX/Sent': 'sent', 'Projects/Sent': 'custom', 'INBOX.Sent': 'custom' });
  });

  it('recognises common English and Vietnamese folder names and keeps the server name for commands (#13790)', async () => {
    const { folders } = await listImapFolders({
      plain: [
        '() "/" "Sent Messages"',
        '() "/" "Deleted Messages"',
        '() "/" "Junk E-mail"',
        '() "/" "Kh&AOE-ch h&AOA-ng"',
      ],
    });
    expect(folders.map((folder) => [folder.providerFolderId, folder.name, folder.kind])).toEqual([
      ['Sent Messages', 'Sent Messages', 'sent'],
      ['Junk E-mail', 'Junk E-mail', 'spam'],
      ['Deleted Messages', 'Deleted Messages', 'trash'],
      ['Kh&AOE-ch h&AOA-ng', 'Khách hàng', 'custom'],
    ]);

    const vietnamese = await listImapFolders({
      plain: ['() "/" "Th&AbA- &AREA4w- g&Hu0-i"', '() "/" "Th&AbA- r&AOE-c"', '() "/" "Th&APk-ng r&AOE-c"'],
    });
    expect(vietnamese.folders.map((folder) => [folder.name, folder.kind])).toEqual([
      ['Thư đã gửi', 'sent'],
      ['Thư rác', 'spam'],
      ['Thùng rác', 'trash'],
    ]);
  });

  it('asks for special-use flags when advertised and falls back to the plain list when refused (#13790)', async () => {
    const capability = 'IMAP4rev1 LIST-EXTENDED SPECIAL-USE';
    const flagged = await listImapFolders({ capability, extended: ['() "/" INBOX', '(\\Sent) "/" "Postausgang"'] });
    expect(kindsOf(flagged.folders)).toEqual({ INBOX: 'inbox', Postausgang: 'sent' });
    expect(flagged.commands.filter((line) => line.includes(' LIST '))).toEqual(['A003 LIST "" "*" RETURN (SPECIAL-USE)']);

    const refused = await listImapFolders({ capability, extended: 'refuse', plain: ['() "/" INBOX', '() "/" Sent'] });
    expect(kindsOf(refused.folders)).toEqual({ INBOX: 'inbox', Sent: 'sent' });

    // CREATE-SPECIAL-USE alone does not allow RETURN (SPECIAL-USE).
    const createOnly = await listImapFolders({ capability: 'IMAP4rev1 CREATE-SPECIAL-USE', plain: ['() "/" INBOX'] });
    expect(createOnly.commands.some((line) => line.includes('RETURN'))).toBe(false);
  });

  it('puts the flagged folder of a kind first and sorts duplicates after every other kind (#13790)', async () => {
    const { folders } = await listImapFolders({
      plain: [
        '() "/" INBOX',
        '() "/" "Sent Items"',
        '(\\Sent) "/" Sent',
        '() "/" "Sent Messages"',
        '() "/" Archive',
        '() "/" Junk',
        '() "/" Spam',
        '() "/" Trash',
        '() "/" Work',
      ],
    });
    expect(folders.map((folder) => [folder.providerFolderId, folder.kind, folder.sortOrder])).toEqual([
      ['INBOX', 'inbox', 10],
      ['Sent', 'sent', 20],
      ['Archive', 'archive', 40],
      ['Junk', 'spam', 50],
      ['Trash', 'trash', 60],
      ['Sent Items', 'sent', 62],
      ['Spam', 'spam', 65],
      ['Sent Messages', 'sent', 72],
      ['Work', 'custom', 100],
    ]);
  });

  it('keeps the usual folder of each kind ahead of one a mail program added (#13790)', async () => {
    const names = ['INBOX', 'Archive', 'Deleted Items', 'Deleted Messages', 'Junk', 'Sent', 'Sent Messages', 'Trash'];
    const { folders } = await listImapFolders({ plain: names.map((name) => `() "/" "${name}"`) });
    // The sync worker reads the first six.
    expect(folders.slice(0, 6).map((folder) => folder.providerFolderId)).toEqual([
      'INBOX',
      'Sent',
      'Archive',
      'Junk',
      'Deleted Items',
      'Trash',
    ]);

    const nested = await listImapFolders({ plain: ['() "." "INBOX.Deleted Messages"', '() "." INBOX.Trash'] });
    expect(nested.folders.map((folder) => folder.providerFolderId)).toEqual(['INBOX.Trash', 'INBOX.Deleted Messages']);
  });

  it('skips a malformed LIST answer without heavy backtracking (#13790)', async () => {
    const { folders } = await listImapFolders({ plain: [`() "/" "${'\\'.repeat(60_001)}`, '() "\\\\" "INBOX\\\\Sent"'] });
    expect(kindsOf(folders)).toEqual({ 'INBOX\\Sent': 'sent' });
  });

  it('excludes virtual IMAP folders flagged \\All, \\Flagged, or \\Important from custom sync (#13850)', async () => {
    const { folders } = await listImapFolders({
      capability: 'IMAP4rev1 SPECIAL-USE',
      extended: [
        '(\\HasNoChildren) "/" INBOX',
        '(\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"',
        '(\\HasNoChildren \\All) "/" "[Gmail]/All Mail"',
        '(\\HasNoChildren \\Flagged) "/" "[Gmail]/Starred"',
        '(\\HasNoChildren \\Important) "/" "[Gmail]/Important"',
        '(\\HasNoChildren) "/" "Projects/Alpha"',
      ],
    });
    expect(folders.map((folder) => [folder.providerFolderId, folder.kind])).toEqual([
      ['INBOX', 'inbox'],
      ['[Gmail]/Sent Mail', 'sent'],
      ['Projects/Alpha', 'custom'],
    ]);
  });

  it('reports foldersComplete accurately from verifyAndListFoldersDetailed (#13850)', async () => {
    const runDetailed = async (lines: string[]) => {
      const { socket } = createMockImapSocket((line, emit) => {
        const [tag = '', cmd = ''] = line.split(' ');
        if (cmd === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK\r\n`);
        else if (cmd === 'LOGIN') emit(`${tag} OK\r\n`);
        else if (cmd === 'LIST') {
          emit(`${lines.map((row) => `* LIST ${row}\r\n`).join('')}${tag} OK\r\n`);
        }
      });
      const connector = new LudyMailImapSmtpConnector({ connectFn: (async () => socket) as never, timeoutMs: 2000 });
      return connector.verifyAndListFoldersDetailed(
        { imapHost: 'imap.example.com', imapPort: 993, smtpHost: 'smtp.example.com', smtpPort: 587 },
        { kind: 'imap_smtp', username: 'u@example.com', password: 'pw' },
      );
    };

    const complete = await runDetailed([
      '(\\HasNoChildren) "/" INBOX',
      '(\\HasNoChildren \\All) "/" "[Gmail]/All Mail"',
      '(\\HasNoChildren) "/" "Projects/Alpha"',
    ]);
    expect(complete.foldersComplete).toBe(true);

    const malformed = await runDetailed([
      '(\\HasNoChildren) "/" INBOX',
      'UNPARSEABLE GARBAGE LINE',
    ]);
    expect(malformed.foldersComplete).toBe(false);

    const literal = await runDetailed([
      '(\\HasNoChildren) "/" INBOX',
      '(\\HasNoChildren) "/" {12}',
    ]);
    expect(literal.foldersComplete).toBe(false);
    expect(literal.folders.map((f) => f.providerFolderId)).toEqual(['INBOX']);

    const noInbox = await runDetailed(['(\\HasNoChildren) "/" "Projects/Alpha"']);
    expect(noInbox.foldersComplete).toBe(false);
  });

  it('omits IMAP subfolders under Trash, Spam, and Drafts (including \\Noselect parents) regardless of LIST order (#13850)', async () => {
    const slash = await listImapFolders({
      capability: 'IMAP4rev1 SPECIAL-USE',
      extended: [
        '(\\HasNoChildren) "/" "Trash/Old Project"',
        '(\\HasNoChildren) "/" "Drafts/Work"',
        '(\\HasNoChildren) "/" "Spam/Sub"',
        '(\\Noselect \\Trash) "/" "Trash"',
        '(\\HasNoChildren \\Drafts) "/" "Drafts"',
        '(\\HasNoChildren \\Junk) "/" "Spam"',
        '(\\HasNoChildren) "/" INBOX',
        '(\\HasNoChildren) "/" "Projects/Live"',
      ],
    });
    expect(slash.folders.map((f) => [f.providerFolderId, f.kind])).toEqual([
      ['INBOX', 'inbox'],
      ['Drafts', 'drafts'],
      ['Spam', 'spam'],
      ['Projects/Live', 'custom'],
    ]);

    const dot = await listImapFolders({
      plain: [
        '() "." "INBOX.Trash.Old"',
        '() "." "INBOX.Trash"',
        '() "." "INBOX.Projects.Live"',
        '() "." "INBOX"',
      ],
    });
    expect(dot.folders.map((f) => [f.providerFolderId, f.kind])).toEqual([
      ['INBOX', 'inbox'],
      ['INBOX.Trash', 'trash'],
      ['INBOX.Projects.Live', 'custom'],
    ]);
  });

  it('maps unauthorized_client and invalid_grant to 401 while keeping invalid_client and AADSTS700016 at 503 on OAuth refresh (#14073)', async () => {
    const makeRefreshMock = (status: number, body: Record<string, unknown>) =>
      (async () => ({
        status,
        headers: {},
        body: Buffer.from(JSON.stringify(body), 'utf8'),
      })) as never;

    for (const [status, error, expectedStatus] of [
      [400, 'unauthorized_client', 401],
      [400, 'invalid_grant', 401],
      [401, 'invalid_client', 503],
      [500, 'server_error', 503],
    ] as const) {
      const gmail = new LudyMailGmailConnector({
        clientId: 'gid',
        clientSecret: 'gsec',
        requestFn: makeRefreshMock(status, { error }),
      });
      await expect(gmail.refreshToken('rt-1')).rejects.toMatchObject({
        code: 'OAUTH_REFRESH_FAILED',
        status: expectedStatus,
      });

      const outlook = new LudyMailOutlookConnector({
        clientId: 'oid',
        clientSecret: 'osec',
        requestFn: makeRefreshMock(status, { error }),
      });
      await expect(outlook.refreshToken('rt-1')).rejects.toMatchObject({
        code: 'OAUTH_REFRESH_FAILED',
        status: expectedStatus,
      });
    }

    // Entra AADSTS700016 (app not found in tenant) is operator misconfiguration and must stay retryable 503.
    const outlookWrongApp = new LudyMailOutlookConnector({
      clientId: 'oid',
      clientSecret: 'osec',
      requestFn: makeRefreshMock(400, { error: 'unauthorized_client', error_codes: [700016] }),
    });
    await expect(outlookWrongApp.refreshToken('rt-1')).rejects.toMatchObject({
      code: 'OAUTH_REFRESH_FAILED',
      status: 503,
    });
  });

  it('reuses a single IMAP connection and login across folder listing and 15 folders (#14296)', async () => {
    const cfg = {
      imapHost: 'imap.example.com',
      imapPort: 993 as const,
      smtpHost: 'smtp.example.com',
      smtpPort: 465 as const,
    };
    const sec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'secret' };
    const folderNames = [
      'INBOX',
      'Sent',
      'Archive',
      'Spam',
      'Trash',
      ...Array.from({ length: 10 }, (_, i) => `Folder-${i + 1}`),
    ];

    let connectCalls = 0;
    let loginCalls = 0;
    let capabilityCalls = 0;
    let listCalls = 0;
    let logoutCalls = 0;
    const examined: string[] = [];
    const seenTags = new Set<string>();

    const connector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      syncCeilingMs: 10_000,
      connectFn: (async () => {
        connectCalls += 1;
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          expect(seenTags.has(tag)).toBe(false);
          seenTags.add(tag);
          if (upper === 'LOGIN') {
            loginCalls += 1;
            emit(`${tag} OK LOGIN\r\n`);
          } else if (upper === 'CAPABILITY') {
            capabilityCalls += 1;
            emit(`* CAPABILITY IMAP4rev1 SPECIAL-USE CONDSTORE\r\n${tag} OK CAPABILITY\r\n`);
          } else if (upper === 'LIST') {
            listCalls += 1;
            const listLines = [
              '* LIST (\\HasNoChildren) "/" "INBOX"',
              '* LIST (\\Sent) "/" "Sent"',
              '* LIST (\\Archive) "/" "Archive"',
              '* LIST (\\Junk) "/" "Spam"',
              '* LIST (\\Trash) "/" "Trash"',
              ...Array.from({ length: 10 }, (_, i) => `* LIST (\\HasNoChildren) "/" "Folder-${i + 1}"`),
            ];
            emit(`${listLines.join('\r\n')}\r\n${tag} OK LIST\r\n`);
          } else if (upper === 'EXAMINE') {
            const folder = rest[0]?.replace(/^"|"$/g, '') ?? '';
            examined.push(folder);
            emit(`* 0 EXISTS\r\n* OK [UIDVALIDITY 42]\r\n* OK [UIDNEXT 1]\r\n* OK [HIGHESTMODSEQ 7]\r\n${tag} OK EXAMINE\r\n`);
          } else if (upper === 'LOGOUT') {
            logoutCalls += 1;
            emit(`* BYE\r\n${tag} OK LOGOUT\r\n`);
          }
        });
        return socket;
      }) as never,
    });

    const session = connector.openSyncSession(cfg, sec);
    try {
      const listed = await session.listFoldersDetailed();
      expect(listed.foldersComplete).toBe(true);
      expect(listed.folders).toHaveLength(15);
      for (const name of folderNames) {
        const res = await session.syncFolder(name, {
          uidvalidity: 42,
          uidnext: 1,
          highestmodseq: '7',
          knownUids: [],
        });
        expect(res.state.providerFolderId).toBe(name);
      }
    } finally {
      await session.close();
      await session.close(); // idempotent
    }

    expect(connectCalls).toBe(1);
    expect(loginCalls).toBe(1);
    expect(capabilityCalls).toBe(1);
    expect(listCalls).toBe(1);
    expect(examined).toEqual(folderNames);
    expect(logoutCalls).toBe(1);

    await expect(
      session.syncFolder('INBOX', { uidvalidity: 42, uidnext: 1, highestmodseq: '7', knownUids: [] }),
    ).rejects.toMatchObject({ code: 'MAILBOX_CONNECTION_CLOSED' });
  });

  it('reconnects once on stale reused socket, keeps connection on EXAMINE NO, resets per-folder deadline, and never retries auth failure (#14296)', async () => {
    const cfg = {
      imapHost: 'imap.example.com',
      imapPort: 993 as const,
      smtpHost: 'smtp.example.com',
      smtpPort: 465 as const,
    };
    const sec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'secret' };

    // Case 1: Drop on reused connection during EXAMINE triggers 1 reconnect; subsequent folder reuses the new socket.
    // Also verifies EXAMINE NO keeps the socket usable and per-folder syncCeilingMs resets cleanly.
    let connCount = 0;
    let loginCount = 0;
    let droppedOnce = false;
    let currentSock: tls.TLSSocket | null = null;
    const connector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      syncCeilingMs: 10_000,
      connectFn: (async () => {
        connCount += 1;
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'LOGIN') {
            loginCount += 1;
            emit(`${tag} OK LOGIN\r\n`);
          } else if (upper === 'CAPABILITY') {
            emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY\r\n`);
          } else if (upper === 'EXAMINE') {
            const folder = rest[0]?.replace(/^"|"$/g, '') ?? '';
            if (folder === 'Sent' && !droppedOnce) {
              droppedOnce = true;
              currentSock?.destroy();
              return;
            }
            if (folder === 'Missing') {
              emit(`${tag} NO [NONEXISTENT] Unknown mailbox\r\n`);
              return;
            }
            emit(`* 0 EXISTS\r\n* OK [UIDVALIDITY 10]\r\n* OK [UIDNEXT 1]\r\n${tag} OK EXAMINE\r\n`);
          } else if (upper === 'LOGOUT') {
            emit(`* BYE\r\n${tag} OK LOGOUT\r\n`);
          }
        });
        currentSock = socket;
        return socket;
      }) as never,
    });

    const session = connector.openSyncSession(cfg, sec);
    try {
      await session.syncFolder('INBOX', { uidvalidity: 10, uidnext: 1, highestmodseq: null, knownUids: [] }, { syncCeilingMs: 40 });
      // Wait past INBOX's 40 ms deadline to prove the next folder gets a fresh overallDeadline.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const sentRes = await session.syncFolder('Sent', { uidvalidity: 10, uidnext: 1, highestmodseq: null, knownUids: [] }, { syncCeilingMs: 2_000 });
      expect(sentRes.state.providerFolderId).toBe('Sent');
      await expect(
        session.syncFolder('Missing', { uidvalidity: null, uidnext: null, highestmodseq: null, knownUids: [] }),
      ).rejects.toMatchObject({ code: 'MAILBOX_SYNC_FAILED' });
      const archiveRes = await session.syncFolder('Archive', { uidvalidity: 10, uidnext: 1, highestmodseq: null, knownUids: [] });
      expect(archiveRes.state.providerFolderId).toBe('Archive');
    } finally {
      await session.close();
    }
    expect(connCount).toBe(2);
    expect(loginCount).toBe(2);

    // Case 2: Login NO [LIMIT] fails immediately with zero reconnect attempts.
    let authConnects = 0;
    let authLogins = 0;
    const authConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        authConnects += 1;
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = ''] = line.split(' ');
          if (cmd.toUpperCase() === 'LOGIN') {
            authLogins += 1;
            emit(`${tag} NO [LIMIT] Too many logins\r\n`);
          }
        });
        return socket;
      }) as never,
    });
    const authSession = authConnector.openSyncSession(cfg, sec);
    try {
      await expect(authSession.listFoldersDetailed()).rejects.toMatchObject({ code: 'MAILBOX_AUTH_FAILED' });
    } finally {
      await authSession.close();
    }
    expect(authConnects).toBe(1);
    expect(authLogins).toBe(1);

    // Case 3: Missing FETCH completion tag after 200 untagged lines tears down the socket instead of reusing it.
    let overflowConns = 0;
    const overflowConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        overflowConns += 1;
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'EXAMINE') {
            const folder = rest[0]?.replace(/^"|"$/g, '') ?? '';
            if (folder === 'Noisy') {
              emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 10]\r\n* OK [UIDNEXT 2]\r\n${tag} OK EXAMINE\r\n`);
            } else {
              emit(`* 0 EXISTS\r\n* OK [UIDVALIDITY 10]\r\n* OK [UIDNEXT 1]\r\n${tag} OK EXAMINE\r\n`);
            }
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
            emit(`* SEARCH 1\r\n${tag} OK SEARCH\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            const arg = rest.slice(1).join(' ');
            if (arg.includes('RFC822.SIZE')) {
              emit(`* 1 FETCH (UID 1 RFC822.SIZE 40)\r\n${tag} OK FETCH\r\n`);
            } else {
              const spam = Array.from({ length: 205 }, (_, i) => `* ${i + 1} RECENT`).join('\r\n');
              emit(`${spam}\r\n`);
            }
          } else if (upper === 'LOGOUT') {
            emit(`* BYE\r\n${tag} OK LOGOUT\r\n`);
          }
        });
        return socket;
      }) as never,
    });
    const overflowSession = overflowConnector.openSyncSession(cfg, sec);
    try {
      await expect(
        overflowSession.syncFolder('Noisy', { uidvalidity: 10, uidnext: 1, highestmodseq: null, knownUids: [] }),
      ).rejects.toMatchObject({ code: 'MAILBOX_PROTOCOL_OVERFLOW' });
      const clean = await overflowSession.syncFolder('Archive', { uidvalidity: 10, uidnext: 1, highestmodseq: null, knownUids: [] });
      expect(clean.state.providerFolderId).toBe('Archive');
    } finally {
      await overflowSession.close();
    }
    expect(overflowConns).toBe(2);
  });

  it('completes a full chunked flag sweep before trusting HIGHESTMODSEQ on post-login CONDSTORE transition (#14317)', async () => {
    const cfg = {
      imapHost: 'imap.example.com',
      imapPort: 993 as const,
      smtpHost: 'smtp.example.com',
      smtpPort: 465 as const,
    };
    const sec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'secret' };
    const seq600 = Array.from({ length: 600 }, (_, i) => i + 1);
    const expandSeq = (spec: string): number[] => {
      const out: number[] = [];
      for (const part of spec.split(',')) {
        const [aStr, bStr] = part.split(':');
        const a = Number(aStr);
        const b = bStr === undefined ? a : Number(bStr);
        for (let u = a; u <= b; u += 1) out.push(u);
      }
      return out;
    };

    const makeServer = (opts: {
      condstorePostLoginOnly: boolean;
      highestmodseq: string;
      failSecondFetch?: boolean;
      staleUid?: number;
      unreadUid?: number;
      noModseq?: boolean;
    }) => {
      const fetchCmds: string[] = [];
      let loggedIn = false;
      let fetchCalls = 0;
      const connector = new LudyMailImapSmtpConnector({
        connectFn: (async () => {
          const { socket } = createMockImapSocket((line, emit) => {
            const [tag = '', cmd = '', ...rest] = line.split(' ');
            const upper = cmd.toUpperCase();
            if (upper === 'CAPABILITY') {
              const caps = !opts.condstorePostLoginOnly || loggedIn ? 'IMAP4rev1 CONDSTORE' : 'IMAP4rev1';
              emit(`* CAPABILITY ${caps}\r\n${tag} OK CAPABILITY completed\r\n`);
            } else if (upper === 'LOGIN') {
              loggedIn = true;
              emit(`${tag} OK LOGIN completed\r\n`);
            } else if (upper === 'EXAMINE') {
              const modseqLine = opts.noModseq ? '* OK [NOMODSEQ]' : `* OK [HIGHESTMODSEQ ${opts.highestmodseq}]`;
              emit(`* 600 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 601]\r\n${modseqLine}\r\n${tag} OK EXAMINE completed\r\n`);
            } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
              emit(`* SEARCH ${seq600.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
            } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
              fetchCalls += 1;
              fetchCmds.push(rest.slice(1).join(' '));
              if (opts.failSecondFetch && fetchCalls === 2) {
                emit(`${tag} NO temporary failure\r\n`);
                return;
              }
              const uids = expandSeq(rest[1]!);
              for (const u of uids) {
                const flags =
                  opts.staleUid !== undefined && u === opts.staleUid
                    ? '\\Seen \\Flagged'
                    : opts.unreadUid !== undefined && u === opts.unreadUid
                      ? ''
                      : '\\Seen';
                emit(`* ${u} FETCH (UID ${u} FLAGS (${flags}))\r\n`);
              }
              emit(`${tag} OK FETCH completed\r\n`);
            } else if (upper === 'LOGOUT') {
              emit(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
            }
          });
          return socket;
        }) as never,
      });
      return { connector, fetchCmds };
    };

    // 1) Standalone syncFolder sees pre-login CAPABILITY without CONDSTORE while EXAMINE still returns HIGHESTMODSEQ 500.
    // Rotating sweep covers only UIDs 1..200 and saves flagSweepOffset: 200 and condstoreSynced: false.
    const preLogin = makeServer({ condstorePostLoginOnly: true, highestmodseq: '500', staleUid: 550 });
    const rotatingRes = await preLogin.connector.syncFolder(
      cfg,
      sec,
      'INBOX',
      { uidvalidity: 77, uidnext: 601, highestmodseq: null, knownUids: seq600 },
      { maxMessages: 50 },
    );
    expect(preLogin.fetchCmds).toHaveLength(1);
    expect(preLogin.fetchCmds[0]).not.toContain('CHANGEDSINCE');
    expect(rotatingRes.nextFlagSweepOffset).toBe(200);
    expect(rotatingRes.state.highestmodseq).toBe('500');
    expect(rotatingRes.condstoreSynced).toBe(false);

    // 2) Transition to ImapSyncSession (post-login CAPABILITY advertises CONDSTORE) with unchanged HIGHESTMODSEQ 500.
    // Must run a full chunked sweep WITHOUT CHANGEDSINCE to reconcile UID 550 before marking condstoreSynced: true.
    // First attempt fails on chunk 2 -> keeps condstoreSynced: false and pins condstoreTargetModseq: '500'.
    const runOnSession = async (
      connector: LudyMailImapSmtpConnector,
      prior: Parameters<ReturnType<LudyMailImapSmtpConnector['openSyncSession']>['syncFolder']>[1],
    ) => {
      const session = connector.openSyncSession(cfg, sec);
      try {
        return await session.syncFolder('INBOX', prior);
      } finally {
        await session.close();
      }
    };

    const transitionFail = makeServer({
      condstorePostLoginOnly: true,
      highestmodseq: '500',
      failSecondFetch: true,
      staleUid: 550,
    });
    const partialRes = await runOnSession(transitionFail.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: rotatingRes.state.highestmodseq,
      knownUids: seq600,
      flagSweepOffset: rotatingRes.nextFlagSweepOffset,
      condstoreSynced: rotatingRes.condstoreSynced,
    });
    expect(transitionFail.fetchCmds).toEqual([
      '1:500 (UID FLAGS)',
      '501:600 (UID FLAGS)',
    ]);
    expect(partialRes.condstoreSynced).toBe(false);
    expect(partialRes.nextCondstoreFullSweep).toBe(true);
    expect(partialRes.nextCondstoreAfterUid).toBe(500);
    expect(partialRes.nextCondstoreTargetModseq).toBe('500');
    expect(partialRes.hasMore).toBe(true);

    // 3) Resuming the interrupted transition sweep continues WITHOUT CHANGEDSINCE for UIDs 501..600,
    // catches stale UID 550 even as server HIGHESTMODSEQ rises to 520, commits pass-1 target 500, and marks condstoreSynced: true.
    const transitionResume = makeServer({ condstorePostLoginOnly: true, highestmodseq: '520', staleUid: 550 });
    const completedRes = await runOnSession(transitionResume.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: partialRes.state.highestmodseq,
      knownUids: seq600,
      condstoreAfterUid: partialRes.nextCondstoreAfterUid,
      condstoreTargetModseq: partialRes.nextCondstoreTargetModseq,
      condstoreSynced: partialRes.condstoreSynced,
      condstoreFullSweep: partialRes.nextCondstoreFullSweep,
    });
    expect(transitionResume.fetchCmds).toEqual(['501:600 (UID FLAGS)']);
    expect(completedRes.flagUpdates).toContainEqual({
      providerUid: 550,
      providerFolderId: 'INBOX',
      isRead: true,
      isFlagged: true,
    });
    expect(completedRes.condstoreSynced).toBe(true);
    expect(completedRes.nextCondstoreFullSweep).toBe(false);
    expect(completedRes.nextCondstoreAfterUid).toBe(0);
    expect(completedRes.nextCondstoreTargetModseq).toBeNull();
    expect(completedRes.state.highestmodseq).toBe('500');
    expect(completedRes.hasMore).toBe(true);

    // 4) Steady-state CONDSTORE with condstoreSynced: true uses delta CHANGEDSINCE when MODSEQ rises
    // (still emitting explicit false flags for real server-side changes) and skips UID FETCH entirely when unchanged.
    const steadyDelta = makeServer({ condstorePostLoginOnly: true, highestmodseq: '520', unreadUid: 10 });
    const deltaRes = await runOnSession(steadyDelta.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: completedRes.state.highestmodseq,
      knownUids: seq600,
      condstoreSynced: completedRes.condstoreSynced,
    });
    expect(steadyDelta.fetchCmds).toEqual([
      '1:500 (UID FLAGS) (CHANGEDSINCE 500)',
      '501:600 (UID FLAGS) (CHANGEDSINCE 500)',
    ]);
    expect(deltaRes.flagUpdates).toContainEqual({
      providerUid: 10,
      providerFolderId: 'INBOX',
      isRead: false,
      isFlagged: false,
    });
    expect(deltaRes.state.highestmodseq).toBe('520');
    expect(deltaRes.condstoreSynced).toBe(true);
    expect(deltaRes.hasMore).toBe(false);

    const steadyIdle = makeServer({ condstorePostLoginOnly: true, highestmodseq: '520' });
    const idleRes = await runOnSession(steadyIdle.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: deltaRes.state.highestmodseq,
      knownUids: seq600,
      condstoreSynced: deltaRes.condstoreSynced,
    });
    expect(steadyIdle.fetchCmds).toEqual([]);
    expect(idleRes.condstoreSynced).toBe(true);

    // 5) Pre-existing cursor with highestmodseq and NO condstoreSynced marker (even with flagSweepOffset: 0)
    // safely runs one additive full chunked sweep without CHANGEDSINCE before trusting highestmodseq,
    // omitting false flags so Ludy-local read/star state and thread-level stars survive.
    const legacyCursor = makeServer({ condstorePostLoginOnly: true, highestmodseq: '520', staleUid: 550, unreadUid: 551 });
    const legacyRes = await runOnSession(legacyCursor.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: '520',
      knownUids: seq600,
    });
    expect(legacyCursor.fetchCmds).toEqual([
      '1:500 (UID FLAGS)',
      '501:600 (UID FLAGS)',
    ]);
    expect(legacyRes.flagUpdates).toContainEqual({
      providerUid: 550,
      providerFolderId: 'INBOX',
      isRead: true,
      isFlagged: true,
    });
    expect(legacyRes.flagUpdates).toContainEqual({
      providerUid: 552,
      providerFolderId: 'INBOX',
      isRead: true,
    });
    expect(legacyRes.flagUpdates.some((u) => u.providerUid === 551)).toBe(false);
    expect(legacyRes.flagUpdates.some((u) => u.isRead === false || u.isFlagged === false)).toBe(false);
    expect(legacyRes.condstoreSynced).toBe(true);

    // 5b) Legacy partial CHANGEDSINCE cursor (condstoreAfterUid: 500, target set, NO condstoreSynced / condstoreFullSweep)
    // must ignore the untrusted partial offset, restart from UID 1 without CHANGEDSINCE, hold prior highestmodseq 500
    // with hasMore: true so the follow-up delta catches remote flag-clears above 500, and reconcile stale UID <= 500 (UID 300).
    const legacyPartial = makeServer({ condstorePostLoginOnly: true, highestmodseq: '540', staleUid: 300 });
    const legacyPartialRes = await runOnSession(legacyPartial.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: '500',
      knownUids: seq600,
      condstoreAfterUid: 500,
      condstoreTargetModseq: '500',
    });
    expect(legacyPartial.fetchCmds).toEqual([
      '1:500 (UID FLAGS)',
      '501:600 (UID FLAGS)',
    ]);
    expect(legacyPartialRes.flagUpdates).toContainEqual({
      providerUid: 300,
      providerFolderId: 'INBOX',
      isRead: true,
      isFlagged: true,
    });
    expect(legacyPartialRes.state.highestmodseq).toBe('500');
    expect(legacyPartialRes.condstoreSynced).toBe(true);
    expect(legacyPartialRes.nextCondstoreFullSweep).toBe(false);
    expect(legacyPartialRes.hasMore).toBe(true);

    // 5c) Legacy upgrade from highestmodseq 500 without condstoreSynced when server is at 501 with a remote
    // unstar/unread (UID 42): Pass 1 drops false values while additive-only, holds highestmodseq at 500,
    // and schedules Pass 2 (CHANGEDSINCE 500) which delivers the explicit false flags and advances to 501.
    const legacyDeltaUpgrade = makeServer({ condstorePostLoginOnly: true, highestmodseq: '501', staleUid: 550, unreadUid: 42 });
    const legacyPass1 = await runOnSession(legacyDeltaUpgrade.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: '500',
      knownUids: seq600,
    });
    expect(legacyDeltaUpgrade.fetchCmds).toEqual([
      '1:500 (UID FLAGS)',
      '501:600 (UID FLAGS)',
    ]);
    expect(legacyPass1.flagUpdates.some((u) => u.providerUid === 42)).toBe(false);
    expect(legacyPass1.flagUpdates).toContainEqual({
      providerUid: 550,
      providerFolderId: 'INBOX',
      isRead: true,
      isFlagged: true,
    });
    expect(legacyPass1.state.highestmodseq).toBe('500');
    expect(legacyPass1.condstoreSynced).toBe(true);
    expect(legacyPass1.hasMore).toBe(true);

    const legacyDeltaFollowup = makeServer({ condstorePostLoginOnly: true, highestmodseq: '501', unreadUid: 42 });
    const legacyPass2 = await runOnSession(legacyDeltaFollowup.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: legacyPass1.state.highestmodseq,
      knownUids: seq600,
      condstoreSynced: legacyPass1.condstoreSynced,
    });
    expect(legacyDeltaFollowup.fetchCmds).toEqual([
      '1:500 (UID FLAGS) (CHANGEDSINCE 500)',
      '501:600 (UID FLAGS) (CHANGEDSINCE 500)',
    ]);
    expect(legacyPass2.flagUpdates).toContainEqual({
      providerUid: 42,
      providerFolderId: 'INBOX',
      isRead: false,
      isFlagged: false,
    });
    expect(legacyPass2.state.highestmodseq).toBe('501');
    expect(legacyPass2.condstoreSynced).toBe(true);
    expect(legacyPass2.hasMore).toBe(false);

    // 5d) Multi-pass legacy upgrade (Pass 1a fails with target 505, Pass 1b finishes at server 510)
    // still holds highestmodseq at priorState.highestmodseq (500) so changes at 501..510 are not skipped.
    const legacyMultiFail = makeServer({ condstorePostLoginOnly: true, highestmodseq: '505', failSecondFetch: true });
    const legacyMulti1 = await runOnSession(legacyMultiFail.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: '500',
      knownUids: seq600,
    });
    expect(legacyMulti1.condstoreSynced).toBe(false);
    expect(legacyMulti1.nextCondstoreFullSweep).toBe(true);
    expect(legacyMulti1.nextCondstoreTargetModseq).toBe('505');
    expect(legacyMulti1.state.highestmodseq).toBe('500');

    const legacyMultiDone = makeServer({ condstorePostLoginOnly: true, highestmodseq: '510' });
    const legacyMulti2 = await runOnSession(legacyMultiDone.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: legacyMulti1.state.highestmodseq,
      knownUids: seq600,
      condstoreAfterUid: legacyMulti1.nextCondstoreAfterUid,
      condstoreTargetModseq: legacyMulti1.nextCondstoreTargetModseq,
      condstoreSynced: legacyMulti1.condstoreSynced,
      condstoreFullSweep: legacyMulti1.nextCondstoreFullSweep,
    });
    expect(legacyMulti2.condstoreSynced).toBe(true);
    expect(legacyMulti2.state.highestmodseq).toBe('500');
    expect(legacyMulti2.hasMore).toBe(true);

    // 6) Reverting to [NOMODSEQ] clears condstoreSynced to false so a later re-enable sweeps cleanly again.
    const noModseq = makeServer({ condstorePostLoginOnly: true, highestmodseq: '520', noModseq: true });
    const noModseqRes = await runOnSession(noModseq.connector, {
      uidvalidity: 77,
      uidnext: 601,
      highestmodseq: '520',
      knownUids: seq600,
      condstoreSynced: true,
    });
    expect(noModseqRes.state.highestmodseq).toBeNull();
    expect(noModseqRes.condstoreSynced).toBe(false);
  });

  it('pushes move, read, and flag writebacks across Gmail, Outlook, IMAP, and Sandbox connectors (#13642)', async () => {
    type MockReqInit = { method?: string; headers?: Record<string, string>; body?: Buffer | Uint8Array };
    // 1. Gmail per-message modify on move with removeProviderFolderIds + 404 idempotency + 403 rateLimit retryable
    const gmailCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const gmail = new LudyMailGmailConnector({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: (async (url: string, init: MockReqInit) => {
        const body = init.body ? (JSON.parse(Buffer.from(init.body).toString('utf8')) as Record<string, unknown>) : {};
        gmailCalls.push({ url, body });
        if (url.includes('/threads/missing/modify') || url.includes('/messages/gm3/modify')) {
          return { status: 404, headers: {}, body: Buffer.from('{}') };
        }
        if (url.includes('/messages/gm-rl/modify')) {
          return {
            status: 403,
            headers: {},
            body: Buffer.from(JSON.stringify({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } })),
          };
        }
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: 't1' })) };
      }) as never,
    });
    const gmailRes = await gmail.applyThreadChanges('tok', {
      providerThreadId: 't1',
      messages: [
        { messageId: 'm1', providerFolderId: 'Label_1', folderKind: 'custom', providerMessageId: 'gm1', providerUid: null, eligibleForMove: true, eligibleForRead: true },
        { messageId: 'm2', providerFolderId: 'SENT', folderKind: 'sent', providerMessageId: 'gm2', providerUid: null, eligibleForMove: true, eligibleForRead: true },
        { messageId: 'm-new', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'gm-new', providerUid: null, eligibleForMove: false, eligibleForRead: false },
      ],
      moveTo: { folderKind: 'archive', providerFolderId: 'ARCHIVE', removeProviderFolderIds: ['Label_2'] },
      isRead: true,
      isFlagged: true,
    });
    expect(gmailCalls).toHaveLength(3);
    expect(gmailCalls[0]!.url).toContain('/messages/gm1/modify');
    expect(gmailCalls[0]!.body).toEqual({
      addLabelIds: ['STARRED'],
      removeLabelIds: ['UNREAD', 'INBOX', 'SPAM', 'TRASH', 'Label_2', 'Label_1'],
    });
    expect(gmailCalls[1]!.url).toContain('/messages/gm2/modify');
    expect(gmailCalls[1]!.body).toEqual({
      addLabelIds: ['STARRED'],
      removeLabelIds: ['UNREAD'],
    });
    expect(gmailCalls[2]!.url).toContain('/messages/gm-new/modify');
    expect(gmailCalls[2]!.body).toEqual({
      addLabelIds: ['STARRED'],
      removeLabelIds: [],
    });
    expect(gmailRes.movedMessages).toEqual([{ messageId: 'm1' }]);
    const missingRes = await gmail.applyThreadChanges('tok', {
      providerThreadId: 'missing',
      messages: [{ messageId: 'm3', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'gm3', providerUid: null }],
      isRead: false,
    });
    expect(missingRes.movedMessages).toEqual([]);
    await expect(
      gmail.applyThreadChanges('tok', {
        providerThreadId: 't-rl',
        messages: [{ messageId: 'm-rl', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'gm-rl', providerUid: null }],
        moveTo: { folderKind: 'archive', providerFolderId: 'ARCHIVE' },
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false }),
    });

    // 2. Outlook combined PATCH (isRead + flag) before POST /move returning new Graph message id
    const outlookCalls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const outlook = new LudyMailOutlookConnector({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: (async (url: string, init: MockReqInit) => {
        const body = init.body && init.body.byteLength > 0
          ? (JSON.parse(Buffer.from(init.body).toString('utf8')) as Record<string, unknown>)
          : {};
        outlookCalls.push({ method: init.method ?? 'GET', url, body });
        if (url.endsWith('/move')) {
          return { status: 201, headers: {}, body: Buffer.from(JSON.stringify({ id: 'om1-moved' })) };
        }
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: 'om1' })) };
      }) as never,
    });
    const outlookRes = await outlook.applyThreadChanges('tok', {
      providerThreadId: 'conv-1',
      messages: [
        { messageId: 'm1', providerFolderId: 'inbox-id', folderKind: 'inbox', providerMessageId: 'om1', providerUid: null },
        { messageId: 'm-rfc', providerFolderId: 'sent-id', folderKind: 'sent', providerMessageId: '<local@example.com>', providerUid: null },
      ],
      moveTo: { folderKind: 'trash', providerFolderId: 'deleted-id' },
      isRead: false,
      isFlagged: true,
    });
    expect(outlookCalls).toHaveLength(2);
    expect(outlookCalls[0]).toEqual({
      method: 'PATCH',
      url: 'https://graph.microsoft.com/v1.0/me/messages/om1',
      body: { isRead: false, flag: { flagStatus: 'flagged' } },
    });
    expect(outlookCalls[1]).toEqual({
      method: 'POST',
      url: 'https://graph.microsoft.com/v1.0/me/messages/om1/move',
      body: { destinationId: 'deleted-id' },
    });
    expect(outlookRes.movedMessages).toEqual([{ messageId: 'm1', providerMessageId: 'om1-moved' }]);
    expect(outlookRes.hasDeferredMessages).toBe(true);

    // 3. IMAP UID MOVE with UIDVALIDITY check + COPYUID parsing (RFC 6851)
    const moveCommands: string[] = [];
    const imapMoveConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          moveCommands.push(line);
          const upper = cmd.toUpperCase();
          if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'SELECT') emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n${tag} OK [READ-WRITE] SELECT\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'STORE') emit(`${tag} OK STORE\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'MOVE') emit(`* OK [COPYUID 77 10 205]\r\n${tag} OK MOVE\r\n`);
          else if (upper === 'LOGOUT') emit(`* BYE\r\n${tag} OK LOGOUT\r\n`);
        });
        return socket;
      }) as never,
    });
    const imapCfg = { imapHost: 'imap.example.com', imapPort: 993 as const, smtpHost: 'smtp.example.com', smtpPort: 465 as const };
    const imapSec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'secret' };
    const imapMoveRes = await imapMoveConnector.applyThreadChanges(imapCfg, imapSec, {
      providerThreadId: 'imap:INBOX:77:10',
      messages: [
        {
          messageId: 'm1',
          providerFolderId: 'INBOX',
          folderKind: 'inbox',
          providerMessageId: 'imap:INBOX:77:10',
          providerUid: 10,
          expectedUidvalidity: 77,
        },
      ],
      moveTo: { folderKind: 'archive', providerFolderId: 'Archive' },
      isRead: true,
      isFlagged: false,
    });
    expect(moveCommands.some((c) => c.includes('UID STORE 10 +FLAGS.SILENT (\\Seen)'))).toBe(true);
    expect(moveCommands.some((c) => c.includes('UID STORE 10 -FLAGS.SILENT (\\Flagged)'))).toBe(true);
    expect(moveCommands.some((c) => c.includes('UID MOVE 10 "Archive"'))).toBe(true);
    expect(imapMoveRes.movedMessages).toEqual([
      { messageId: 'm1', providerUid: 205, destinationUidvalidity: '77' },
    ]);

    // 3b. IMAP UIDVALIDITY mismatch stops before issuing any STORE/MOVE
    const uvMismatchCommands: string[] = [];
    const imapUvMismatch = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = ''] = line.split(' ');
          uvMismatchCommands.push(line);
          const upper = cmd.toUpperCase();
          if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'SELECT') emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 999]\r\n${tag} OK [READ-WRITE] SELECT\r\n`);
          else if (upper === 'LOGOUT') emit(`* BYE\r\n${tag} OK LOGOUT\r\n`);
        });
        return socket;
      }) as never,
    });
    await expect(
      imapUvMismatch.applyThreadChanges(imapCfg, imapSec, {
        providerThreadId: 'imap:INBOX:77:10',
        messages: [
          {
            messageId: 'm1',
            providerFolderId: 'INBOX',
            folderKind: 'inbox',
            providerMessageId: 'imap:INBOX:77:10',
            providerUid: 10,
            expectedUidvalidity: 77,
          },
        ],
        isRead: true,
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_UIDVALIDITY_MISMATCH' });
    expect(uvMismatchCommands.some((c) => c.includes('UID STORE'))).toBe(false);

    // 3c. IMAP refuses bare EXPUNGE when server lacks both MOVE and UIDPLUS
    const noUidPlusCommands: string[] = [];
    const imapNoUidPlus = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = ''] = line.split(' ');
          noUidPlusCommands.push(line);
          const upper = cmd.toUpperCase();
          if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'SELECT') emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 88]\r\n${tag} OK [READ-WRITE] SELECT\r\n`);
          else if (upper === 'LOGOUT') emit(`* BYE\r\n${tag} OK LOGOUT\r\n`);
        });
        return socket;
      }) as never,
    });
    await expect(
      imapNoUidPlus.applyThreadChanges(imapCfg, imapSec, {
        providerThreadId: 'imap:INBOX:88:12',
        messages: [
          {
            messageId: 'm2',
            providerFolderId: 'INBOX',
            folderKind: 'inbox',
            providerMessageId: 'imap:INBOX:88:12',
            providerUid: 12,
            expectedUidvalidity: 88,
          },
        ],
        moveTo: { folderKind: 'trash', providerFolderId: 'Trash' },
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: true }),
    });
    expect(noUidPlusCommands.some((c) => /\bEXPUNGE\b/i.test(c))).toBe(false);

    // 4. IMAP fallback UID COPY + STORE \Deleted + UID EXPUNGE when server lacks MOVE (with Message-ID idempotency check)
    const fallbackCommands: string[] = [];
    const imapFallbackConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          fallbackCommands.push(line);
          const upper = cmd.toUpperCase();
          if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'SELECT' || upper === 'EXAMINE') {
            emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 88]\r\n${tag} OK [READ-WRITE] ${upper}\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            emit(`* 1 FETCH (UID ${rest[1]} RFC822.SIZE 128 INTERNALDATE "01-Jan-2027 09:00:00 +0000")\r\n${tag} OK FETCH\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') emit(`* SEARCH\r\n${tag} OK SEARCH\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'COPY') emit(`${tag} OK [COPYUID 88 12 301] COPY\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'STORE') emit(`${tag} OK STORE\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'EXPUNGE') emit(`${tag} OK EXPUNGE\r\n`);
          else if (upper === 'LOGOUT') emit(`* BYE\r\n${tag} OK LOGOUT\r\n`);
        });
        return socket;
      }) as never,
    });
    const fallbackRes = await imapFallbackConnector.applyThreadChanges(imapCfg, imapSec, {
      providerThreadId: 'imap:INBOX:88:12',
      messages: [
        {
          messageId: 'm2',
          providerFolderId: 'INBOX',
          folderKind: 'inbox',
          providerMessageId: 'imap:INBOX:88:12',
          providerUid: 12,
          expectedUidvalidity: 88,
          rfcMessageId: '<m2@example.com>',
        },
      ],
      moveTo: { folderKind: 'trash', providerFolderId: 'Trash' },
    });
    expect(fallbackCommands.some((c) => c.includes('UID COPY 12 "Trash"'))).toBe(true);
    expect(fallbackCommands.some((c) => c.includes('UID STORE 12 +FLAGS.SILENT (\\Deleted)'))).toBe(true);
    expect(fallbackCommands.some((c) => c.includes('UID EXPUNGE 12'))).toBe(true);
    expect(fallbackRes.movedMessages).toEqual([
      { messageId: 'm2', providerUid: 301, destinationUidvalidity: '88' },
    ]);

    // 5. Sandbox records writeback and mutates in-memory message state
    const sandbox = new LudyMailSandboxConnector();
    sandbox.enqueueInbound('mb-1', {
      providerMessageId: 'sb-1',
      providerThreadId: 'sb-t1',
      providerFolderIds: ['INBOX'],
      rawRfc822: new TextEncoder().encode('From: a@example.com\r\nSubject: Hi\r\n\r\nHello'),
      isRead: false,
      isFlagged: false,
    });
    const sbRes = await sandbox.applyThreadChanges('mb-1', {
      providerThreadId: 'sb-t1',
      messages: [{ messageId: 'm1', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'sb-1', providerUid: null }],
      moveTo: { folderKind: 'archive', providerFolderId: 'ARCHIVE' },
      isRead: true,
      isFlagged: true,
    });
    expect(sbRes.movedMessages).toEqual([{ messageId: 'm1', providerMessageId: 'sb-1' }]);
    expect(sandbox.writebacks('mb-1')).toHaveLength(1);
    const synced = await sandbox.syncIncremental('mb-1', null);
    expect(synced.upserts[0]).toMatchObject({
      isRead: true,
      isFlagged: true,
      providerFolderIds: ['ARCHIVE'],
    });
  });

  it('runs Outlook PATCH pass before POST /move and re-applies IMAP flags to reused target copies (#13642)', async () => {
    // Outlook: permanent 403 on om1 /move must happen after PATCH ran for BOTH om1 and om2,
    // and report failedMoveOnly + flagsApplied so the worker preserves read/flag ack.
    const outlookOrder: string[] = [];
    const outlookTwoPass = new LudyMailOutlookConnector({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: (async (url: string, init: { method?: string }) => {
        outlookOrder.push(`${init.method ?? 'GET'} ${url.split('/me/messages/')[1] ?? url}`);
        if (url.endsWith('/om1/move')) {
          return { status: 403, headers: {}, body: Buffer.from(JSON.stringify({ error: { code: 'ErrorAccessDenied' } })) };
        }
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: 'ok' })) };
      }) as never,
    });
    await expect(
      outlookTwoPass.applyThreadChanges('tok', {
        providerThreadId: 'conv-2',
        messages: [
          { messageId: 'm1', providerFolderId: 'inbox-id', folderKind: 'inbox', providerMessageId: 'om1', providerUid: null },
          { messageId: 'm2', providerFolderId: 'inbox-id', folderKind: 'inbox', providerMessageId: 'om2', providerUid: null },
        ],
        moveTo: { folderKind: 'trash', providerFolderId: 'deleted-id' },
        isRead: true,
        isFlagged: true,
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: true, failedMoveOnly: true, flagsApplied: true }),
    });
    expect(outlookOrder).toEqual(['PATCH om1', 'PATCH om2', 'POST om1/move']);

    // IMAP UIDPLUS fallback: reusing an already-copied UID 401 in Trash must apply \Seen/\Flagged to 401
    // (checked against target UIDVALIDITY) before expunging source UID 15.
    const reuseCmds: string[] = [];
    const imapReuseConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          reuseCmds.push(line);
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') {
            emit('* CAPABILITY IMAP4rev1 UIDPLUS\r\n');
            emit(`${tag} OK done\r\n`);
          } else if (upper === 'LOGIN') {
            emit(`${tag} OK logged in\r\n`);
          } else if (upper === 'SELECT' || upper === 'EXAMINE') {
            const folder = rest.join(' ');
            emit(folder.includes('Trash') ? '* OK [UIDVALIDITY 88]\r\n' : '* OK [UIDVALIDITY 77]\r\n');
            emit(`${tag} OK selected\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            emit('* 1 FETCH (UID 15 RFC822.SIZE 123 INTERNALDATE "01-Jan-2026 00:00:00 +0000")\r\n');
            emit(`${tag} OK fetch\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
            emit('* SEARCH 401\r\n');
            emit(`${tag} OK search\r\n`);
          } else if (upper === 'UID' && (rest[0]?.toUpperCase() === 'STORE' || rest[0]?.toUpperCase() === 'EXPUNGE')) {
            emit(`${tag} OK done\r\n`);
          } else {
            emit(`${tag} OK done\r\n`);
          }
        });
        return socket;
      }) as never,
    });
    const reuseRes = await imapReuseConnector.applyThreadChanges(
      { imapHost: 'imap.example.com', imapPort: 993 as const, smtpHost: 'smtp.example.com', smtpPort: 465 as const },
      { kind: 'imap_smtp', username: 'u@example.com', password: 'pw' },
      {
        providerThreadId: 'imap:INBOX:77:15',
        messages: [
          {
            messageId: 'm-reuse',
            providerFolderId: 'INBOX',
            folderKind: 'inbox',
            providerMessageId: 'imap:INBOX:77:15',
            providerUid: 15,
            expectedUidvalidity: 77,
            rfcMessageId: '<reuse@example.com>',
            eligibleForMove: true,
            eligibleForRead: true,
          },
        ],
        moveTo: { folderKind: 'trash', providerFolderId: 'Trash' },
        isRead: true,
        isFlagged: true,
      },
    );
    expect(reuseCmds.some((c) => c.includes('UID COPY'))).toBe(false);
    expect(reuseCmds.some((c) => c.includes('UID STORE 401 +FLAGS.SILENT (\\Seen)'))).toBe(true);
    expect(reuseCmds.some((c) => c.includes('UID STORE 401 +FLAGS.SILENT (\\Flagged)'))).toBe(true);
    const trashStoreIdx = reuseCmds.findIndex((c) => c.includes('UID STORE 401 +FLAGS.SILENT (\\Seen)'));
    const expungeIdx = reuseCmds.findIndex((c) => c.includes('UID EXPUNGE 15'));
    expect(trashStoreIdx).toBeGreaterThan(-1);
    expect(expungeIdx).toBeGreaterThan(trashStoreIdx);
    expect(reuseRes.movedMessages).toEqual([
      { messageId: 'm-reuse', providerUid: 401, destinationUidvalidity: '88' },
    ]);
  });

  it('defers IMAP moves without COPYUID/Message-ID and preserves failedMoveOnly/flagsApplied on pass-2 SELECT errors (#14339)', async () => {
    const imapCfg = { imapHost: 'imap.example.com', imapPort: 993 as const, smtpHost: 'smtp.example.com', smtpPort: 465 as const };
    const imapSec = { kind: 'imap_smtp' as const, username: 'u@example.com', password: 'pw' };

    // 1. UID MOVE without COPYUID and without Message-ID marks hasUnlocatedMovedMessages: true
    // (not hasDeferredMessages, which is reserved for unattempted missing-UID messages), while still
    // returning COPYUID-confirmed moves from the same batch without redundant re-SELECT.
    const noCopyUidCmds: string[] = [];
    const noCopyUidConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          noCopyUidCmds.push(line);
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') emit(`* 2 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n${tag} OK [READ-WRITE] SELECT\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'MOVE') {
            if (rest[1] === '10') emit(`${tag} OK MOVE\r\n`);
            else emit(`* OK [COPYUID 77 11 206]\r\n${tag} OK MOVE\r\n`);
          } else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    const noCopyUidRes = await noCopyUidConnector.applyThreadChanges(imapCfg, imapSec, {
      providerThreadId: 'imap:INBOX:77:10',
      messages: [
        { messageId: 'm1', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:10', providerUid: 10, expectedUidvalidity: 77 },
        { messageId: 'm2', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:11', providerUid: 11, expectedUidvalidity: 77 },
      ],
      moveTo: { folderKind: 'archive', providerFolderId: 'Archive' },
    });
    expect(noCopyUidRes.hasUnlocatedMovedMessages).toBe(true);
    expect(noCopyUidRes.hasDeferredMessages).toBeUndefined();
    expect(noCopyUidRes.movedMessages).toEqual([
      { messageId: 'm2', providerUid: 206, destinationUidvalidity: '77' },
    ]);
    expect(noCopyUidCmds.filter((c) => c.includes('SELECT '))).toHaveLength(1);
    expect(noCopyUidCmds.some((c) => c.includes('EXAMINE '))).toBe(false);

    // 1b. Unattempted message with missing providerUid still sets hasDeferredMessages: true (not hasUnlocatedMovedMessages).
    const unattemptedRes = await noCopyUidConnector.applyThreadChanges(imapCfg, imapSec, {
      providerThreadId: 'imap:INBOX:77:10',
      messages: [
        { messageId: 'm0', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:0', providerUid: null, expectedUidvalidity: 77 },
      ],
      moveTo: { folderKind: 'archive', providerFolderId: 'Archive' },
    });
    expect(unattemptedRes.hasDeferredMessages).toBe(true);
    expect(unattemptedRes.hasUnlocatedMovedMessages).toBeUndefined();
    expect(unattemptedRes.movedMessages).toEqual([]);

    // 2. UID MOVE without COPYUID whose Message-ID fallback search returns empty sets hasUnlocatedMovedMessages: true.
    const emptySearchConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT' || upper === 'EXAMINE') emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n${tag} OK ${upper}\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            emit(`* 1 FETCH (UID 10 RFC822.SIZE 100 INTERNALDATE "01-Jan-2027 00:00:00 +0000")\r\n${tag} OK FETCH\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') emit(`* SEARCH\r\n${tag} OK SEARCH\r\n`);
          else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    const emptySearchRes = await emptySearchConnector.applyThreadChanges(imapCfg, imapSec, {
      providerThreadId: 'imap:INBOX:77:10',
      messages: [
        { messageId: 'm1', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:10', providerUid: 10, expectedUidvalidity: 77, rfcMessageId: '<missing@example.com>' },
      ],
      moveTo: { folderKind: 'archive', providerFolderId: 'Archive' },
    });
    expect(emptySearchRes.hasUnlocatedMovedMessages).toBe(true);
    expect(emptySearchRes.hasDeferredMessages).toBeUndefined();
    expect(emptySearchRes.movedMessages).toEqual([]);

    // 3. UIDPLUS fallback (UID COPY + STORE \Deleted + UID EXPUNGE) without COPYUID/Message-ID also marks unlocated.
    const copyNoUidConnector = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = ''] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY 88]\r\n${tag} OK SELECT\r\n`);
          else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    const copyNoUidRes = await copyNoUidConnector.applyThreadChanges(imapCfg, imapSec, {
      providerThreadId: 'imap:INBOX:88:12',
      messages: [
        { messageId: 'm2', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:88:12', providerUid: 12, expectedUidvalidity: 88 },
      ],
      moveTo: { folderKind: 'trash', providerFolderId: 'Trash' },
    });
    expect(copyNoUidRes.hasUnlocatedMovedMessages).toBe(true);
    expect(copyNoUidRes.hasDeferredMessages).toBeUndefined();
    expect(copyNoUidRes.movedMessages).toEqual([]);

    // 4. Pass-2 selectFolderChecked failure (source SELECT NO [NONEXISTENT]) after Pass-1 flags succeeded
    // preserves failedMoveOnly: true and flagsApplied: true.
    let inboxSelects = 0;
    const pass2SelectFail = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') {
            const folder = rest.join(' ');
            if (folder.includes('INBOX')) {
              inboxSelects += 1;
              if (inboxSelects === 2) {
                emit(`${tag} NO [NONEXISTENT] folder gone\r\n`);
                return;
              }
              emit(`* OK [UIDVALIDITY 77]\r\n${tag} OK SELECT\r\n`);
            } else {
              emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK SELECT\r\n`);
            }
          } else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    await expect(
      pass2SelectFail.applyThreadChanges(imapCfg, imapSec, {
        providerThreadId: 'imap:INBOX:77:10',
        messages: [
          { messageId: 'm1', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:10', providerUid: 10, expectedUidvalidity: 77 },
          { messageId: 'm2', providerFolderId: 'Custom', folderKind: 'custom', providerMessageId: 'imap:Custom:88:20', providerUid: 20, expectedUidvalidity: 88 },
        ],
        moveTo: { folderKind: 'archive', providerFolderId: 'Archive' },
        isRead: true,
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: true, failedMoveOnly: true, flagsApplied: true, movedMessages: [] }),
    });

    // 5. Pass-2 selectFolderChecked UIDVALIDITY mismatch on second folder preserves partial movedMessages,
    // failedMoveOnly: true, and flagsApplied: true.
    let customSelects = 0;
    const pass2UvMismatch = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') {
            const folder = rest.join(' ');
            if (folder.includes('Custom')) {
              customSelects += 1;
              emit(`* OK [UIDVALIDITY ${customSelects === 2 ? 999 : 88}]\r\n${tag} OK SELECT\r\n`);
            } else {
              emit(`* OK [UIDVALIDITY 77]\r\n${tag} OK SELECT\r\n`);
            }
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'MOVE') {
            emit(`* OK [COPYUID 77 10 205]\r\n${tag} OK MOVE\r\n`);
          } else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    await expect(
      pass2UvMismatch.applyThreadChanges(imapCfg, imapSec, {
        providerThreadId: 'imap:INBOX:77:10',
        messages: [
          { messageId: 'm1', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:10', providerUid: 10, expectedUidvalidity: 77 },
          { messageId: 'm2', providerFolderId: 'Custom', folderKind: 'custom', providerMessageId: 'imap:Custom:88:20', providerUid: 20, expectedUidvalidity: 88 },
        ],
        moveTo: { folderKind: 'archive', providerFolderId: 'Archive' },
        isRead: true,
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_UIDVALIDITY_MISMATCH',
      details: expect.objectContaining({
        permanent: false,
        failedMoveOnly: true,
        flagsApplied: true,
        movedMessages: [{ messageId: 'm1', providerUid: 205, destinationUidvalidity: '77' }],
      }),
    });

    // 6. Pass-2 UID MOVE fallback re-SELECT failure (after target EXAMINE/SEARCH found copyUid) preserves
    // the confirmed destination UID in movedMessages along with failedMoveOnly & flagsApplied.
    let moveReselectCount = 0;
    const pass2ReselectFail = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') {
            moveReselectCount += 1;
            if (moveReselectCount === 3) {
              emit(`${tag} NO temporary failure\r\n`);
              return;
            }
            emit(`* OK [UIDVALIDITY 77]\r\n${tag} OK SELECT\r\n`);
          } else if (upper === 'EXAMINE') emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK EXAMINE\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            emit(`* 1 FETCH (UID ${rest[1]} RFC822.SIZE 100 INTERNALDATE "01-Jan-2027 00:00:00 +0000")\r\n${tag} OK FETCH\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') emit(`* SEARCH 401\r\n${tag} OK SEARCH\r\n`);
          else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    await expect(
      pass2ReselectFail.applyThreadChanges(imapCfg, imapSec, {
        providerThreadId: 'imap:INBOX:77:10',
        messages: [
          { messageId: 'm1', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:10', providerUid: 10, expectedUidvalidity: 77, rfcMessageId: '<m1@example.com>' },
          { messageId: 'm2', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:11', providerUid: 11, expectedUidvalidity: 77 },
        ],
        moveTo: { folderKind: 'archive', providerFolderId: 'Archive' },
        isRead: true,
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({
        permanent: false,
        failedMoveOnly: true,
        flagsApplied: true,
        movedMessages: [{ messageId: 'm1', providerUid: 401, destinationUidvalidity: '88' }],
      }),
    });

    // 7. Pass-2 UIDPLUS reused-copy target SELECT failure keeps failedMoveOnly: true and flagsApplied: false
    // so retry still pushes read/star flags onto the reused target copy.
    const pass2TargetSelectFail = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') {
            if (rest.join(' ').includes('Trash')) {
              emit(`${tag} NO temporary failure\r\n`);
              return;
            }
            emit(`* OK [UIDVALIDITY 77]\r\n${tag} OK SELECT\r\n`);
          } else if (upper === 'EXAMINE') emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK EXAMINE\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            emit(`* 1 FETCH (UID ${rest[1]} RFC822.SIZE 123 INTERNALDATE "01-Jan-2026 00:00:00 +0000")\r\n${tag} OK FETCH\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') emit(`* SEARCH 401\r\n${tag} OK SEARCH\r\n`);
          else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    await expect(
      pass2TargetSelectFail.applyThreadChanges(imapCfg, imapSec, {
        providerThreadId: 'imap:INBOX:77:15',
        messages: [
          { messageId: 'm-reuse', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:15', providerUid: 15, expectedUidvalidity: 77, rfcMessageId: '<reuse@example.com>' },
        ],
        moveTo: { folderKind: 'trash', providerFolderId: 'Trash' },
        isRead: true,
        isFlagged: true,
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false, failedMoveOnly: true, flagsApplied: false, movedMessages: [] }),
    });

    // 8. Pass-2 UIDPLUS reused-copy source re-SELECT failure after target flags applied preserves flagsApplied: true.
    let reuseSourceSelects = 0;
    const pass2ReuseSourceFail = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') {
            if (rest.join(' ').includes('Trash')) {
              emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK SELECT\r\n`);
              return;
            }
            reuseSourceSelects += 1;
            if (reuseSourceSelects === 3) {
              emit(`${tag} NO temporary failure\r\n`);
              return;
            }
            emit(`* OK [UIDVALIDITY 77]\r\n${tag} OK SELECT\r\n`);
          } else if (upper === 'EXAMINE') emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK EXAMINE\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            emit(`* 1 FETCH (UID ${rest[1]} RFC822.SIZE 123 INTERNALDATE "01-Jan-2026 00:00:00 +0000")\r\n${tag} OK FETCH\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') emit(`* SEARCH 401\r\n${tag} OK SEARCH\r\n`);
          else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    await expect(
      pass2ReuseSourceFail.applyThreadChanges(imapCfg, imapSec, {
        providerThreadId: 'imap:INBOX:77:15',
        messages: [
          { messageId: 'm-reuse', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:15', providerUid: 15, expectedUidvalidity: 77, rfcMessageId: '<reuse@example.com>' },
        ],
        moveTo: { folderKind: 'trash', providerFolderId: 'Trash' },
        isRead: true,
        isFlagged: true,
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false, failedMoveOnly: true, flagsApplied: true, movedMessages: [] }),
    });

    // 9. On UIDPLUS fallback (!MOVE), if the first pass-2 source SELECT fails while a reusable target copy exists,
    // keep failedMoveOnly: true and flagsApplied: false so retry still pushes read/star flags onto the reused copy.
    let uidPlusSourceSelects = 0;
    const retryCmds: string[] = [];
    const uidPlusSourceFail = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          if (uidPlusSourceSelects >= 2) retryCmds.push(line);
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') {
            if (rest.join(' ').includes('Trash')) {
              emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK SELECT\r\n`);
              return;
            }
            uidPlusSourceSelects += 1;
            if (uidPlusSourceSelects === 2) {
              emit(`${tag} NO temporary failure\r\n`);
              return;
            }
            emit(`* OK [UIDVALIDITY 77]\r\n${tag} OK SELECT\r\n`);
          } else if (upper === 'EXAMINE') emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK EXAMINE\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            emit(`* 1 FETCH (UID ${rest[1]} RFC822.SIZE 123 INTERNALDATE "01-Jan-2026 00:00:00 +0000")\r\n${tag} OK FETCH\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') emit(`* SEARCH 401\r\n${tag} OK SEARCH\r\n`);
          else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    const uidPlusReq = {
      providerThreadId: 'imap:INBOX:77:15',
      messages: [
        { messageId: 'm-reuse', providerFolderId: 'INBOX', folderKind: 'inbox' as const, providerMessageId: 'imap:INBOX:77:15', providerUid: 15, expectedUidvalidity: 77, rfcMessageId: '<reuse@example.com>' },
      ],
      moveTo: { folderKind: 'trash' as const, providerFolderId: 'Trash' },
      isRead: true,
      isFlagged: true,
    };
    await expect(
      uidPlusSourceFail.applyThreadChanges(imapCfg, imapSec, uidPlusReq),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false, failedMoveOnly: true, flagsApplied: false, movedMessages: [] }),
    });
    const uidPlusRetryRes = await uidPlusSourceFail.applyThreadChanges(imapCfg, imapSec, uidPlusReq);
    expect(retryCmds.some((c) => c.includes('UID STORE 401 +FLAGS.SILENT (\\Seen)'))).toBe(true);
    expect(retryCmds.some((c) => c.includes('UID STORE 401 +FLAGS.SILENT (\\Flagged)'))).toBe(true);
    expect(uidPlusRetryRes.movedMessages).toEqual([
      { messageId: 'm-reuse', providerUid: 401, destinationUidvalidity: '88' },
    ]);

    // 10. On UIDPLUS fallback with a later message still pending move, source re-SELECT after updating
    // the first message's reused target copy keeps flagsApplied: false so the later message's copy stays flagged on retry.
    let multiReuseInboxSelects = 0;
    const multiReuseFail = new LudyMailImapSmtpConnector({
      timeoutMs: 2_000,
      connectFn: (async () => {
        const { socket } = createMockImapSocket((line, emit) => {
          const [tag = '', cmd = '', ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
          else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
          else if (upper === 'SELECT') {
            if (rest.join(' ').includes('Trash')) {
              emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK SELECT\r\n`);
              return;
            }
            multiReuseInboxSelects += 1;
            if (multiReuseInboxSelects === 3) {
              emit(`${tag} NO temporary failure\r\n`);
              return;
            }
            emit(`* OK [UIDVALIDITY 77]\r\n${tag} OK SELECT\r\n`);
          } else if (upper === 'EXAMINE') emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK EXAMINE\r\n`);
          else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
            emit(`* 1 FETCH (UID ${rest[1]} RFC822.SIZE 123 INTERNALDATE "01-Jan-2026 00:00:00 +0000")\r\n${tag} OK FETCH\r\n`);
          } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') emit(`* SEARCH 401\r\n${tag} OK SEARCH\r\n`);
          else emit(`${tag} OK done\r\n`);
        });
        return socket;
      }) as never,
    });
    await expect(
      multiReuseFail.applyThreadChanges(imapCfg, imapSec, {
        providerThreadId: 'imap:INBOX:77:15',
        messages: [
          { messageId: 'm-reuse-1', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:15', providerUid: 15, expectedUidvalidity: 77, rfcMessageId: '<reuse1@example.com>' },
          { messageId: 'm-reuse-2', providerFolderId: 'INBOX', folderKind: 'inbox', providerMessageId: 'imap:INBOX:77:16', providerUid: 16, expectedUidvalidity: 77, rfcMessageId: '<reuse2@example.com>' },
        ],
        moveTo: { folderKind: 'trash', providerFolderId: 'Trash' },
        isRead: true,
        isFlagged: true,
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false, failedMoveOnly: true, flagsApplied: false, movedMessages: [] }),
    });

    // 11. On UIDPLUS fallback, UID COPY / STORE \Deleted / UID EXPUNGE failures keep flagsApplied: false
    // when a later message in the batch could still have a stale reused target copy, and keep flagsApplied: true
    // on the last message when no later message remains (#14339).
    const makeUidPlusStepFail = (failCmd: 'COPY' | 'DELETED' | 'EXPUNGE' | 'THROW_ON_SECOND_FETCH') =>
      new LudyMailImapSmtpConnector({
        timeoutMs: 2_000,
        connectFn: (async () => {
          let fetchCount = 0;
          const { socket } = createMockImapSocket((line, emit) => {
            const [tag = '', cmd = '', ...rest] = line.split(' ');
            const upper = cmd.toUpperCase();
            if (upper === 'CAPABILITY') emit(`* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK CAPABILITY\r\n`);
            else if (upper === 'LOGIN') emit(`${tag} OK LOGIN\r\n`);
            else if (upper === 'SELECT') emit(`* OK [UIDVALIDITY 77]\r\n${tag} OK SELECT\r\n`);
            else if (upper === 'EXAMINE') emit(`* OK [UIDVALIDITY 88]\r\n${tag} OK EXAMINE\r\n`);
            else if (upper === 'UID' && rest[0]?.toUpperCase() === 'FETCH') {
              fetchCount += 1;
              if (failCmd === 'THROW_ON_SECOND_FETCH' && fetchCount === 2) {
                throw new Error('simulated socket reset');
              }
              emit(`* 1 FETCH (UID ${rest[1]} RFC822.SIZE 123 INTERNALDATE "01-Jan-2026 00:00:00 +0000")\r\n${tag} OK FETCH\r\n`);
            } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'SEARCH') {
              emit(`* SEARCH\r\n${tag} OK SEARCH\r\n`);
            } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'COPY') {
              if (failCmd === 'COPY') {
                emit(`${tag} NO [TRYCREATE] missing target\r\n`);
                return;
              }
              emit(`* OK [COPYUID 88 ${rest[1]} ${Number(rest[1]) + 500}]\r\n${tag} OK COPY\r\n`);
            } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'STORE' && line.includes('\\Deleted')) {
              if (failCmd === 'DELETED') {
                emit(`${tag} NO temporary store error\r\n`);
                return;
              }
              emit(`${tag} OK STORE\r\n`);
            } else if (upper === 'UID' && rest[0]?.toUpperCase() === 'EXPUNGE') {
              if (failCmd === 'EXPUNGE') {
                emit(`${tag} NO temporary expunge error\r\n`);
                return;
              }
              emit(`${tag} OK EXPUNGE\r\n`);
            } else emit(`${tag} OK done\r\n`);
          });
          return socket;
        }) as never,
      });

    const twoMsgUidPlusReq = {
      providerThreadId: 'imap:INBOX:77:21',
      messages: [
        { messageId: 'up-1', providerFolderId: 'INBOX', folderKind: 'inbox' as const, providerMessageId: 'imap:INBOX:77:21', providerUid: 21, expectedUidvalidity: 77, rfcMessageId: '<up1@example.com>' },
        { messageId: 'up-2', providerFolderId: 'INBOX', folderKind: 'inbox' as const, providerMessageId: 'imap:INBOX:77:22', providerUid: 22, expectedUidvalidity: 77, rfcMessageId: '<up2@example.com>' },
      ],
      moveTo: { folderKind: 'trash' as const, providerFolderId: 'Trash' },
      isRead: true,
      isFlagged: true,
    };
    const oneMsgUidPlusReq = {
      providerThreadId: 'imap:INBOX:77:21',
      messages: [twoMsgUidPlusReq.messages[0]!],
      moveTo: twoMsgUidPlusReq.moveTo,
      isRead: true,
      isFlagged: true,
    };

    await expect(makeUidPlusStepFail('COPY').applyThreadChanges(imapCfg, imapSec, twoMsgUidPlusReq)).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: true, failedMoveOnly: true, flagsApplied: false, movedMessages: [] }),
    });
    await expect(makeUidPlusStepFail('COPY').applyThreadChanges(imapCfg, imapSec, oneMsgUidPlusReq)).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: true, failedMoveOnly: true, flagsApplied: true, movedMessages: [] }),
    });
    await expect(makeUidPlusStepFail('DELETED').applyThreadChanges(imapCfg, imapSec, twoMsgUidPlusReq)).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false, failedMoveOnly: true, flagsApplied: false, movedMessages: [] }),
    });
    await expect(makeUidPlusStepFail('DELETED').applyThreadChanges(imapCfg, imapSec, oneMsgUidPlusReq)).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false, failedMoveOnly: true, flagsApplied: true, movedMessages: [] }),
    });
    await expect(makeUidPlusStepFail('EXPUNGE').applyThreadChanges(imapCfg, imapSec, twoMsgUidPlusReq)).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false, failedMoveOnly: true, flagsApplied: false, movedMessages: [] }),
    });
    await expect(makeUidPlusStepFail('EXPUNGE').applyThreadChanges(imapCfg, imapSec, oneMsgUidPlusReq)).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({ permanent: false, failedMoveOnly: true, flagsApplied: true, movedMessages: [] }),
    });
    // Unexpected error caught with movedMessages.length > 0 before the second message's target copy is checked.
    await expect(
      makeUidPlusStepFail('THROW_ON_SECOND_FETCH').applyThreadChanges(imapCfg, imapSec, twoMsgUidPlusReq),
    ).rejects.toMatchObject({
      code: 'MAILBOX_WRITEBACK_FAILED',
      details: expect.objectContaining({
        permanent: false,
        failedMoveOnly: true,
        flagsApplied: false,
        movedMessages: [{ messageId: 'up-1', providerUid: 521, destinationUidvalidity: '88' }],
      }),
    });
  });
});
