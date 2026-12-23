// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7): Postmark SSRF host allowlist, secret redaction, fail-closed auth, and PII invariants (#11939).
// Self-contained: imports only vitest and the Postmark mail module under test.
import { describe, expect, it } from 'vitest';
import {
  createPostmarkProvider,
  DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER,
  parsePostmarkWebhook,
  verifyPostmarkWebhook,
} from '../../src/postmark.ts';
import { WebhookRejected, type OutboundMail, type WebhookRequest } from '../../src/types.ts';

const SERVER_TOKEN = 'pm-live-secret-token-9999888877776666';
const WEBHOOK_SECRET = 'pm-hook-secret-aaaa1111bbbb2222';
const BASIC_USER = 'ludy-postmark';
const BASIC_PASS = 'pass:word:secret-111122223333';
const NOW = Date.parse('2026-12-23T09:00:00.000Z');

const SAMPLE_MAIL: OutboundMail = {
  to: 'victim@example.com',
  subject: 'Confidential Subject',
  text: 'Body',
  html: '<p>Body</p>',
};

function basicHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function expectRejected(fn: () => unknown, reason: 'signature' | 'malformed'): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WebhookRejected);
  expect((caught as WebhookRejected).reason).toBe(reason);
}

describe('Postmark provider and webhook security invariants (#11939)', () => {
  it('sends strictly to https://api.postmarkapp.com/email with redirect: manual and never exposes serverToken', async () => {
    const seenUrls: string[] = [];
    const seenRedirects: Array<RequestInit['redirect']> = [];
    const seenTokens: Array<string | undefined> = [];
    let sentBody: Record<string, unknown> = {};

    const provider = createPostmarkProvider({
      serverToken: SERVER_TOKEN,
      from: 'noreply@mail.example.com',
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        seenRedirects.push(init?.redirect);
        seenTokens.push((init?.headers as Record<string, string> | undefined)?.['x-postmark-server-token']);
        sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return Response.json(
          { ErrorCode: 406, Message: `Rejected token ${SERVER_TOKEN} for victim@example.com` },
          { status: 422 },
        );
      },
    });

    const res = await provider.send(SAMPLE_MAIL);
    expect(seenUrls).toEqual(['https://api.postmarkapp.com/email']);
    expect(seenRedirects).toEqual(['manual']);
    expect(seenTokens).toEqual([SERVER_TOKEN]);
    expect(sentBody.TrackOpens).toBe(false);
    expect(sentBody.TrackLinks).toBe('None');
    expect(res).toEqual({ status: 'rejected', error: 'suppressed_by_provider', code: 'POSTMARK_422_406' });
    expect(JSON.stringify(res)).not.toContain(SERVER_TOKEN);
    expect(JSON.stringify(res)).not.toContain('victim@example.com');
  });

  it('fails closed when no webhook authentication is configured', () => {
    const provider = createPostmarkProvider({
      serverToken: SERVER_TOKEN,
      from: 'noreply@mail.example.com',
    });
    expect(provider.parseWebhook).toBeUndefined();

    const req: WebhookRequest = {
      headers: { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: WEBHOOK_SECRET },
      body: JSON.stringify({ RecordType: 'Delivery', MessageID: 'pm-1' }),
    };
    expectRejected(() => verifyPostmarkWebhook({}, req), 'signature');
    expectRejected(() => parsePostmarkWebhook({}, req, NOW), 'signature');
    expectRejected(() => verifyPostmarkWebhook({ webhookSecret: '' }, req), 'signature');
    expectRejected(() => verifyPostmarkWebhook({ webhookUsername: BASIC_USER }, req), 'signature');
    expectRejected(() => verifyPostmarkWebhook({ webhookPassword: BASIC_PASS }, req), 'signature');
  });

  it('authenticates custom header secret in constant time and rejects missing, wrong, oversized, or reserved headers', () => {
    const body = JSON.stringify({ RecordType: 'Delivery', MessageID: 'pm-hdr-1', DeliveredAt: '2026-12-23T09:00:00Z' });

    // Default header (case-insensitive)
    expect(
      parsePostmarkWebhook(
        { webhookSecret: WEBHOOK_SECRET },
        { headers: { 'X-Postmark-Webhook-Secret': WEBHOOK_SECRET }, body },
        NOW,
      ),
    ).toHaveLength(1);

    // Custom header
    expect(
      parsePostmarkWebhook(
        { webhookSecret: WEBHOOK_SECRET, webhookSecretHeader: 'X-Custom-Hook-Token' },
        { headers: { 'x-custom-hook-token': WEBHOOK_SECRET }, body },
        NOW,
      ),
    ).toHaveLength(1);

    // Missing, wrong, prefix, suffix, or oversized secret
    expectRejected(() => verifyPostmarkWebhook({ webhookSecret: WEBHOOK_SECRET }, { headers: {}, body }), 'signature');
    expectRejected(
      () => verifyPostmarkWebhook({ webhookSecret: WEBHOOK_SECRET }, { headers: { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: `${WEBHOOK_SECRET}x` }, body }),
      'signature',
    );
    expectRejected(
      () => verifyPostmarkWebhook({ webhookSecret: WEBHOOK_SECRET }, { headers: { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: WEBHOOK_SECRET.slice(0, -1) }, body }),
      'signature',
    );
    expectRejected(
      () => verifyPostmarkWebhook({ webhookSecret: WEBHOOK_SECRET }, { headers: { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: 'a'.repeat(5000) }, body }),
      'signature',
    );

    // Reserved header name fails closed
    for (const reserved of ['authorization', 'host', 'cookie', 'content-type', 'content-length']) {
      expectRejected(
        () => verifyPostmarkWebhook({ webhookSecret: WEBHOOK_SECRET, webhookSecretHeader: reserved }, { headers: { [reserved]: WEBHOOK_SECRET }, body }),
        'signature',
      );
    }
  });

  it('authenticates HTTP Basic Auth including colons in password and rejects malformed base64 or wrong credentials', () => {
    const opts = { webhookUsername: BASIC_USER, webhookPassword: BASIC_PASS };
    const body = JSON.stringify({ RecordType: 'Delivery', MessageID: 'pm-basic-1', DeliveredAt: '2026-12-23T09:00:00Z' });

    expect(parsePostmarkWebhook(opts, { headers: { Authorization: basicHeader(BASIC_USER, BASIC_PASS) }, body }, NOW)).toHaveLength(1);

    // Wrong user, wrong pass, missing header, wrong scheme, non-canonical base64, missing colon, oversized
    const badHeaders = [
      undefined,
      '',
      `Bearer ${WEBHOOK_SECRET}`,
      basicHeader('wrong-user', BASIC_PASS),
      basicHeader(BASIC_USER, 'wrong-pass'),
      'Basic !!!not-base64!!!',
      'Basic YWJj', // valid base64 "abc" without colon
      'Basic YQ==X', // bad padding / length
      `Basic ${Buffer.from(`${BASIC_USER}:${BASIC_PASS}`, 'utf8').toString('base64').replace(/=+$/, '')}`, // unpadded if padded
      `Basic ${'A'.repeat(5000)}`,
    ];
    for (const header of badHeaders) {
      expectRejected(
        () => verifyPostmarkWebhook(opts, { headers: header === undefined ? {} : { authorization: header }, body }),
        'signature',
      );
    }
  });

  it('requires BOTH header secret and Basic Auth when both are configured', () => {
    const dualOpts = {
      webhookSecret: WEBHOOK_SECRET,
      webhookUsername: BASIC_USER,
      webhookPassword: BASIC_PASS,
    };
    const body = JSON.stringify({ RecordType: 'Delivery', MessageID: 'pm-dual-1', DeliveredAt: '2026-12-23T09:00:00Z' });

    // Both valid -> accepted
    expect(
      parsePostmarkWebhook(
        dualOpts,
        {
          headers: {
            [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: WEBHOOK_SECRET,
            authorization: basicHeader(BASIC_USER, BASIC_PASS),
          },
          body,
        },
        NOW,
      ),
    ).toHaveLength(1);

    // Only secret -> rejected
    expectRejected(
      () => parsePostmarkWebhook(dualOpts, { headers: { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: WEBHOOK_SECRET }, body }, NOW),
      'signature',
    );

    // Only Basic Auth -> rejected
    expectRejected(
      () => parsePostmarkWebhook(dualOpts, { headers: { authorization: basicHeader(BASIC_USER, BASIC_PASS) }, body }, NOW),
      'signature',
    );
  });

  it('runs authentication strictly before JSON parsing so unauthenticated junk fails with signature (401), never malformed (400)', () => {
    const opts = { webhookSecret: WEBHOOK_SECRET };
    expectRejected(() => parsePostmarkWebhook(opts, { headers: {}, body: '{{{not-json' }, NOW), 'signature');
    expectRejected(
      () => parsePostmarkWebhook(opts, { headers: { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: 'wrong' }, body: '' }, NOW),
      'signature',
    );

    // Once authenticated, malformed JSON or invalid shapes throw malformed (400)
    const authed = { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: WEBHOOK_SECRET };
    for (const badBody of [
      '',
      'not json',
      '[]',
      'null',
      '123',
      JSON.stringify({}),
      JSON.stringify({ RecordType: 'Delivery' }),
      JSON.stringify({ RecordType: 'Delivery', MessageID: '' }),
      JSON.stringify({ RecordType: 'Delivery', MessageID: 'x'.repeat(256) }),
      JSON.stringify({ RecordType: 'Delivery', MessageID: 'bad\rid' }),
      JSON.stringify({ RecordType: 'Bad\nType', MessageID: 'pm-1' }),
    ]) {
      expectRejected(() => parsePostmarkWebhook(opts, { headers: authed, body: badBody }, NOW), 'malformed');
    }
  });

  it('strips CRLF/control characters from outbound headers and never leaks recipient PII or SMTP transcripts in MailEvent', async () => {
    let sentBody: Record<string, unknown> = {};
    const provider = createPostmarkProvider({
      serverToken: SERVER_TOKEN,
      from: 'noreply@mail.example.com',
      webhookSecret: WEBHOOK_SECRET,
      fetch: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ MessageID: 'pm-crlf-1' });
      },
    });

    await provider.send({
      to: 'victim@example.com\r\nBcc: attacker@example.net',
      subject: 'Hello\r\nX-Injected: yes',
      fromName: 'Sender\r\nEvil: 1',
      text: 'body',
      html: '<p>body</p>',
      messageId: '<id-1@mail.example.com>\r\nX-Bad: 1',
    });

    expect(String(sentBody.To)).not.toMatch(/[\r\n]/);
    expect(String(sentBody.Subject)).not.toMatch(/[\r\n]/);
    expect(String(sentBody.From)).not.toMatch(/[\r\n]/);
    const headers = sentBody.Headers as Array<{ Name: string; Value: string }>;
    for (const h of headers) {
      expect(h.Value).not.toMatch(/[\r\n]/);
    }

    // Webhook Bounce with PII in Email, Subject, Description, Details, and arbitrary unknown Type
    const events = provider.parseWebhook!(
      {
        headers: { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: WEBHOOK_SECRET },
        body: JSON.stringify({
          RecordType: 'Bounce',
          ID: 555,
          Type: 'CustomUntrustedType<script>victim@example.com</script>',
          TypeCode: 1,
          MessageID: 'pm-pii-1',
          Email: 'sensitive-user@example.com',
          Subject: 'Top Secret Payroll',
          Description: 'Mailbox unavailable for sensitive-user@example.com',
          Details: 'smtp;550 5.1.1 <sensitive-user@example.com> rejected',
          BouncedAt: '2026-12-23T09:05:00Z',
        }),
      },
      NOW,
    );
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('sensitive-user@example.com');
    expect(serialized).not.toContain('Top Secret Payroll');
    expect(serialized).not.toContain('Mailbox unavailable');
    expect(serialized).not.toContain('CustomUntrustedType');
    expect(serialized).not.toContain(WEBHOOK_SECRET);
  });
});
