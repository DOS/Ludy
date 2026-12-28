// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for @ludy/mail shared OAuth PKCE, RFC 5322 parsing, Gmail/Outlook, IMAP/SMTP SSRF, and Sandbox connectors (#13414).
import { describe, expect, it } from 'vitest';
import {
  LudyMailGmailConnector,
  LudyMailImapSmtpConnector,
  LudyMailOutlookConnector,
  LudyMailSandboxConnector,
  assertAllowedOAuthMailboxUrl,
  createPkcePair,
  extractBareEmail,
  extractEmailListWithTruncation,
  mailCredentialBinding,
} from '../src/index.ts';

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

    const outlook = new LudyMailOutlookConnector({ clientId: 'oid', clientSecret: 'osec', tenant: 'common' });
    const oUrl = new URL(outlook.authorizeUrl({ state: 'st2', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'ch2' }));
    expect(oUrl.origin).toBe('https://login.microsoftonline.com');
    expect(oUrl.searchParams.get('scope')).toContain('Mail.ReadWrite');
    expect(oUrl.searchParams.get('scope')).toContain('Mail.Send');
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
    expect(calls).toHaveLength(9);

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
});
