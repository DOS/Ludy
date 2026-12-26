// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM Wave J4 (#13111) SSRF-locked Gmail, Microsoft Graph (Outlook 365), and local Sandbox
// sales rep mailbox adapters. Proves strict hostname allowlisting, zero-redirect HTTPS egress, RFC 2822
// header CRLF stripping, OAuth PKCE URL generation, token exchange, delta sync, and reply sending.
import { describe, expect, it } from 'vitest';
import type { EgressOptions } from '@ludy/kernel-runtime';
import {
  GmailMailboxAdapter,
  OutlookMailboxAdapter,
  SandboxMailboxAdapter,
  assertAllowedMailboxUrl,
  extractBareEmail,
  extractEmailList,
  sanitizeHeaderValue,
  type RepMailboxRequestFn,
} from '../src/rep-mailbox-adapters.ts';

interface RecordedCall {
  url: string;
  method: string;
  headers: Readonly<Record<string, string>> | undefined;
  body: string;
  egress: EgressOptions | undefined;
}

function makeMockRequest(
  routes: Record<string, { status: number; json?: unknown }>,
): { requestFn: RepMailboxRequestFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const sortedRoutes = Object.entries(routes).sort(([a], [b]) => b.length - a.length);
  const requestFn: RepMailboxRequestFn = async (url, req, egress) => {
    calls.push({
      url,
      method: req.method ?? 'GET',
      headers: req.headers,
      body: req.body ? req.body.toString('utf8') : '',
      egress,
    });
    const matched = sortedRoutes.find(([pattern]) => url.startsWith(pattern));
    if (!matched) {
      return {
        url,
        status: 404,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
        truncated: false,
      };
    }
    const [, res] = matched;
    return {
      url,
      status: res.status,
      contentType: 'application/json',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(res.json === undefined ? '' : JSON.stringify(res.json)),
      truncated: false,
    };
  };
  return { requestFn, calls };
}

