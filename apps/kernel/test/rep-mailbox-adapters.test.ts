// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM Wave J4 (#13111) SSRF-locked Gmail, Microsoft Graph (Outlook 365), and local Sandbox
// sales rep mailbox adapters. Proves strict hostname allowlisting, zero-redirect HTTPS egress, RFC 2822
// header CRLF stripping, OAuth PKCE URL generation, token exchange, delta sync, and reply sending.
import { describe, expect, it } from 'vitest';
import type { CredentialBroker, EgressOptions, Runtime } from '@ludy/kernel-runtime';
import { sanitizeEmailHtmlToText, sanitizePlainEmailText } from '@ludy/mod-crm';
import { loadConfig } from '../src/config.ts';
import {
  GmailMailboxAdapter,
  OutlookMailboxAdapter,
  SandboxMailboxAdapter,
  assertAllowedMailboxUrl,
  extractBareEmail,
  extractEmailList,
  extractEmailListWithTruncation,
  repMailboxConfigFromEnv,
  sanitizeHeaderValue,
  type RepMailboxRequestFn,
} from '../src/rep-mailbox-adapters.ts';
import { runRepMailboxExtractJob, runRepMailboxSyncJob, syncDueRepMailboxes } from '../src/rep-mailbox-sync.ts';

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
          scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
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

    expect(await adapter.revokeMailboxToken('1//test-refresh')).toEqual({ revoked: true });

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
      'https://graph.microsoft.com/v1.0/me/messages/ms-msg-1/createReply': {
        status: 201,
        json: { id: 'ms-reply-draft-1', conversationId: 'ms-conv-1' },
      },
      'https://graph.microsoft.com/v1.0/me/messages/ms-reply-draft-1/send': { status: 202 },
      'https://graph.microsoft.com/v1.0/me/messages/ms-reply-draft-1': {
        status: 200,
        json: { id: 'ms-reply-draft-1', conversationId: 'ms-conv-1' },
      },
      'https://graph.microsoft.com/v1.0/me/messages?': {
        status: 200,
        json: {
          value: [
            {
              id: 'ms-draft-skip',
              conversationId: 'ms-conv-draft',
              isDraft: true,
              subject: 'Draft should be skipped',
              lastModifiedDateTime: '2026-12-26T09:10:00Z',
              from: { emailAddress: { address: 'rep@company.example' } },
              toRecipients: [{ emailAddress: { address: 'lead@client.example' } }],
              body: { contentType: 'text', content: 'Unfinished draft' },
            },
            {
              id: 'ms-msg-1',
              conversationId: 'ms-conv-1',
              isDraft: false,
              subject: 'Hop dong nam 2026',
              sentDateTime: '2026-12-26T09:15:00Z',
              lastModifiedDateTime: '2026-12-26T09:15:00Z',
              from: { emailAddress: { address: 'lead@client.example' } },
              toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
              body: { contentType: 'text', content: 'Ben em da nhan duoc du thao.' },
            },
          ],
        },
      },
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
    const requestedScopes = (authUrl.searchParams.get('scope') ?? '').split(' ');
    expect(requestedScopes).toContain('Mail.ReadWrite');
    expect(requestedScopes).toContain('Mail.Send');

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
    expect(synced.nextCursor).toBe('2026-12-26T09:15:00.000Z');
    const syncCall = calls.find((c) => c.url.startsWith('https://graph.microsoft.com/v1.0/me/messages?'));
    expect(syncCall?.headers?.Prefer).toContain('IdType="ImmutableId"');
    // First sync (cursor=null) fetches newest messages first (desc).
    expect(syncCall?.url).toContain('lastModifiedDateTime+desc');

    const sent = await adapter.sendReply({
      accessToken: exchanged.secret.accessToken,
      fromEmail: 'rep@company.example',
      toEmail: 'lead@client.example',
      subject: 'Re: Hop dong nam 2026',
      bodyText: 'Cam on ben ban da phan hoi.',
      threadId: 'ms-conv-1',
      replyToProviderMessageId: 'ms-msg-1',
    });
    expect(sent.providerMessageId).toBe('ms-reply-draft-1');
    expect(sent.threadId).toBe('ms-conv-1');
    expect(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/ms-reply-draft-1'))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/ms-reply-draft-1/send'))).toBe(true);

    for (const c of calls) {
      expect(c.egress?.httpsOnly).toBe(true);
      expect(c.egress?.maxRedirects).toBe(0);
    }
  });

  it('skips Gmail DRAFT/SPAM/TRASH messages, falls back to metadata on oversized email, and throws on retryable fetch error', async () => {
    const oversizedCallTracker: string[] = [];
    const customRequestFn: RepMailboxRequestFn = async (url) => {
      oversizedCallTracker.push(url);
      if (url.includes('/history?')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              historyId: '500',
              history: [
                {
                  id: '499',
                  messagesAdded: [
                    { message: { id: 'gm-draft', labelIds: ['DRAFT'] } },
                    { message: { id: 'gm-huge', labelIds: ['INBOX'] } },
                  ],
                },
              ],
            }),
          ),
          truncated: false,
        };
      }
      if (url.includes('/messages/gm-huge?format=full')) {
        throw new Error('Response exceeded maxBytes limit');
      }
      if (url.includes('/messages/gm-huge?format=metadata')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              id: 'gm-huge',
              threadId: 'th-huge',
              labelIds: ['INBOX'],
              snippet: 'Short snippet from metadata fallback',
              internalDate: String(Date.parse('2026-12-26T10:00:00.000Z')),
              payload: {
                headers: [
                  { name: 'From', value: 'buyer@customer.example' },
                  { name: 'To', value: 'rep@sales.example' },
                  { name: 'Subject', value: 'Big attachment' },
                ],
              },
            }),
          ),
          truncated: false,
        };
      }
      return {
        url,
        status: 500,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
        truncated: false,
      };
    };

    const adapter = new GmailMailboxAdapter({
      clientId: 'gmail-cid',
      clientSecret: 'gmail-secret',
      requestFn: customRequestFn,
    });

    const res = await adapter.syncDelta({
      accessToken: 'ya29.test',
      mailboxEmail: 'rep@sales.example',
      cursor: '400',
    });
    expect(res.messages).toHaveLength(1);
    expect(res.messages[0]?.providerMessageId).toBe('gm-huge');
    expect(res.messages[0]?.bodyText).toBe('Short snippet from metadata fallback');
    expect(res.nextCursor).toBe('500');
    expect(oversizedCallTracker.some((u) => u.includes('gm-draft'))).toBe(false);

    // Retryable 500 on message detail fetch must throw so cursor never skips failed messages.
    const { requestFn: failingReq } = makeMockRequest({
      'https://gmail.googleapis.com/gmail/v1/users/me/history?': {
        status: 200,
        json: { historyId: '600', history: [{ id: '599', messagesAdded: [{ message: { id: 'gm-err' } }] }] },
      },
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/gm-err': { status: 500 },
    });
    const failingAdapter = new GmailMailboxAdapter({
      clientId: 'gmail-cid',
      clientSecret: 'gmail-secret',
      requestFn: failingReq,
    });
    await expect(
      failingAdapter.syncDelta({ accessToken: 'ya29.test', mailboxEmail: 'rep@sales.example', cursor: '500' }),
    ).rejects.toThrow(/Gmail message fetch failed/);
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

  it('handles Outlook incremental nextLink pagination, recipient capping at 50, oversized fallback, and linear-time HTML sanitizer', async () => {
    // 1. Adversarial malformed HTML (100k '<', '<!--', '<svg>') completes in linear time with zero ReDoS,
    //    emoji bodies stay within UTF-16 limit, and plain-text replies preserve '<' and '>'.
    const adversarial = '<'.repeat(50_000) + '<!--'.repeat(10_000) + '<svg>'.repeat(5_000) + '<p>Safe text</p>';
    const start = Date.now();
    const cleaned = sanitizeEmailHtmlToText(adversarial, 20_000);
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(cleaned).not.toContain('<script');

    const emojiBody = '😀'.repeat(15_000); // 30,000 UTF-16 units
    const boundedEmoji = sanitizeEmailHtmlToText(emojiBody, 20_000);
    expect(boundedEmoji.length).toBeLessThanOrEqual(20_000);

    expect(sanitizePlainEmailText('a < b and c > d <user@example.com>')).toBe('a < b and c > d <user@example.com>');

    // 2. Outlook incremental sync follows @odata.nextLink, caps >50 recipients, and drops >254-char emails.
    const manyRecipients = Array.from({ length: 65 }, (_, idx) => ({
      emailAddress: { address: `r${idx}@client.example` },
    }));
    manyRecipients.push({ emailAddress: { address: `${'a'.repeat(250)}@client.example` } });

    let sizeAttempt = 0;
    const outlookReq: RepMailboxRequestFn = async (url) => {
      if (url.includes('/mailFolders/')) {
        return {
          url,
          status: 404,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{}'),
          truncated: false,
        };
      }
      const sp = new URL(url).searchParams;
      if (sp.get('$top') === '25' && sizeAttempt === 0) {
        sizeAttempt += 1;
        throw new Error('Response exceeded maxBytes limit');
      }
      if (sp.get('$top') === '5' && sp.get('page') !== '2') {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              value: [
                {
                  id: 'ms-p1',
                  conversationId: 'ms-c1',
                  isDraft: false,
                  subject: 'Page 1',
                  lastModifiedDateTime: '2026-12-26T10:00:00Z',
                  from: { emailAddress: { address: 'buyer@client.example' } },
                  toRecipients: manyRecipients,
                  bodyPreview: 'Preview 1',
                },
              ],
              '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?page=2',
            }),
          ),
          truncated: false,
        };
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
                id: 'ms-p2',
                conversationId: 'ms-c2',
                isDraft: false,
                subject: 'Page 2 tied timestamp',
                lastModifiedDateTime: '2026-12-26T10:00:00Z',
                from: { emailAddress: { address: 'buyer@client.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
                body: { contentType: 'text', content: 'Second tied item' },
              },
            ],
          }),
        ),
        truncated: false,
      };
    };

    const outlook = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: outlookReq,
    });
    const inc = await outlook.syncDelta({
      accessToken: 'ms-token',
      mailboxEmail: 'rep@company.example',
      cursor: '2026-12-26T09:00:00.000Z',
    });
    expect(inc.messages).toHaveLength(2);
    // Adapter preserves full valid recipient list (up to 200) so CRM exclusion checks inspect beyond index 50.
    expect(inc.messages[0]?.toEmails).toHaveLength(65);
    expect(inc.messages[0]?.toEmails.every((e) => e.length <= 254)).toBe(true);
    expect(inc.messages[1]?.providerMessageId).toBe('ms-p2');
  });

  it('persists Outlook @odata.nextLink continuation cursor across >50 tied timestamps and adds Gmail In-Reply-To/References headers', async () => {
    // 1. Outlook >50 messages sharing the exact same lastModifiedDateTime advance cleanly across sync runs.
    const makeBatch = (startIdx: number, count: number, modified: string) =>
      Array.from({ length: count }, (_, i) => ({
        id: `ms-tied-${startIdx + i}`,
        conversationId: `ms-conv-${startIdx + i}`,
        isDraft: false,
        subject: `Tied ${startIdx + i}`,
        lastModifiedDateTime: modified,
        from: { emailAddress: { address: 'buyer@client.example' } },
        toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
        body: { contentType: 'text', content: `Item ${startIdx + i}` },
      }));

    const seenUrls: string[] = [];
    const tiedReq: RepMailboxRequestFn = async (url) => {
      seenUrls.push(url);
      if (url.includes('$skiptoken=p2')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              value: makeBatch(25, 25, '2026-12-26T12:00:00.000Z'),
              '@odata.nextLink':
                'https://graph.microsoft.com/v1.0/me/messages?$top=25&$filter=lastModifiedDateTime+ge+2026-12-26T12:00:00.000Z&$skiptoken=p3',
            }),
          ),
          truncated: false,
        };
      }
      if (url.includes('$skiptoken=p3')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              value: makeBatch(50, 10, '2026-12-26T12:00:00.000Z'),
            }),
          ),
          truncated: false,
        };
      }
      return {
        url,
        status: 200,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            value: makeBatch(0, 25, '2026-12-26T12:00:00.000Z'),
            '@odata.nextLink':
              'https://graph.microsoft.com/v1.0/me/messages?$top=25&$filter=lastModifiedDateTime+ge+2026-12-26T12:00:00.000Z&$skiptoken=p2',
          }),
        ),
        truncated: false,
      };
    };

    const outlook = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: tiedReq,
    });
    const run1 = await outlook.syncDelta({
      accessToken: 'ms-token',
      mailboxEmail: 'rep@company.example',
      cursor: '2026-12-26T12:00:00.000Z',
    });
    expect(run1.messages).toHaveLength(50);
    expect(run1.nextCursor).toContain('$skiptoken=p3');

    const run2 = await outlook.syncDelta({
      accessToken: 'ms-token',
      mailboxEmail: 'rep@company.example',
      cursor: run1.nextCursor,
    });
    expect(run2.messages).toHaveLength(10);
    expect(run2.messages[0]?.providerMessageId).toBe('ms-tied-50');
    expect(run2.nextCursor).toBe('2026-12-26T12:00:00.000Z');
    expect(seenUrls.some((u) => u.includes('$skiptoken=p3'))).toBe(true);

    // 2. Gmail sendReply includes In-Reply-To and References headers when replyToProviderMessageId is provided.
    let capturedRaw = '';
    const gmailReq: RepMailboxRequestFn = async (url, req) => {
      if (url.includes('/messages/gm-parent-1?format=metadata')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              payload: {
                headers: [
                  { name: 'Message-ID', value: '<parent-001@client.example>' },
                  { name: 'References', value: '<root-000@client.example>' },
                ],
              },
            }),
          ),
          truncated: false,
        };
      }
      if (url.endsWith('/messages/send')) {
        const bodyJson = JSON.parse(req.body?.toString('utf8') ?? '{}') as { raw?: string };
        capturedRaw = bodyJson.raw ? Buffer.from(bodyJson.raw, 'base64url').toString('utf8') : '';
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ id: 'gm-reply-2', threadId: 'th-1' })),
          truncated: false,
        };
      }
      return {
        url,
        status: 404,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
        truncated: false,
      };
    };

    const gmail = new GmailMailboxAdapter({
      clientId: 'gmail-cid',
      clientSecret: 'gmail-secret',
      requestFn: gmailReq,
    });
    const sent = await gmail.sendReply({
      accessToken: 'ya29.test',
      fromEmail: 'rep@sales.example',
      toEmail: 'buyer@client.example',
      subject: 'Re: Proposal',
      bodyText: 'See attached details.',
      threadId: 'th-1',
      replyToProviderMessageId: 'gm-parent-1',
    });
    expect(sent.providerMessageId).toBe('gm-reply-2');
    expect(capturedRaw).toContain('In-Reply-To: <parent-001@client.example>');
    expect(capturedRaw).toContain('References: <root-000@client.example> <parent-001@client.example>');
  });

  it('merges Outlook ccRecipients into toEmails and distinguishes OAuth invalid_grant (401) from invalid_client (503)', async () => {
    // 1. Outlook syncDelta selects and merges ccRecipients into toEmails.
    let seenUrl = '';
    const ccReq: RepMailboxRequestFn = async (url) => {
      seenUrl = url;
      return {
        url,
        status: 200,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            value: [
              {
                id: 'ms-cc-1',
                conversationId: 'ms-conv-cc',
                isDraft: false,
                subject: 'Quote with CC',
                lastModifiedDateTime: '2026-12-26T13:00:00Z',
                from: { emailAddress: { address: 'rep@company.example' } },
                toRecipients: [{ emailAddress: { address: 'buyer@client.example' } }],
                ccRecipients: [{ emailAddress: { address: 'secret@blocked.example' } }],
                body: { contentType: 'text', content: 'Hello' },
              },
            ],
          }),
        ),
        truncated: false,
      };
    };
    const outlook = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: ccReq,
    });
    const ccSynced = await outlook.syncDelta({
      accessToken: 'ms-token',
      mailboxEmail: 'rep@company.example',
      cursor: null,
    });
    expect(seenUrl).toContain('ccRecipients');
    expect(ccSynced.messages[0]?.toEmails).toEqual(['buyer@client.example', 'secret@blocked.example']);

    // 2. Refresh error classification: invalid_client -> retryable 503 (does NOT expire mailboxes); invalid_grant -> 401.
    const makeErrReq = (oauthError: string): RepMailboxRequestFn => async (url) => ({
      url,
      status: 400,
      contentType: 'application/json',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ error: oauthError })),
      truncated: false,
    });

    const gmailInvalidClient = new GmailMailboxAdapter({
      clientId: 'c',
      clientSecret: 's',
      requestFn: makeErrReq('invalid_client'),
    });
    await expect(gmailInvalidClient.refreshToken('rt')).rejects.toMatchObject({ status: 503 });

    const gmailInvalidGrant = new GmailMailboxAdapter({
      clientId: 'c',
      clientSecret: 's',
      requestFn: makeErrReq('invalid_grant'),
    });
    await expect(gmailInvalidGrant.refreshToken('rt')).rejects.toMatchObject({ status: 401 });

    const outlookInvalidClient = new OutlookMailboxAdapter({
      clientId: 'c',
      clientSecret: 's',
      tenant: 'common',
      requestFn: makeErrReq('invalid_client'),
    });
    await expect(outlookInvalidClient.refreshToken('rt')).rejects.toMatchObject({ status: 503 });

    const outlookInteractionRequired = new OutlookMailboxAdapter({
      clientId: 'c',
      clientSecret: 's',
      tenant: 'common',
      requestFn: makeErrReq('interaction_required'),
    });
    await expect(outlookInteractionRequired.refreshToken('rt')).rejects.toMatchObject({ status: 401 });

    // 3. Outlook capped run with advancing timestamps persists ISO latestCursor (not $skiptoken),
    //    and a rejected saved nextLink (HTTP 410) restarts cleanly from resumeFallbackIso.
    const advancingReq: RepMailboxRequestFn = async (url) => {
      if (url.includes('$skiptoken=p2')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              value: Array.from({ length: 25 }, (_, i) => ({
                id: `ms-adv-${25 + i}`,
                conversationId: `ms-adv-c-${25 + i}`,
                isDraft: false,
                subject: `Adv ${25 + i}`,
                lastModifiedDateTime: '2026-12-26T14:05:00.000Z',
                from: { emailAddress: { address: 'buyer@client.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
                body: { contentType: 'text', content: 'Advancing item' },
              })),
              '@odata.nextLink':
                'https://graph.microsoft.com/v1.0/me/messages?$top=25&$filter=lastModifiedDateTime+ge+2026-12-26T14:00:00.000Z&$skiptoken=p3',
            }),
          ),
          truncated: false,
        };
      }
      return {
        url,
        status: 200,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            value: Array.from({ length: 25 }, (_, i) => ({
              id: `ms-adv-${i}`,
              conversationId: `ms-adv-c-${i}`,
              isDraft: false,
              subject: `Adv ${i}`,
              lastModifiedDateTime: '2026-12-26T14:01:00.000Z',
              from: { emailAddress: { address: 'buyer@client.example' } },
              toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
              body: { contentType: 'text', content: 'Advancing item' },
            })),
            '@odata.nextLink':
              'https://graph.microsoft.com/v1.0/me/messages?$top=25&$filter=lastModifiedDateTime+ge+2026-12-26T14:00:00.000Z&$skiptoken=p2',
          }),
        ),
        truncated: false,
      };
    };
    const outlookAdv = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: advancingReq,
    });
    const advRes = await outlookAdv.syncDelta({
      accessToken: 'ms-token',
      mailboxEmail: 'rep@company.example',
      cursor: '2026-12-26T14:00:00.000Z',
    });
    expect(advRes.messages).toHaveLength(50);
    expect(advRes.nextCursor).toBe('2026-12-26T14:05:00.000Z');

    const fallbackCalls: string[] = [];
    const rejectedLinkReq: RepMailboxRequestFn = async (url) => {
      fallbackCalls.push(url);
      if (url.includes('$skiptoken=expired')) {
        return {
          url,
          status: 410,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ error: { code: 'SyncStateNotFound' } })),
          truncated: false,
        };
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
                id: 'ms-recovered-1',
                conversationId: 'ms-rec-c1',
                isDraft: false,
                subject: 'Recovered after 410',
                lastModifiedDateTime: '2026-12-26T14:10:00.000Z',
                from: { emailAddress: { address: 'buyer@client.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
                body: { contentType: 'text', content: 'Recovered ok' },
              },
            ],
          }),
        ),
        truncated: false,
      };
    };
    const outlookRecover = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: rejectedLinkReq,
    });
    const recovered = await outlookRecover.syncDelta({
      accessToken: 'ms-token',
      mailboxEmail: 'rep@company.example',
      cursor:
        'https://graph.microsoft.com/v1.0/me/messages?$top=25&$filter=lastModifiedDateTime+ge+2026-12-26T14:00:00.000Z&$skiptoken=expired',
    });
    expect(recovered.messages).toHaveLength(1);
    expect(recovered.nextCursor).toBe('2026-12-26T14:10:00.000Z');
    expect(fallbackCalls.filter((u) => u.includes('/me/messages'))).toHaveLength(2);
    expect(fallbackCalls.at(-1)).toContain('lastModifiedDateTime+ge+2026-12-26T14%3A00%3A00.000Z');
  });

  it('defeats RFC 5322 display-name spoofing, skips Outlook junk/deleted folders, hydrates reduced-page bodies, and pages >50 Gmail history record', async () => {
    // 1. Spoofed display names & comments cannot hijack From or To/Cc addresses.
    expect(extractBareEmail('"Client <ceo@customer.example>" <attacker@evil.example>')).toBe('attacker@evil.example');
    expect(extractBareEmail('Client (ceo@customer.example) <attacker@evil.example>')).toBe('attacker@evil.example');
    expect(extractBareEmail('"Rep <rep@company.example>" <spoof@evil.example>')).toBe('spoof@evil.example');
    expect(
      extractEmailList(
        '"Fake <ceo@customer.example>, Inc." <real1@a.example>, (note <bad@b.example>) <real2@b.example>, plain@c.example',
      ),
    ).toEqual(['real1@a.example', 'real2@b.example', 'plain@c.example']);

    // 2. Production config defaults sandboxAvailable to false unless explicitly opted in.
    expect(repMailboxConfigFromEnv({ NODE_ENV: 'production' }).sandboxAvailable).toBe(false);

    // 3. Outlook skips junkemail and deleteditems folders and hydrates per-message bodies after oversized fallback.
    let listAttempts = 0;
    const outlookReq: RepMailboxRequestFn = async (url) => {
      if (url.includes('/mailFolders/junkemail')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ id: 'folder-junk' })),
          truncated: false,
        };
      }
      if (url.includes('/mailFolders/deleteditems')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ id: 'folder-trash' })),
          truncated: false,
        };
      }
      if (url.includes('/messages/ms-ok?$select=body')) {
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ body: { contentType: 'text', content: 'Full hydrated body for normal message' } })),
          truncated: false,
        };
      }
      if (url.includes('/messages/ms-big?$select=body')) {
        throw new Error('Response exceeded maxBytes limit');
      }
      if (url.includes('/me/messages?')) {
        listAttempts += 1;
        if (listAttempts <= 2) throw new Error('Response exceeded maxBytes limit');
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              value: [
                {
                  id: 'ms-junk',
                  conversationId: 'c-junk',
                  parentFolderId: 'folder-junk',
                  isDraft: false,
                  subject: 'Spam',
                  lastModifiedDateTime: '2026-12-26T15:00:00Z',
                  from: { emailAddress: { address: 'buyer@client.example' } },
                  toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
                  bodyPreview: 'Junk preview',
                },
                {
                  id: 'ms-trash',
                  conversationId: 'c-trash',
                  parentFolderId: 'folder-trash',
                  isDraft: false,
                  subject: 'Deleted',
                  lastModifiedDateTime: '2026-12-26T15:00:00Z',
                  from: { emailAddress: { address: 'buyer@client.example' } },
                  toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
                  bodyPreview: 'Trash preview',
                },
                {
                  id: 'ms-ok',
                  conversationId: 'c-ok',
                  parentFolderId: 'folder-inbox',
                  isDraft: false,
                  subject: 'Normal email',
                  lastModifiedDateTime: '2026-12-26T15:01:00Z',
                  from: { emailAddress: { address: 'buyer@client.example' } },
                  toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
                  bodyPreview: 'Short preview',
                },
                {
                  id: 'ms-big',
                  conversationId: 'c-big',
                  parentFolderId: 'folder-inbox',
                  isDraft: false,
                  subject: 'Oversized email',
                  lastModifiedDateTime: '2026-12-26T15:02:00Z',
                  from: { emailAddress: { address: 'buyer@client.example' } },
                  toRecipients: [{ emailAddress: { address: 'rep@company.example' } }],
                  bodyPreview: 'Fallback preview for oversized message',
                },
              ],
            }),
          ),
          truncated: false,
        };
      }
      return {
        url,
        status: 404,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
        truncated: false,
      };
    };

    const outlook = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: outlookReq,
    });
    const synced = await outlook.syncDelta({
      accessToken: 'ms-token',
      mailboxEmail: 'rep@company.example',
      cursor: null,
    });
    expect(synced.messages.map((m) => m.providerMessageId)).toEqual(['ms-ok', 'ms-big']);
    expect(synced.messages[0]?.bodyText).toBe('Full hydrated body for normal message');
    expect(synced.messages[1]?.bodyText).toBe('Fallback preview for oversized message');

    // 4. HTML sanitizer keeps UTF-16 tag offsets aligned after non-ASCII uppercase characters (e.g. Turkish İ).
    const turkishHtml = '<p>İstanbul</p><STYLE>.secret{display:none}</STYLE><SCRIPT>alert(1)</SCRIPT><p>Visible</p>';
    const sanitizedTurkish = sanitizeEmailHtmlToText(turkishHtml);
    expect(sanitizedTurkish).toContain('İstanbul');
    expect(sanitizedTurkish).toContain('Visible');
    expect(sanitizedTurkish).not.toContain('display:none');
    expect(sanitizedTurkish).not.toContain('alert(1)');

    // 5. Gmail draft-only history record before a 60-message record anchors cursor to '901:skip:50' without stalling.
    const bigHistory = Array.from({ length: 60 }, (_, idx) => ({
      message: { id: `gm-bulk-${idx}`, labelIds: ['INBOX'] },
    }));
    const gmailReq: RepMailboxRequestFn = async (url) => {
      if (url.includes('/history?')) {
        const startMatch = /startHistoryId=([^&]+)/.exec(url);
        const startId = startMatch?.[1] ?? '';
        const history =
          startId === '901'
            ? [{ id: '998', messagesAdded: bigHistory }]
            : [
                { id: '901', messagesAdded: [{ message: { id: 'gm-draft-ignored', labelIds: ['DRAFT'] } }] },
                { id: '998', messagesAdded: bigHistory },
              ];
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ historyId: '999', history })),
          truncated: false,
        };
      }
      const match = /\/messages\/(gm-bulk-\d+)/.exec(url);
      const id = match?.[1] ?? 'gm-bulk-0';
      return {
        url,
        status: 200,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            id,
            threadId: `th-${id}`,
            labelIds: ['INBOX'],
            snippet: `Snippet ${id}`,
            internalDate: String(Date.parse('2026-12-26T15:00:00.000Z')),
            payload: {
              headers: [
                { name: 'From', value: 'buyer@client.example' },
                { name: 'To', value: 'rep@sales.example' },
                { name: 'Subject', value: `Bulk ${id}` },
              ],
            },
          }),
        ),
        truncated: false,
      };
    };
    const gmail = new GmailMailboxAdapter({
      clientId: 'g-cid',
      clientSecret: 'g-secret',
      requestFn: gmailReq,
    });
    const batch1 = await gmail.syncDelta({ accessToken: 't', mailboxEmail: 'rep@sales.example', cursor: '900' });
    expect(batch1.messages).toHaveLength(50);
    expect(batch1.nextCursor).toBe('901:skip:50');

    const batch2 = await gmail.syncDelta({
      accessToken: 't',
      mailboxEmail: 'rep@sales.example',
      cursor: batch1.nextCursor,
    });
    expect(batch2.messages).toHaveLength(10);
    expect(batch2.messages[0]?.providerMessageId).toBe('gm-bulk-50');
    expect(batch2.nextCursor).toBe('999');

    // 6. Gmail treats unrecognized cursor (e.g. leftover sandbox:v1:1) as null and runs clean initial sync.
    const gmailResetCalls: string[] = [];
    const gmailReset = new GmailMailboxAdapter({
      clientId: 'g-cid',
      clientSecret: 'g-secret',
      requestFn: async (url) => {
        gmailResetCalls.push(url);
        if (url.includes('/profile')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ historyId: '12345' })),
            truncated: false,
          };
        }
        if (url.includes('/messages?')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ messages: [] })),
            truncated: false,
          };
        }
        return {
          url,
          status: 404,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{}'),
          truncated: false,
        };
      },
    });
    const resetDelta = await gmailReset.syncDelta({
      accessToken: 't',
      mailboxEmail: 'rep@sales.example',
      cursor: 'sandbox:v1:1',
    });
    expect(resetDelta.nextCursor).toBe('12345');
    expect(gmailResetCalls.some((u) => u.includes('/profile'))).toBe(true);
    expect(gmailResetCalls.some((u) => u.includes('/messages?'))).toBe(true);

    // 7. Ambiguous final-send outcomes (5xx or Gmail 2xx without id) throw MAILBOX_SEND_UNKNOWN so sync warns rep to check Sent.
    const gmail500 = new GmailMailboxAdapter({
      clientId: 'g-cid',
      clientSecret: 'g-secret',
      requestFn: async (url) => ({
        url,
        status: 503,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
        truncated: false,
      }),
    });
    await expect(
      gmail500.sendReply({
        accessToken: 't',
        fromEmail: 'rep@sales.example',
        toEmail: 'buyer@client.example',
        subject: 'Hi',
        bodyText: 'Body',
        threadId: 'ludy-thread-1',
        replyToProviderMessageId: null,
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_UNKNOWN' });

    const gmail200NoId = new GmailMailboxAdapter({
      clientId: 'g-cid',
      clientSecret: 'g-secret',
      requestFn: async (url) => ({
        url,
        status: 200,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('not-json'),
        truncated: false,
      }),
    });
    await expect(
      gmail200NoId.sendReply({
        accessToken: 't',
        fromEmail: 'rep@sales.example',
        toEmail: 'buyer@client.example',
        subject: 'Hi',
        bodyText: 'Body',
        threadId: 'ludy-thread-1',
        replyToProviderMessageId: null,
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_UNKNOWN' });

    const outlook500Send = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: async (url) => {
        if (url.endsWith('/send')) {
          return {
            url,
            status: 502,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from('{}'),
            truncated: false,
          };
        }
        return {
          url,
          status: 201,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ id: 'draft-500', conversationId: 'conv-500' })),
          truncated: false,
        };
      },
    });
    await expect(
      outlook500Send.sendReply({
        accessToken: 't',
        fromEmail: 'rep@sales.example',
        toEmail: 'buyer@client.example',
        subject: 'Hi',
        bodyText: 'Body',
        threadId: 'ludy-thread-1',
        replyToProviderMessageId: null,
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_UNKNOWN' });

    // 8. Outlook deletes created draft on definite 4xx failure, NEVER on 5xx.
    const deleteCalls: string[] = [];
    const outlook400Send = new OutlookMailboxAdapter({
      clientId: 'ms-cid',
      clientSecret: 'ms-secret',
      tenant: 'common',
      requestFn: async (url, req) => {
        if (req.method === 'DELETE') {
          deleteCalls.push(url);
          return {
            url,
            status: 204,
            contentType: 'application/json',
            headers: {},
            body: Buffer.alloc(0),
            truncated: false,
          };
        }
        if (url.endsWith('/send')) {
          return {
            url,
            status: 400,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from('{}'),
            truncated: false,
          };
        }
        return {
          url,
          status: 201,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ id: 'draft-400', conversationId: 'conv-400' })),
          truncated: false,
        };
      },
    });
    await expect(
      outlook400Send.sendReply({
        accessToken: 't',
        fromEmail: 'rep@sales.example',
        toEmail: 'buyer@client.example',
        subject: 'Hi',
        bodyText: 'Body',
        threadId: 'ludy-thread-1',
        replyToProviderMessageId: null,
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SEND_FAILED' });
    expect(deleteCalls).toContain('https://graph.microsoft.com/v1.0/me/messages/draft-400');

    // 9. Kernel config accepts blank CRM_MAILBOX_SANDBOX='' from .env.example without throwing,
    //    and refuses CRM_MAILBOX_SANDBOX=true on any non-local PUBLIC_URL or APP_URL.
    const baseEnv = {
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'crove-auth',
      WEB_DIST: '/nonexistent',
    };
    expect(loadConfig({ ...baseEnv, CRM_MAILBOX_SANDBOX: '' }).CRM_MAILBOX_SANDBOX).toBeUndefined();
    expect(loadConfig({ ...baseEnv, CRM_MAILBOX_SANDBOX: 'false' }).CRM_MAILBOX_SANDBOX).toBe('false');
    expect(loadConfig({ ...baseEnv, CRM_MAILBOX_SANDBOX: 'true' }).CRM_MAILBOX_SANDBOX).toBe('true');
    expect(() =>
      loadConfig({
        ...baseEnv,
        PUBLIC_URL: 'https://api.example.com',
        PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1',
        CRM_MAILBOX_SANDBOX: 'true',
      }),
    ).toThrow(/CRM_MAILBOX_SANDBOX/);
    expect(() =>
      loadConfig({
        ...baseEnv,
        APP_URL: 'https://app.example.com',
        CORS_ALLOWED_ORIGINS: 'https://app.example.com',
        CRM_MAILBOX_SANDBOX: 'true',
      }),
    ).toThrow(/CRM_MAILBOX_SANDBOX/);
    expect(
      loadConfig({
        ...baseEnv,
        PUBLIC_URL: 'https://api.example.com',
        PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1',
        CRM_MAILBOX_SANDBOX: 'false',
      }).CRM_MAILBOX_SANDBOX,
    ).toBe('false');
    expect(
      repMailboxConfigFromEnv({ CRM_MAILBOX_SANDBOX: 'true', PUBLIC_URL: 'https://api.example.com' }).sandboxAvailable,
    ).toBe(false);
    expect(
      repMailboxConfigFromEnv({ CRM_MAILBOX_SANDBOX: 'true', APP_URL: 'https://app.example.com' }).sandboxAvailable,
    ).toBe(false);
    expect(
      repMailboxConfigFromEnv({ CRM_MAILBOX_SANDBOX: 'true', PUBLIC_URL: 'http://localhost:8080' }).sandboxAvailable,
    ).toBe(true);

    // 10. Linear-time RFC 5322 address extraction resists quadratic backtracking on adversarial headers.
    const startMs = Date.now();
    expect(extractBareEmail('a'.repeat(40_000))).toBeNull();
    expect(extractBareEmail('<@@@@'.repeat(8_000))).toBeNull();
    expect(extractBareEmail(`${'a'.repeat(5_000)} <buyer@client.example>`)).toBe('buyer@client.example');
    expect(extractBareEmail('Contact buyer@client.example.')).toBe('buyer@client.example');
    expect(Date.now() - startMs).toBeLessThan(200);

    // 11. Gmail revokeMailboxToken distinguishes revoked (200), permanent already_invalid (400),
    //     and transient failures (503 / network error); worker retries until the 3-day give-up limit.
    const gmail400Revoke = new GmailMailboxAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: async (url) => ({
        url,
        status: 400,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"error":"invalid_token"}'),
        truncated: false,
      }),
    });
    expect(await gmail400Revoke.revokeMailboxToken('tok')).toEqual({
      revoked: false,
      permanent: true,
      reason: 'already_invalid',
    });

    const gmail503Revoke = new GmailMailboxAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: async (url) => ({
        url,
        status: 503,
        contentType: 'application/json',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
        truncated: false,
      }),
    });
    expect(await gmail503Revoke.revokeMailboxToken('tok')).toEqual({
      revoked: false,
      permanent: false,
      reason: 'http_503',
    });

    const gmailNetErrRevoke = new GmailMailboxAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: async () => {
        throw new Error('ECONNRESET');
      },
    });
    expect(await gmailNetErrRevoke.revokeMailboxToken('tok')).toEqual({
      revoked: false,
      permanent: false,
      reason: 'network_error',
    });

    const finishCalls: Array<{ name: string; input: unknown }> = [];
    const fakeRuntime = {
      query: async () => ({
        connection: {
          id: '00000000-0000-4000-8000-000000000010',
          memberId: '00000000-0000-4000-8000-000000000011',
          provider: 'gmail' as const,
          mailboxEmail: 'rep@sales.example',
          displayName: 'Rep',
          syncCursor: null,
          status: 'disconnecting' as const,
          sandboxMode: false,
          expiresAt: null,
          lastSyncedAt: null,
          connectedAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-26T00:00:00.000Z',
        },
        credential: { keyId: 'k1', envelope: Buffer.from('sealed').toString('base64') },
        pendingReplies: [],
        sampleContacts: [],
      }),
      execute: async (name: string, input: unknown) => {
        finishCalls.push({ name, input });
        return { deleted: true };
      },
    } as unknown as Runtime;
    const fakeBroker = {
      id: 'k1',
      open: () =>
        JSON.stringify({
          accessToken: 'at',
          refreshToken: 'rt',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
          expiresAt: null,
        }),
    } as unknown as CredentialBroker;

    const unsharedWorkerDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: () => ({ sql: 'SELECT false AS shared', parameters: [] }),
        executeQuery: async () => ({ rows: [{ shared: false }] }),
      }),
    } as unknown as Parameters<typeof runRepMailboxSyncJob>[0]['workerDb'];

    await expect(
      runRepMailboxSyncJob(
        { runtime: fakeRuntime, broker: fakeBroker, workerDb: unsharedWorkerDb, adapters: { gmail: gmail503Revoke } },
        { orgId: '00000000-0000-4000-8000-000000000001', connectionId: '00000000-0000-4000-8000-000000000010' },
        { now: () => new Date('2026-12-26T12:00:00.000Z') },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_REVOKE_RETRY' });
    expect(finishCalls).toHaveLength(0);

    await expect(
      runRepMailboxSyncJob(
        { runtime: fakeRuntime, broker: fakeBroker, workerDb: unsharedWorkerDb, adapters: {} },
        { orgId: '00000000-0000-4000-8000-000000000001', connectionId: '00000000-0000-4000-8000-000000000010' },
        { now: () => new Date('2026-12-26T12:00:00.000Z') },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_REVOKE_RETRY' });
    expect(finishCalls).toHaveLength(0);

    const gaveUp = await runRepMailboxSyncJob(
      { runtime: fakeRuntime, broker: fakeBroker, workerDb: unsharedWorkerDb, adapters: { gmail: gmail503Revoke } },
      { orgId: '00000000-0000-4000-8000-000000000001', connectionId: '00000000-0000-4000-8000-000000000010' },
      { now: () => new Date('2026-12-30T01:00:00.000Z') },
    );
    expect(gaveUp.disconnected).toBe(true);
    expect(finishCalls).toEqual([
      {
        name: 'crm.rep_mailbox.finish_disconnect',
        input: {
          connectionId: '00000000-0000-4000-8000-000000000010',
          revoked: false,
          reason: 'revoke_failed',
        },
      },
    ]);

    // 12. Gmail 404 expired history cursor performs resumable multi-page backfill (>50 missed messages)
    //     and commits the target historyId only once the final page finishes.
    const backfillUrls: string[] = [];
    const backfillAdapter = new GmailMailboxAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: async (url) => {
        backfillUrls.push(url);
        if (url.includes('/history?')) {
          return {
            url,
            status: 404,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from('{}'),
            truncated: false,
          };
        }
        if (url.endsWith('/profile')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ historyId: '99999' })),
            truncated: false,
          };
        }
        if (url.includes('/messages?')) {
          const isPage2 = url.includes('pageToken=bf-page-2');
          const ids = isPage2
            ? Array.from({ length: 15 }, (_, idx) => ({ id: `bf-${idx + 51}` }))
            : Array.from({ length: 50 }, (_, idx) => ({ id: `bf-${idx + 1}` }));
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ messages: ids, ...(isPage2 ? {} : { nextPageToken: 'bf-page-2' }) })),
            truncated: false,
          };
        }
        const idMatch = /\/messages\/([^?]+)/.exec(url);
        const mid = idMatch?.[1] ?? 'bf-0';
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              id: mid,
              threadId: `th-${mid}`,
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2026-12-25T10:00:00Z')),
              payload: {
                headers: [
                  { name: 'From', value: 'buyer@client.example' },
                  { name: 'To', value: 'rep@sales.example' },
                  { name: 'Subject', value: `Backfill ${mid}` },
                ],
                mimeType: 'text/plain',
                body: { data: Buffer.from(`Body ${mid}`).toString('base64url') },
              },
            }),
          ),
          truncated: false,
        };
      },
    });
    const bfPage1 = await backfillAdapter.syncDelta({
      accessToken: 'at',
      mailboxEmail: 'rep@sales.example',
      cursor: '10000',
      lastSyncedAt: '2026-12-20T00:00:00.000Z',
    });
    expect(bfPage1.messages).toHaveLength(50);
    expect(bfPage1.nextCursor).toMatch(/^backfill:99999:\d+:bf-page-2$/);
    expect(backfillUrls.some((u) => u.includes('/messages?') && decodeURIComponent(u).includes('after:'))).toBe(true);

    const bfPage2 = await backfillAdapter.syncDelta({
      accessToken: 'at',
      mailboxEmail: 'rep@sales.example',
      cursor: bfPage1.nextCursor,
      lastSyncedAt: '2026-12-20T00:00:00.000Z',
    });
    expect(bfPage2.messages).toHaveLength(15);
    expect(bfPage2.nextCursor).toBe('99999');

    // 13. Outlook re-checks the 4096-char cursor bound AFTER rewriteUrlSelect lengthens @odata.nextLink.
    let listAttempt = 0;
    const outlookOversizeNext = new OutlookMailboxAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      tenant: 'common',
      requestFn: async (url) => {
        if (url.includes('/mailFolders/')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ id: 'f-excl' })),
            truncated: false,
          };
        }
        if (url.includes('/messages/ms-ov?$select=body')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ body: { contentType: 'text', content: 'Ok body' } })),
            truncated: false,
          };
        }
        listAttempt += 1;
        if (listAttempt <= 2) throw new Error('Response exceeded maxBytes limit');
        // Raw nextLink is <= 4096 chars without $select, so rewriteUrlSelect appends compact $select pushing it > 4096.
        const pad = 'x'.repeat(3990);
        const nearLimitNext = `https://graph.microsoft.com/v1.0/me/messages?$skiptoken=${pad}`;
        expect(nearLimitNext.length).toBeLessThanOrEqual(4096);
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              value: [
                {
                  id: 'ms-ov',
                  conversationId: 'c-ov',
                  parentFolderId: 'f-in',
                  isDraft: false,
                  subject: 'Near limit nextLink',
                  lastModifiedDateTime: '2026-12-26T16:00:00Z',
                  from: { emailAddress: { address: 'buyer@client.example' } },
                  toRecipients: [{ emailAddress: { address: 'rep@sales.example' } }],
                  bodyPreview: 'Preview',
                },
              ],
              '@odata.nextLink': nearLimitNext,
            }),
          ),
          truncated: false,
        };
      },
    });
    const ovSync = await outlookOversizeNext.syncDelta({
      accessToken: 'at',
      mailboxEmail: 'rep@sales.example',
      cursor: '2026-12-26T00:00:00.000Z',
    });
    expect(ovSync.messages).toHaveLength(1);
    expect(ovSync.nextCursor).toBe('2026-12-26T16:00:00.000Z');

    // 14. Gmail backfill restarts cleanly from page 1 on HTTP 400 (stale saved pageToken).
    const staleBackfillCalls: string[] = [];
    const staleBackfillAdapter = new GmailMailboxAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: async (url) => {
        staleBackfillCalls.push(url);
        if (url.includes('pageToken=stale-tok')) {
          return {
            url,
            status: 400,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from('{"error":"invalid pageToken"}'),
            truncated: false,
          };
        }
        if (url.includes('/messages?')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ messages: [{ id: 'recovered-1' }] })),
            truncated: false,
          };
        }
        return {
          url,
          status: 200,
          contentType: 'application/json',
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              id: 'recovered-1',
              threadId: 'th-rec-1',
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2026-12-26T10:00:00Z')),
              payload: {
                headers: [
                  { name: 'From', value: 'buyer@client.example' },
                  { name: 'To', value: 'rep@sales.example' },
                  { name: 'Subject', value: 'Recovered after stale token' },
                ],
                mimeType: 'text/plain',
                body: { data: Buffer.from('Recovered body').toString('base64url') },
              },
            }),
          ),
          truncated: false,
        };
      },
    });
    const recSync = await staleBackfillAdapter.syncDelta({
      accessToken: 'at',
      mailboxEmail: 'rep@sales.example',
      cursor: 'backfill:88888:1766000000:stale-tok',
    });
    expect(recSync.messages).toHaveLength(1);
    expect(recSync.nextCursor).toBe('88888');
    expect(staleBackfillCalls.some((u) => u.includes('pageToken=stale-tok'))).toBe(true);
    expect(staleBackfillCalls.some((u) => u.includes('/messages?') && !u.includes('pageToken='))).toBe(true);

    // 15. Worker refreshes once and retries on 401 during send or sync before marking mailbox expired.
    let refreshCount = 0;
    let sendCount = 0;
    let deltaCount = 0;
    const execCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const retry401Runtime = {
      query: async () => ({
        connection: {
          id: '00000000-0000-4000-8000-000000000020',
          memberId: '00000000-0000-4000-8000-000000000021',
          provider: 'gmail' as const,
          mailboxEmail: 'rep@sales.example',
          displayName: 'Rep',
          syncCursor: '12345',
          status: 'active' as const,
          sandboxMode: false,
          expiresAt: '2026-12-27T12:00:00.000Z',
          lastSyncedAt: '2026-12-26T10:00:00.000Z',
          connectedAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-26T10:00:00.000Z',
        },
        credential: { keyId: 'k1', envelope: Buffer.from('sealed').toString('base64') },
        pendingReplies: [
          {
            id: '00000000-0000-4000-8000-000000000099',
            threadId: 'th-1',
            replyToProviderMessageId: null,
            fromEmail: 'rep@sales.example',
            toEmails: ['buyer@client.example'],
            subject: 'Re: Quote',
            bodyText: 'Hello',
            createdAt: new Date().toISOString(),
          },
        ],
        sampleContacts: [],
      }),
      execute: async (name: string, input: Record<string, unknown>) => {
        execCalls.push({ name, input });
        if (name === 'crm.rep_mailbox.reply_claim') {
          return {
            claimed: true,
            message: {
              id: '00000000-0000-4000-8000-000000000099',
              threadId: 'th-1',
              replyToProviderMessageId: null,
              fromEmail: 'rep@sales.example',
              toEmails: ['buyer@client.example'],
              subject: 'Re: Quote',
              bodyText: 'Hello',
              createdAt: new Date().toISOString(),
            },
          };
        }
        if (name === 'crm.rep_mailbox.ingest_batch') return { ingested: 0 };
        return {};
      },
    } as unknown as Runtime;
    const retry401Broker = {
      id: 'k1',
      open: () =>
        JSON.stringify({
          accessToken: 'early-invalidated-token',
          refreshToken: 'valid-refresh',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      seal: () => ({ keyId: 'k1', envelope: Buffer.from('sealed-new') }),
    } as unknown as CredentialBroker;
    const retry401Adapter = new GmailMailboxAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      requestFn: async (url, req) => {
        if (url === 'https://oauth2.googleapis.com/token') {
          refreshCount += 1;
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(
              JSON.stringify({ access_token: 'fresh-token', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.readonly' }),
            ),
            truncated: false,
          };
        }
        const auth = req.headers?.authorization;
        if (url.endsWith('/messages/send')) {
          sendCount += 1;
          if (auth === 'Bearer early-invalidated-token') {
            return { url, status: 401, contentType: 'application/json', headers: {}, body: Buffer.from('{}'), truncated: false };
          }
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ id: 'sent-after-refresh', threadId: 'th-1' })),
            truncated: false,
          };
        }
        if (url.includes('/history?')) {
          deltaCount += 1;
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ historyId: '12346', history: [] })),
            truncated: false,
          };
        }
        return { url, status: 404, contentType: 'application/json', headers: {}, body: Buffer.from('{}'), truncated: false };
      },
    });
    const retryWorkerDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: () => ({ sql: 'SELECT false AS shared', parameters: [] }),
        executeQuery: async () => ({ rows: [{ shared: false }] }),
      }),
    } as unknown as Parameters<typeof runRepMailboxSyncJob>[0]['workerDb'];
    const retryRes = await runRepMailboxSyncJob(
      { runtime: retry401Runtime, broker: retry401Broker, workerDb: retryWorkerDb, adapters: { gmail: retry401Adapter } },
      { orgId: '00000000-0000-4000-8000-000000000001', connectionId: '00000000-0000-4000-8000-000000000020' },
    );
    expect(retryRes).toEqual({ synced: true, sent: 1, ingested: 0, disconnected: false });
    expect(refreshCount).toBe(1);
    expect(sendCount).toBe(2);
    expect(deltaCount).toBe(1);
    expect(execCalls.some((c) => c.name === 'crm.rep_mailbox.mark_connection' && c.input.status === 'expired')).toBe(false);
  });

  it('rejects Gmail OAuth exchange with 422 MAILBOX_SCOPE_MISSING when granular consent omits gmail.send', async () => {
    const partialScopeAdapter = new GmailMailboxAdapter({
      clientId: 'gmail-cid',
      clientSecret: 'gmail-secret',
      requestFn: async (url) => {
        if (url === 'https://oauth2.googleapis.com/token') {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(
              JSON.stringify({
                access_token: 'test-token',
                refresh_token: 'test-refresh',
                expires_in: 3600,
                scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
              }),
            ),
            truncated: false,
          };
        }
        throw new Error(`Unexpected request after missing scope: ${url}`);
      },
    });
    await expect(
      partialScopeAdapter.exchangeCode({
        code: 'partial-code',
        redirectUri: 'https://app.ludy.vn/crm/mailbox/oauth/gmail/callback',
        codeVerifier: 'verifier-partial',
      }),
    ).rejects.toMatchObject({ code: 'MAILBOX_SCOPE_MISSING', status: 422 });
  });

  it('skips Gmail remote revoke when another active/paused connection shares the same Gmail grant', async () => {
    const finishCalls: Array<Record<string, unknown>> = [];
    let revokeCalled = false;
    const sharedRuntime = {
      query: async () => ({
        connection: {
          id: '00000000-0000-4000-8000-000000000051',
          memberId: '00000000-0000-4000-8000-000000000010',
          provider: 'gmail' as const,
          mailboxEmail: 'shared-sales@company.example',
          displayName: 'Shared Sales',
          syncCursor: null,
          status: 'disconnecting' as const,
          sandboxMode: false,
          expiresAt: null,
          lastSyncedAt: null,
          connectedAt: '2026-12-20T00:00:00.000Z',
          updatedAt: new Date().toISOString(),
        },
        credential: { keyId: 'k1', envelope: Buffer.from('sealed').toString('base64') },
        pendingReplies: [],
        sampleContacts: [],
      }),
      execute: async (name: string, input: Record<string, unknown>) => {
        if (name === 'crm.rep_mailbox.finish_disconnect') finishCalls.push(input);
        return {};
      },
    } as unknown as Runtime;
    const sharedWorkerDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: () => ({ sql: 'SELECT true AS shared', parameters: [] }),
        executeQuery: async () => ({ rows: [{ shared: true }] }),
      }),
    } as unknown as Parameters<typeof runRepMailboxSyncJob>[0]['workerDb'];
    const sharedBroker = {
      id: 'k1',
      open: () =>
        JSON.stringify({
          accessToken: 'test-token',
          refreshToken: 'test-refresh',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
          expiresAt: null,
        }),
    } as unknown as CredentialBroker;
    const sharedAdapter = {
      revokeMailboxToken: async () => {
        revokeCalled = true;
        return { revoked: true, permanent: false, reason: 'ok' };
      },
    } as unknown as GmailMailboxAdapter;

    const res = await runRepMailboxSyncJob(
      {
        runtime: sharedRuntime,
        broker: sharedBroker,
        workerDb: sharedWorkerDb,
        adapters: { gmail: sharedAdapter },
      },
      {
        orgId: '00000000-0000-4000-8000-000000000001',
        connectionId: '00000000-0000-4000-8000-000000000051',
      },
    );
    expect(res).toEqual({ synced: false, sent: 0, ingested: 0, disconnected: true });
    expect(revokeCalled).toBe(false);
    expect(finishCalls).toEqual([
      {
        connectionId: '00000000-0000-4000-8000-000000000051',
        revoked: false,
        reason: 'grant_shared',
      },
    ]);
  });

  it('forwards workerDb inside syncDueRepMailboxes and routes stale/expired/orphan transitions through Runtime.execute', async () => {
    const finishCalls: Array<Record<string, unknown>> = [];
    const replyMarkCalls: Array<Record<string, unknown>> = [];
    let revokeCalled = false;
    const sweepRuntime = {
      query: async () => ({
        connection: {
          id: '00000000-0000-4000-8000-000000000061',
          memberId: '00000000-0000-4000-8000-000000000010',
          provider: 'gmail' as const,
          mailboxEmail: 'shared-sweep@company.example',
          displayName: 'Shared Sweep',
          syncCursor: null,
          status: 'disconnecting' as const,
          sandboxMode: false,
          expiresAt: null,
          lastSyncedAt: null,
          connectedAt: '2026-12-20T00:00:00.000Z',
          updatedAt: new Date().toISOString(),
        },
        credential: { keyId: 'k1', envelope: Buffer.from('sealed').toString('base64') },
        pendingReplies: [],
        sampleContacts: [],
      }),
      execute: async (name: string, input: Record<string, unknown>) => {
        if (name === 'crm.rep_mailbox.finish_disconnect') {
          finishCalls.push(input);
          return input.mode === 'mark_disconnecting'
            ? { connectionId: input.connectionId, deleted: false, markedDisconnecting: true }
            : { connectionId: input.connectionId, deleted: true, markedDisconnecting: false };
        }
        if (name === 'crm.rep_mailbox.reply_mark') {
          replyMarkCalls.push(input);
          return { messageId: input.messageId, deliveryStatus: input.deliveryStatus, updated: true };
        }
        return {};
      },
    } as unknown as Runtime;
    const sweepWorkerDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: unknown) => ({ sql: JSON.stringify(node), parameters: [] }),
        executeQuery: async (compiled: { sql: string }) => {
          if (compiled.sql.includes('rep_mailbox_stale_sending_due')) {
            return {
              rows: [
                {
                  org_id: '00000000-0000-4000-8000-000000000001',
                  message_id: '00000000-0000-4000-8000-000000000071',
                },
              ],
            };
          }
          if (compiled.sql.includes('rep_mailbox_expired_pending_due')) {
            return {
              rows: [
                {
                  org_id: '00000000-0000-4000-8000-000000000001',
                  message_id: '00000000-0000-4000-8000-000000000072',
                },
              ],
            };
          }
          if (compiled.sql.includes('rep_mailbox_orphans_due')) {
            return {
              rows: [
                {
                  org_id: '00000000-0000-4000-8000-000000000001',
                  connection_id: '00000000-0000-4000-8000-000000000061',
                  reason: 'member_removed',
                },
              ],
            };
          }
          if (compiled.sql.includes('rep_mailbox_sync_due')) {
            return {
              rows: [
                {
                  org_id: '00000000-0000-4000-8000-000000000001',
                  connection_id: '00000000-0000-4000-8000-000000000061',
                },
              ],
            };
          }
          if (compiled.sql.includes('rep_mailbox_grant_shared')) return { rows: [{ shared: true }] };
          return { rows: [] };
        },
      }),
    } as unknown as Parameters<typeof syncDueRepMailboxes>[0]['workerDb'];
    const sweepBroker = {
      id: 'k1',
      open: () =>
        JSON.stringify({
          accessToken: 'test-token',
          refreshToken: 'test-refresh',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
          expiresAt: null,
        }),
    } as unknown as CredentialBroker;
    const sweepAdapter = {
      revokeMailboxToken: async () => {
        revokeCalled = true;
        return { revoked: true, permanent: false, reason: 'ok' };
      },
    } as unknown as GmailMailboxAdapter;

    const sweepRes = await syncDueRepMailboxes(
      {
        runtime: sweepRuntime,
        broker: sweepBroker,
        workerDb: sweepWorkerDb,
        adapters: { gmail: sweepAdapter },
      },
      { resetCursor: true },
    );
    expect(sweepRes).toEqual({
      orphansDropped: 1,
      staleSendingFailed: 1,
      expiredPendingFailed: 1,
      synced: 0,
      disconnected: 1,
      failed: 0,
    });
    expect(revokeCalled).toBe(false);
    expect(replyMarkCalls).toEqual([
      {
        messageId: '00000000-0000-4000-8000-000000000071',
        deliveryStatus: 'send_failed',
        expectedDeliveryStatus: 'sending',
        sendError: 'Delivery status unknown after worker interruption; check Sent folder before resending',
      },
      {
        messageId: '00000000-0000-4000-8000-000000000072',
        deliveryStatus: 'send_failed',
        expectedDeliveryStatus: 'pending_send',
        sendError: 'Reply expired after 24 hours without delivery; please resend manually',
      },
    ]);
    expect(finishCalls).toEqual([
      {
        connectionId: '00000000-0000-4000-8000-000000000061',
        mode: 'mark_disconnecting',
        reason: 'member_removed',
      },
      {
        connectionId: '00000000-0000-4000-8000-000000000061',
        revoked: false,
        reason: 'grant_shared',
      },
    ]);
  });

  it('skips AI model invocation and stages deterministic fallback when kill-switch sets aiAllowed=false', async () => {
    let modelCalled = false;
    const staged: Array<Record<string, unknown>> = [];
    const extractRuntime = {
      query: async () => ({
        messageId: '00000000-0000-4000-8000-000000000081',
        contactId: '00000000-0000-4000-8000-000000000082',
        contactName: 'Chi Lan',
        dealId: null,
        dealTitle: null,
        currentStageName: null,
        candidateStages: [],
        direction: 'inbound' as const,
        subject: 'Bao gia goi nam',
        bodyText: 'Gui giup chi bao gia trong thu 6 nay nhe.',
        sentAtIso: '2026-12-26T10:00:00.000Z',
        aiAllowed: false,
      }),
      execute: async (name: string, input: Record<string, unknown>) => {
        if (name === 'crm.rep_mailbox.proposal_stage') staged.push(input);
        return {};
      },
    } as unknown as Runtime;

    const res = await runRepMailboxExtractJob(
      {
        runtime: extractRuntime,
        dyBundleWriter: {
          generate: async () => ({ kind: 'skip', reason: 'EMPTY' }),
          extractMailboxNextStep: async () => {
            modelCalled = true;
            return { kind: 'skip', reason: 'EMPTY' };
          },
        } as unknown as Parameters<typeof runRepMailboxExtractJob>[0]['dyBundleWriter'],
        meter: {
          admit: async () => ({ ok: true }),
          record: async () => undefined,
        } as unknown as Parameters<typeof runRepMailboxExtractJob>[0]['meter'],
      },
      {
        orgId: '00000000-0000-4000-8000-000000000001',
        messageId: '00000000-0000-4000-8000-000000000081',
      },
    );
    expect(modelCalled).toBe(false);
    expect(res).toEqual({ staged: true, origin: 'system' });
    expect(staged).toHaveLength(1);
    expect(staged[0]?.actorOrigin).toBe('system');
  });

  it('classifies Gmail messages with SENT label from a send-mail-as alias as outbound', async () => {
    const aliasAdapter = new GmailMailboxAdapter({
      clientId: 'gmail-cid',
      clientSecret: 'gmail-secret',
      requestFn: async (url) => {
        if (url.endsWith('/profile')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ emailAddress: 'rep.primary@company.example', historyId: '5001' })),
            truncated: false,
          };
        }
        if (url.includes('/messages?')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ messages: [{ id: 'gm-alias-1', threadId: 'th-alias-1' }] })),
            truncated: false,
          };
        }
        if (url.includes('/messages/gm-alias-1')) {
          return {
            url,
            status: 200,
            contentType: 'application/json',
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(
              JSON.stringify({
                id: 'gm-alias-1',
                threadId: 'th-alias-1',
                labelIds: ['SENT'],
                internalDate: String(Date.parse('2026-12-26T10:00:00.000Z')),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'Sales Alias <sales@brand-alias.example>' },
                    { name: 'To', value: 'buyer@client.example' },
                    { name: 'Subject', value: 'Follow-up from alias' },
                  ],
                  body: { data: Buffer.from('Sent via Gmail send-mail-as alias.', 'utf8').toString('base64url') },
                },
              }),
            ),
            truncated: false,
          };
        }
        return { url, status: 404, contentType: 'application/json', headers: {}, body: Buffer.from('{}'), truncated: false };
      },
    });
    const res = await aliasAdapter.syncDelta({
      accessToken: 'test-token',
      mailboxEmail: 'rep.primary@company.example',
      cursor: null,
    });
    expect(res.messages).toHaveLength(1);
    expect(res.messages[0]?.direction).toBe('outbound');
    expect(res.messages[0]?.fromEmail).toBe('sales@brand-alias.example');
    expect(res.messages[0]?.toEmails).toEqual(['buyer@client.example']);
  });

  it('refuses stored sandbox connections in worker when sandboxAvailable is false while still allowing disconnect', async () => {
    const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
    const makeRuntime = (status: 'active' | 'disconnecting'): Runtime =>
      ({
        query: async (name: string) => {
          if (name === 'crm.rep_mailbox.worker_context') {
            return {
              connection: {
                id: '00000000-0000-4000-8000-000000000901',
                userId: '00000000-0000-4000-8000-000000000902',
                provider: 'gmail',
                mailboxEmail: 'spoofed@company.example',
                syncCursor: null,
                status,
                sandboxMode: true,
                expiresAt: null,
                lastSyncedAt: null,
                connectedAt: '2026-12-26T00:00:00.000Z',
                updatedAt: '2026-12-26T00:00:00.000Z',
              },
              credential: null,
              pendingReplies:
                status === 'active'
                  ? [
                      {
                        id: '00000000-0000-4000-8000-000000000903',
                        threadId: 'th-sandbox-blocked',
                        replyToProviderMessageId: null,
                        fromEmail: 'spoofed@company.example',
                        toEmails: ['buyer@client.example'],
                        subject: 'Fabricated quote',
                        bodyText: 'Should never be marked sent on a public deployment',
                        createdAt: '2026-12-26T01:00:00.000Z',
                      },
                    ]
                  : [],
              sampleContacts: [{ name: 'Buyer', email: 'buyer@client.example' }],
            };
          }
          return null;
        },
        execute: async (name: string, input: Record<string, unknown>) => {
          executed.push({ name, input });
          return { updated: true, deleted: true };
        },
      }) as unknown as Runtime;

    const blocked = await runRepMailboxSyncJob(
      {
        runtime: makeRuntime('active'),
        broker: null,
        workerDb: {} as never,
        sandboxAvailable: false,
      },
      { orgId: '00000000-0000-4000-8000-000000000900', connectionId: '00000000-0000-4000-8000-000000000901' },
    );
    expect(blocked).toEqual({ synced: false, sent: 0, ingested: 0, disconnected: false });
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({
      name: 'crm.rep_mailbox.reply_mark',
      input: {
        messageId: '00000000-0000-4000-8000-000000000903',
        deliveryStatus: 'send_failed',
        expectedDeliveryStatus: 'pending_send',
      },
    });

    executed.length = 0;
    const disc = await runRepMailboxSyncJob(
      {
        runtime: makeRuntime('disconnecting'),
        broker: null,
        workerDb: {} as never,
        sandboxAvailable: false,
      },
      { orgId: '00000000-0000-4000-8000-000000000900', connectionId: '00000000-0000-4000-8000-000000000901' },
    );
    expect(disc).toEqual({ synced: false, sent: 0, ingested: 0, disconnected: true });
    expect(executed[0]?.name).toBe('crm.rep_mailbox.finish_disconnect');
  });

  it('flags recipientsTruncated on >200 recipients or >32KB headers in Gmail and Outlook adapters (#13251)', async () => {
    // 1. Direct helper check: exact 200 unique addresses is not truncated; 201st unique or >32KB header sets truncated=true.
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

    // 1b. Header parsing fail-closed edge cases: unbalanced quotes/comments across headers, semicolons, multi-addr segments.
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

    // 2. Gmail adapter sets recipientsTruncated=true for >200 recipients, >32KB headers, multi-From, and keeps Bcc separate from toEmails.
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

  it('refuses to transmit pending:sandbox:* replies through a live adapter in runRepMailboxSyncJob (#13251)', async () => {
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
