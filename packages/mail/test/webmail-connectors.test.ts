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
    expect(await sandbox.revokeToken()).toEqual({ revoked: true });
  });
});