describe('CRM Wave J4 SSRF-locked mailbox adapters (#13111)', () => {
  it('enforces exact HTTPS allowlist for Gmail and Outlook hosts and blocks SSRF/metadata/lookalike hosts', () => {
    expect(assertAllowedMailboxUrl('gmail', 'https://oauth2.googleapis.com/token').hostname).toBe('oauth2.googleapis.com');
    expect(assertAllowedMailboxUrl('gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/profile').hostname).toBe('gmail.googleapis.com');
    expect(assertAllowedMailboxUrl('outlook', 'https://login.microsoftonline.com/common/oauth2/v2.0/token').hostname).toBe('login.microsoftonline.com');
    expect(assertAllowedMailboxUrl('outlook', 'https://graph.microsoft.com/v1.0/me').hostname).toBe('graph.microsoft.com');

    expect(() => assertAllowedMailboxUrl('gmail', 'http://gmail.googleapis.com/gmail/v1/users/me/profile')).toThrow();
    expect(() => assertAllowedMailboxUrl('gmail', 'https://169.254.169.254/latest/meta-data/')).toThrow();
    expect(() => assertAllowedMailboxUrl('gmail', 'https://127.0.0.1/token')).toThrow();
    expect(() => assertAllowedMailboxUrl('gmail', 'https://gmail.googleapis.com.evil.test/token')).toThrow();
    expect(() => assertAllowedMailboxUrl('gmail', 'https://graph.microsoft.com/v1.0/me')).toThrow();
    expect(() => assertAllowedMailboxUrl('outlook', 'https://gmail.googleapis.com/gmail/v1/users/me/messages')).toThrow();
    expect(() => assertAllowedMailboxUrl('outlook', 'https://graph.microsoft.com:8443/v1.0/me')).toThrow();
    expect(() => assertAllowedMailboxUrl('outlook', 'https://user:pass@graph.microsoft.com/v1.0/me')).toThrow();
  });

  it('strips CR/LF/NUL characters from RFC 2822 headers and extracts normalized emails', () => {
    expect(sanitizeHeaderValue('Hello\r\nBcc: attacker@evil.test\n\u0000World')).toBe('Hello Bcc: attacker@evil.test World');
    expect(extractBareEmail('Nguyen Van A <Client.A@Example.com>')).toBe('client.a@example.com');
    expect(extractEmailList('A <a@one.example>, b@two.example, A <A@ONE.EXAMPLE>')).toEqual([
      'a@one.example',
      'b@two.example',
    ]);
  });

  it('runs Gmail PKCE authorize, token exchange, delta sync, reply send, and revoke through guardedRequest', async () => {
    const htmlBodyB64 = Buffer.from('<p>Chao ban</p><script>alert(1)</script>', 'utf8').toString('base64url');
    const { requestFn, calls } = makeMockRequest({
      'https://oauth2.googleapis.com/token': {
        status: 200,
        json: {
          access_token: 'ya29.test-access',
          refresh_token: '1//test-refresh',
          expires_in: 3600,
          scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
        },
      },
      'https://gmail.googleapis.com/gmail/v1/users/me/profile': {
        status: 200,
        json: { emailAddress: 'rep@sales.example', historyId: '99123' },
      },
      'https://gmail.googleapis.com/gmail/v1/users/me/messages?': {
        status: 200,
        json: { messages: [{ id: 'gm-1', threadId: 'th-1' }] },
      },
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/gm-1': {
        status: 200,
        json: {
          id: 'gm-1',
          threadId: 'th-1',
          internalDate: String(Date.parse('2026-12-26T08:00:00.000Z')),
          payload: {
            mimeType: 'text/html',
            headers: [
              { name: 'From', value: 'Khach Hang <buyer@customer.example>' },
              { name: 'To', value: 'rep@sales.example' },
              { name: 'Subject', value: 'Hoi bao gia' },
            ],
            body: { data: htmlBodyB64 },
          },
        },
      },
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/send': {
        status: 200,
        json: { id: 'gm-sent-1', threadId: 'th-1' },
      },
      'https://oauth2.googleapis.com/revoke': { status: 200, json: {} },
    });

    const adapter = new GmailMailboxAdapter({
      clientId: 'gmail-cid',
      clientSecret: 'gmail-secret',
      requestFn,
    });

    const authUrl = new URL(
      adapter.authorizeUrl({
        state: 'state-1234567890abcdef',
        redirectUri: 'https://app.ludy.vn/crm/mailbox/oauth/gmail/callback',
        codeChallenge: 'pkce-challenge-xyz',
      }),
    );
    expect(authUrl.origin).toBe('https://accounts.google.com');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBe('pkce-challenge-xyz');

    const exchanged = await adapter.exchangeCode({
      code: 'auth-code-1',
      redirectUri: 'https://app.ludy.vn/crm/mailbox/oauth/gmail/callback',
      codeVerifier: 'verifier-1',
    });
    expect(exchanged.mailboxEmail).toBe('rep@sales.example');
    expect(exchanged.secret.refreshToken).toBe('1//test-refresh');

    const synced = await adapter.syncDelta({
      accessToken: exchanged.secret.accessToken,
      mailboxEmail: 'rep@sales.example',
      cursor: null,
    });
    expect(synced.messages).toHaveLength(1);
    expect(synced.messages[0]?.fromEmail).toBe('buyer@customer.example');
    expect(synced.messages[0]?.direction).toBe('inbound');
    expect(synced.messages[0]?.bodyHtml).toContain('<script>');

    const sent = await adapter.sendReply({
      accessToken: exchanged.secret.accessToken,
      fromEmail: 'rep@sales.example',
      toEmail: 'buyer@customer.example',
      subject: 'Re: Hoi bao gia\r\nBcc: evil@attacker.test',
      bodyText: 'Gui anh bao gia chi tiet.',
      threadId: 'th-1',
    });
    expect(sent.providerMessageId).toBe('gm-sent-1');
    const sendCall = calls.find((c) => c.url.endsWith('/messages/send'));
    const rawDecoded = Buffer.from((JSON.parse(sendCall?.body ?? '{}') as { raw: string }).raw, 'base64url').toString('utf8');
    expect(rawDecoded).not.toContain('\r\nBcc:');

    await adapter.revokeToken('1//test-refresh');

    for (const c of calls) {
      expect(c.egress?.httpsOnly).toBe(true);
      expect(c.egress?.maxRedirects).toBe(0);
    }
  });

  it('runs Outlook Microsoft Graph PKCE authorize, token exchange, delta sync, and reply send', async () => {
    const { requestFn, calls } = makeMockRequest({
      'https://login.microsoftonline.com/common/oauth2/v2.0/token': {
        status: 200,
        json: {
          access_token: 'ms-access-token',
          refresh_token: 'ms-refresh-token',
          expires_in: 3600,
          scope: 'openid email Mail.Read Mail.Send',
        },
      },
      'https://graph.microsoft.com/v1.0/me': {
        status: 200,
        json: { mail: 'rep@company.example', displayName: 'Tran Sales' },
      },
      'https://graph.microsoft.com/v1.0/me/messages': {
        status: 200,
        json: {
          value: [
            {
              id: 'ms-msg-1',
              conversationId: 'ms-conv-1',
              subject: 'Hop dong nam 2026',
              sentDateTime: '2026-12-26T09:15:00Z',
              from: { emailAddress: { address: 'lead@client.example' } },
              toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
              body: { contentType: 'text', content: 'Ben em da nhan duoc du thao.' },
            },
          ],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=abc',
        },
      },
      'https://graph.microsoft.com/v1.0/me/sendMail': { status: 202 },
    });

    const adapter = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn,
    });

    const authUrl = new URL(
      adapter.authorizeUrl({
        state: 'state-ms-1234567890',
        redirectUri: 'https://app.ludy.vn/crm/mailbox/oauth/outlook/callback',
        codeChallenge: 'ms-pkce-challenge',
      }),
    );
    expect(authUrl.origin).toBe('https://login.microsoftonline.com');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

    const exchanged = await adapter.exchangeCode({
      code: 'ms-code',
      redirectUri: 'https://app.ludy.vn/crm/mailbox/oauth/outlook/callback',
      codeVerifier: 'ms-verifier',
    });
    expect(exchanged.mailboxEmail).toBe('rep@company.example');

    const synced = await adapter.syncDelta({
      accessToken: exchanged.secret.accessToken,
      mailboxEmail: 'rep@company.example',
      cursor: null,
    });
    expect(synced.messages).toHaveLength(1);
    expect(synced.messages[0]?.threadId).toBe('ms-conv-1');

    const sent = await adapter.sendReply({
      accessToken: exchanged.secret.accessToken,
      fromEmail: 'rep@company.example',
      toEmail: 'lead@client.example',
      subject: 'Re: Hop dong nam 2026',
      bodyText: 'Cam on ben ban da phan hoi.',
      threadId: 'ms-conv-1',
    });
    expect(sent.threadId).toBe('ms-conv-1');

    for (const c of calls) {
      expect(c.egress?.httpsOnly).toBe(true);
      expect(c.egress?.maxRedirects).toBe(0);
    }
  });

  it('operates SandboxMailboxAdapter completely offline for docker compose up', async () => {
    const sandbox = new SandboxMailboxAdapter('gmail');
    const first = await sandbox.syncDelta({
      accessToken: 'sandbox-token',
      mailboxEmail: 'rep@sandbox.ludy.local',
      cursor: null,
      sampleContacts: [{ name: 'Chi Mai', email: 'mai@customer.example' }],
    });
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]?.fromEmail).toBe('mai@customer.example');
    expect(first.nextCursor).toBe('sandbox:v1:1');

    const second = await sandbox.syncDelta({
      accessToken: 'sandbox-token',
      mailboxEmail: 'rep@sandbox.ludy.local',
      cursor: first.nextCursor,
      sampleContacts: [{ name: 'Chi Mai', email: 'mai@customer.example' }],
    });
    expect(second.messages).toHaveLength(0);

    const sent = await sandbox.sendReply({
      accessToken: 'sandbox-token',
      fromEmail: 'rep@sandbox.ludy.local',
      toEmail: 'mai@customer.example',
      subject: 'Re: Trao doi bao gia',
      bodyText: 'Hen chi thu Nam 10h.',
      threadId: 'sandbox-thread-gmail-mai@customer.example',
    });
    expect(sent.providerMessageId).toMatch(/^sandbox-gmail-sent-/);
  });
});
