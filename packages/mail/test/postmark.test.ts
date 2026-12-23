// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Postmark HTTP mail provider and authenticated webhook parser (#11939, Wave C5a).
import { describe, expect, it } from 'vitest';
import {
  createPostmarkProvider,
  DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER,
  parsePostmarkWebhook,
  verifyPostmarkWebhook,
} from '../src/postmark.ts';
import { WebhookRejected, type OutboundMail } from '../src/types.ts';

const SERVER_TOKEN = 'pm-server-token-test-0123456789abcdef';
const WEBHOOK_SECRET = 'pm-webhook-secret-0123456789abcdef';
const BASIC_USER = 'postmark-hook';
const BASIC_PASS = 'basic-pass:with:colons-0123456789';
const NOW = Date.parse('2026-12-23T08:00:00.000Z');

const SAMPLE_MAIL: OutboundMail = {
  to: 'recipient@example.com',
  subject: 'Monthly invoice',
  text: 'Hello from Ludy',
  html: '<p>Hello from Ludy</p>',
};

function basicAuthHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function captureFetch(response: Response | (() => Response) | (() => Promise<Response>)) {
  const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
  const fn: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ url, init: init ?? {}, body });
    return typeof response === 'function' ? response() : response;
  };
  return { fetch: fn, calls };
}

describe('createPostmarkProvider outbound send (#11939)', () => {
  it('posts to https://api.postmarkapp.com/email with token header, full headers, tag, metadata, stream, and attachments', async () => {
    const cap = captureFetch(
      Response.json({
        To: 'recipient@example.com',
        SubmittedAt: '2026-12-23T08:00:00Z',
        MessageID: 'pm-msg-001',
        ErrorCode: 0,
        Message: 'OK',
      }),
    );
    const provider = createPostmarkProvider({
      serverToken: SERVER_TOKEN,
      from: 'noreply@mail.example.com',
      senderName: 'Ludy Default',
      messageStream: 'outbound',
      broadcastMessageStream: 'broadcast',
      fetch: cap.fetch,
    });

    expect(provider.name).toBe('postmark');
    expect(provider.enabled).toBe(true);
    expect(provider.sendRetrySafety).toBe('never');
    expect(provider.parseWebhook).toBeUndefined();

    const result = await provider.send({
      ...SAMPLE_MAIL,
      stream: 'transactional',
      fromAddress: 'billing@mail.example.com',
      fromName: 'Acme "Billing" <vn>',
      replyTo: 'support@mail.example.com',
      messageId: '<msg-001@mail.example.com>',
      inReplyTo: '<parent-001@mail.example.com>',
      references: ['<root@mail.example.com>', '<parent-001@mail.example.com>'],
      listUnsubscribe: ['https://app.example.com/u/tok123', 'mailto:unsubscribe@mail.example.com'],
      listUnsubscribePost: true,
      listId: '<updates.mail.example.com>',
      feedbackId: 'camp1:org1:marketing:ludy',
      tag: 'campaign-december',
      metadata: {
        campaign_id: 'camp-1',
        org_id: 'org-1',
        ['__proto__']: 'ignored',
        constructor: 'ignored',
        prototype: 'ignored',
      },
      attachments: [
        { filename: 'invoice.txt', content: 'total=1000', contentType: 'text/plain' },
        { filename: 'receipt.pdf', content: new Uint8Array([0x25, 0x50, 0x44, 0x46]), contentType: 'application/pdf' },
      ],
    });

    expect(result).toEqual({ status: 'accepted', providerMessageId: 'pm-msg-001' });
    expect(cap.calls).toHaveLength(1);
    const call = cap.calls[0]!;
    expect(call.url).toBe('https://api.postmarkapp.com/email');
    expect(call.init.method).toBe('POST');
    expect(call.init.redirect).toBe('manual');
    expect(call.init.signal).toBeDefined();
    expect((call.init.headers as Record<string, string>)['x-postmark-server-token']).toBe(SERVER_TOKEN);

    expect(call.body).toMatchObject({
      From: 'Acme Billing vn <billing@mail.example.com>',
      To: 'recipient@example.com',
      Subject: 'Monthly invoice',
      TextBody: 'Hello from Ludy',
      HtmlBody: '<p>Hello from Ludy</p>',
      TrackOpens: false,
      TrackLinks: 'None',
      ReplyTo: 'support@mail.example.com',
      MessageStream: 'outbound',
      Tag: 'campaign-december',
      Metadata: {
        campaign_id: 'camp-1',
        org_id: 'org-1',
      },
    });
    expect(Object.keys(call.body.Metadata as Record<string, string>)).toEqual(['campaign_id', 'org_id']);

    expect(call.body.Headers).toEqual([
      { Name: 'Message-ID', Value: '<msg-001@mail.example.com>' },
      { Name: 'X-PM-KeepID', Value: 'true' },
      { Name: 'In-Reply-To', Value: '<parent-001@mail.example.com>' },
      { Name: 'References', Value: '<root@mail.example.com> <parent-001@mail.example.com>' },
      { Name: 'List-Unsubscribe', Value: '<https://app.example.com/u/tok123>, <mailto:unsubscribe@mail.example.com>' },
      { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
      { Name: 'List-Id', Value: '<updates.mail.example.com>' },
      { Name: 'Feedback-ID', Value: 'camp1:org1:marketing:ludy' },
    ]);

    expect(call.body.Attachments).toEqual([
      { Name: 'invoice.txt', Content: Buffer.from('total=1000', 'utf8').toString('base64'), ContentType: 'text/plain' },
      { Name: 'receipt.pdf', Content: Buffer.from([0x25, 0x50, 0x44, 0x46]).toString('base64'), ContentType: 'application/pdf' },
    ]);

    // Marketing mail routes to broadcastMessageStream when configured.
    await provider.send({ ...SAMPLE_MAIL, stream: 'marketing' });
    expect(cap.calls[1]!.body.MessageStream).toBe('broadcast');
    expect(cap.calls[1]!.body.TrackOpens).toBe(false);
    expect(cap.calls[1]!.body.TrackLinks).toBe('None');
  });

  it('uses senderName when from has no display name, and enforces metadata caps', async () => {
    const cap = captureFetch(Response.json({ MessageID: 'pm-msg-002' }));
    const provider = createPostmarkProvider({
      serverToken: SERVER_TOKEN,
      from: 'noreply@mail.example.com',
      senderName: 'Ludy',
      fetch: cap.fetch,
    });
    const bigMeta: Record<string, string> = {};
    for (let i = 0; i < 15; i += 1) {
      bigMeta[`key_${String(i).padStart(2, '0')}_extra_long_name_exceeds_20`] = 'v'.repeat(120);
    }
    const result = await provider.send({ ...SAMPLE_MAIL, metadata: bigMeta });
    expect(result).toEqual({ status: 'accepted', providerMessageId: 'pm-msg-002' });
    expect(cap.calls[0]!.body.From).toBe('Ludy <noreply@mail.example.com>');
    const meta = cap.calls[0]!.body.Metadata as Record<string, string>;
    expect(Object.keys(meta)).toHaveLength(10);
    for (const [k, v] of Object.entries(meta)) {
      expect(k.length).toBeLessThanOrEqual(20);
      expect(v.length).toBeLessThanOrEqual(80);
    }
  });

  it('classifies Postmark 422 error codes, 401/403, 429 Retry-After, 3xx redirect, 5xx, timeout, and network failures', async () => {
    const cases: Array<{ name: string; fetch: typeof fetch; expected: unknown }> = [
      {
        name: '422/406 inactive recipient -> suppressed_by_provider',
        fetch: async () => Response.json({ ErrorCode: 406, Message: 'Inactive recipient recipient@example.com' }, { status: 422 }),
        expected: { status: 'rejected', error: 'suppressed_by_provider', code: 'POSTMARK_422_406' },
      },
      {
        name: '422/300 invalid To address -> invalid_recipient',
        fetch: async () => Response.json({ ErrorCode: 300, Message: "Invalid 'To' address: 'bad@'" }, { status: 422 }),
        expected: { status: 'rejected', error: 'invalid_recipient', code: 'POSTMARK_422_300' },
      },
      {
        name: '422/300 generic invalid request -> bad_request',
        fetch: async () => Response.json({ ErrorCode: 300, Message: 'Header value too long' }, { status: 422 }),
        expected: { status: 'rejected', error: 'bad_request', code: 'POSTMARK_422_300' },
      },
      {
        name: '422/10 bad API token -> auth',
        fetch: async () => Response.json({ ErrorCode: 10, Message: 'Bad or missing Server API token.' }, { status: 422 }),
        expected: { status: 'rejected', error: 'auth', code: 'POSTMARK_422_10' },
      },
      {
        name: '422/405 not allowed to send -> auth',
        fetch: async () => Response.json({ ErrorCode: 405, Message: 'Not allowed to send' }, { status: 422 }),
        expected: { status: 'rejected', error: 'auth', code: 'POSTMARK_422_405' },
      },
      {
        name: '422/100 maintenance -> transient',
        fetch: async () => Response.json({ ErrorCode: 100, Message: 'Postmark is in maintenance mode' }, { status: 422 }),
        expected: { status: 'rejected', error: 'transient', code: 'POSTMARK_422_100' },
      },
      {
        name: '422/429 rate limit -> rate_limited',
        fetch: async () => Response.json({ ErrorCode: 429, Message: 'Rate limit exceeded' }, { status: 422 }),
        expected: { status: 'rejected', error: 'rate_limited', code: 'POSTMARK_422_429' },
      },
      {
        name: '422 non-json body -> bad_request',
        fetch: async () => new Response('not json', { status: 422 }),
        expected: { status: 'rejected', error: 'bad_request', code: 'POSTMARK_422' },
      },
      {
        name: '401 unauthorized -> auth',
        fetch: async () => new Response('unauthorized', { status: 401 }),
        expected: { status: 'rejected', error: 'auth', code: 'POSTMARK_401' },
      },
      {
        name: '403 forbidden -> auth',
        fetch: async () => new Response('forbidden', { status: 403 }),
        expected: { status: 'rejected', error: 'auth', code: 'POSTMARK_403' },
      },
      {
        name: '429 rate limited with capped Retry-After',
        fetch: async () => new Response('', { status: 429, headers: { 'retry-after': '9999' } }),
        expected: { status: 'rejected', error: 'rate_limited', code: 'POSTMARK_429', retryAfterMs: 3_600_000 },
      },
      {
        name: '302 redirect -> rejected bad_request POSTMARK_REDIRECT',
        fetch: async () => new Response('', { status: 302, headers: { location: 'https://evil.example.net/' } }),
        expected: { status: 'rejected', error: 'bad_request', code: 'POSTMARK_REDIRECT' },
      },
      {
        name: '503 maintenance (ErrorCode 100) -> rejected transient POSTMARK_503_100',
        fetch: async () => Response.json({ ErrorCode: 100, Message: 'Postmark API maintenance' }, { status: 503 }),
        expected: { status: 'rejected', error: 'transient', code: 'POSTMARK_503_100' },
      },
      {
        name: '503 service unavailable (non-maintenance) -> unknown',
        fetch: async () => new Response('down', { status: 503 }),
        expected: { status: 'unknown', code: 'POSTMARK_503' },
      },
      {
        name: 'TimeoutError -> unknown POSTMARK_TIMEOUT',
        fetch: async () => {
          throw new DOMException('timed out', 'TimeoutError');
        },
        expected: { status: 'unknown', code: 'POSTMARK_TIMEOUT' },
      },
      {
        name: 'network error -> unknown POSTMARK_NETWORK without leaking error message',
        fetch: async () => {
          throw new Error(`socket failed with ${SERVER_TOKEN}`);
        },
        expected: { status: 'unknown', code: 'POSTMARK_NETWORK' },
      },
    ];

    for (const c of cases) {
      const provider = createPostmarkProvider({
        serverToken: SERVER_TOKEN,
        from: 'noreply@mail.example.com',
        fetch: c.fetch,
      });
      const result = await provider.send(SAMPLE_MAIL);
      expect(result, c.name).toEqual(c.expected);
      expect(JSON.stringify(result), c.name).not.toContain(SERVER_TOKEN);
      expect(JSON.stringify(result), c.name).not.toContain('recipient@example.com');
    }

    // Postmark 422/406 on a dedicated broadcast stream scopes suppression to marketing only so transactional mail stays deliverable.
    const broadcastProvider = createPostmarkProvider({
      serverToken: SERVER_TOKEN,
      from: 'noreply@mail.example.com',
      messageStream: 'outbound',
      broadcastMessageStream: 'broadcast',
      fetch: async () => Response.json({ ErrorCode: 406, Message: 'Inactive recipient' }, { status: 422 }),
    });
    expect(await broadcastProvider.send({ ...SAMPLE_MAIL, stream: 'marketing' })).toEqual({
      status: 'rejected',
      error: 'suppressed_by_provider',
      code: 'POSTMARK_422_406',
      suppressionScope: 'marketing',
    });
    expect(await broadcastProvider.send({ ...SAMPLE_MAIL, stream: 'transactional' })).toEqual({
      status: 'rejected',
      error: 'suppressed_by_provider',
      code: 'POSTMARK_422_406',
    });
  });

  it('rejects invalid constructor options up front', () => {
    expect(() => createPostmarkProvider({ serverToken: '', from: 'a@example.com' })).toThrow(/server token/i);
    expect(() => createPostmarkProvider({ serverToken: 'bad token\r\n', from: 'a@example.com' })).toThrow(/server token/i);
    expect(() => createPostmarkProvider({ serverToken: SERVER_TOKEN, from: 'a@example.com\r\n' })).toThrow(/sender address/i);
    expect(() => createPostmarkProvider({ serverToken: SERVER_TOKEN, from: 'a@example.com', messageStream: 'bad stream!' })).toThrow(/message stream/i);
    expect(() => createPostmarkProvider({ serverToken: SERVER_TOKEN, from: 'a@example.com', broadcastMessageStream: 'bad stream!' })).toThrow(/broadcast message stream/i);
    expect(() => createPostmarkProvider({ serverToken: SERVER_TOKEN, from: 'a@example.com', timeoutMs: 0 })).toThrow(/timeout/i);
    expect(() => createPostmarkProvider({ serverToken: SERVER_TOKEN, from: 'a@example.com', webhookUsername: 'only-user' })).toThrow(/Basic Auth/i);
    expect(() => createPostmarkProvider({ serverToken: SERVER_TOKEN, from: 'a@example.com', webhookSecretHeader: 'authorization' })).toThrow(/header/i);
  });
});

describe('parsePostmarkWebhook event normalization (#11939)', () => {
  const secretOpts = { webhookSecret: WEBHOOK_SECRET };
  const secretHeaders = { [DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER]: WEBHOOK_SECRET };

  it('normalizes Delivery events', () => {
    const events = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'Delivery',
          MessageID: 'pm-deliv-1',
          DeliveredAt: '2026-12-23T08:01:02Z',
          Recipient: 'secret-customer@example.com',
          Details: '250 2.0.0 OK',
        }),
      },
      NOW,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      providerMessageId: 'pm-deliv-1',
      kind: 'delivered',
      occurredAt: '2026-12-23T08:01:02.000Z',
      detail: {},
    });
    expect(events[0]!.providerEventId).toMatch(/^pm:delivery:[a-f0-9]{48}$/);
    expect(JSON.stringify(events)).not.toContain('secret-customer@example.com');
  });

  it('normalizes Bounce events (HardBounce, BadEmailAddress, TypeCode 1 fallback, Transient, and SpamComplaint)', () => {
    const hard = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'Bounce',
          ID: 4294967296,
          Type: 'HardBounce',
          TypeCode: 1,
          MessageID: 'pm-bounce-hard',
          BouncedAt: '2026-12-23T08:02:00Z',
          Email: 'bounced@example.com',
          Description: 'The server was unable to deliver your message to bounced@example.com',
          Details: 'smtp;550 5.1.1 user unknown',
        }),
      },
      NOW,
    );
    expect(hard).toEqual([
      {
        providerEventId: 'pm:bounce:4294967296',
        providerMessageId: 'pm-bounce-hard',
        kind: 'bounce_hard',
        occurredAt: '2026-12-23T08:02:00.000Z',
        detail: { bounceType: 'HardBounce', bounceTypeCode: '1' },
      },
    ]);

    const badEmail = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'Bounce',
          ID: 77,
          Type: 'BadEmailAddress',
          TypeCode: 100000,
          MessageID: 'pm-bounce-bad-email',
          BouncedAt: '2026-12-23T08:02:10Z',
        }),
      },
      NOW,
    );
    expect(badEmail[0]?.kind).toBe('bounce_hard');

    const typeCode1Fallback = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'Bounce',
          ID: 78,
          TypeCode: 1,
          MessageID: 'pm-bounce-code1',
          BouncedAt: '2026-12-23T08:02:15Z',
        }),
      },
      NOW,
    );
    expect(typeCode1Fallback[0]?.kind).toBe('bounce_hard');

    const typeCode100000Fallback = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'Bounce',
          ID: 781,
          TypeCode: 100000,
          MessageID: 'pm-bounce-code100000',
          BouncedAt: '2026-12-23T08:02:16Z',
        }),
      },
      NOW,
    );
    expect(typeCode100000Fallback[0]?.kind).toBe('bounce_hard');

    const typeCode100001Fallback = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'Bounce',
          ID: 782,
          TypeCode: 100001,
          MessageID: 'pm-bounce-code100001',
          BouncedAt: '2026-12-23T08:02:17Z',
        }),
      },
      NOW,
    );
    expect(typeCode100001Fallback[0]?.kind).toBe('complaint');

    const transient = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'Bounce',
          ID: 79,
          Type: 'Transient',
          TypeCode: 2,
          MessageID: 'pm-bounce-soft',
          BouncedAt: '2026-12-23T08:02:20Z',
        }),
      },
      NOW,
    );
    expect(transient[0]).toMatchObject({
      providerEventId: 'pm:bounce:79',
      kind: 'bounce_soft',
      detail: { bounceType: 'Transient', bounceTypeCode: '2' },
    });

    const bounceSpam = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'Bounce',
          ID: 80,
          Type: 'SpamComplaint',
          TypeCode: 100001,
          MessageID: 'pm-bounce-spam',
          BouncedAt: '2026-12-23T08:02:30Z',
        }),
      },
      NOW,
    );
    expect(bounceSpam[0]?.kind).toBe('complaint');

    // Informational non-failure Bounce types must not be recorded as bounce_soft.
    for (const nonFailure of [
      { Type: 'AutoResponder', TypeCode: 64 },
      { Type: 'Subscribe', TypeCode: 32 },
      { Type: 'AddressChange', TypeCode: 128 },
      { Type: 'ChallengeVerification', TypeCode: 16384 },
      { TypeCode: 64 },
    ]) {
      expect(
        parsePostmarkWebhook(
          secretOpts,
          {
            headers: secretHeaders,
            body: JSON.stringify({
              RecordType: 'Bounce',
              ID: 81,
              ...nonFailure,
              MessageID: 'pm-bounce-info',
              BouncedAt: '2026-12-23T08:02:35Z',
            }),
          },
          NOW,
        ),
        JSON.stringify(nonFailure),
      ).toEqual([]);
    }
  });

  it('normalizes SpamComplaint events', () => {
    const events = parsePostmarkWebhook(
      { webhookUsername: BASIC_USER, webhookPassword: BASIC_PASS },
      {
        headers: { Authorization: basicAuthHeader(BASIC_USER, BASIC_PASS) },
        body: JSON.stringify({
          RecordType: 'SpamComplaint',
          ID: 901,
          Type: 'SpamComplaint',
          MessageID: 'pm-spam-1',
          BouncedAt: '2026-12-23T08:03:00Z',
          Email: 'complainer@example.com',
          Subject: 'Private Subject Line',
        }),
      },
      NOW,
    );
    expect(events).toEqual([
      {
        providerEventId: 'pm:spamcomplaint:901',
        providerMessageId: 'pm-spam-1',
        kind: 'complaint',
        occurredAt: '2026-12-23T08:03:00.000Z',
        detail: { type: 'SpamComplaint' },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain('complainer@example.com');
    expect(JSON.stringify(events)).not.toContain('Private Subject Line');
  });

  it('normalizes SubscriptionChange HardBounce/SpamComplaint and returns [] for reactivations, ManualSuppression, and empty MessageID', () => {
    const hardSub = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'SubscriptionChange',
          MessageID: 'pm-sub-1',
          ChangedAt: '2026-12-23T08:04:00Z',
          SuppressSending: true,
          SuppressionReason: 'HardBounce',
          Origin: 'Recipient',
          Recipient: 'suppressed@example.com',
        }),
      },
      NOW,
    );
    expect(hardSub).toHaveLength(1);
    expect(hardSub[0]).toMatchObject({
      providerMessageId: 'pm-sub-1',
      kind: 'bounce_hard',
      occurredAt: '2026-12-23T08:04:00.000Z',
      detail: { suppressionReason: 'HardBounce', origin: 'Recipient' },
    });

    const spamSub = parsePostmarkWebhook(
      secretOpts,
      {
        headers: secretHeaders,
        body: JSON.stringify({
          RecordType: 'SubscriptionChange',
          MessageID: 'pm-sub-2',
          ChangedAt: '2026-12-23T08:04:05Z',
          SuppressSending: true,
          SuppressionReason: 'SpamComplaint',
          Origin: 'Recipient',
        }),
      },
      NOW,
    );
    expect(spamSub[0]?.kind).toBe('complaint');

    // Reactivation -> []
    expect(
      parsePostmarkWebhook(
        secretOpts,
        {
          headers: secretHeaders,
          body: JSON.stringify({
            RecordType: 'SubscriptionChange',
            MessageID: 'pm-sub-3',
            SuppressSending: false,
            SuppressionReason: 'HardBounce',
          }),
        },
        NOW,
      ),
    ).toEqual([]);

    // ManualSuppression -> [] (never falsely trips spam complaint guard)
    expect(
      parsePostmarkWebhook(
        secretOpts,
        {
          headers: secretHeaders,
          body: JSON.stringify({
            RecordType: 'SubscriptionChange',
            MessageID: 'pm-sub-4',
            SuppressSending: true,
            SuppressionReason: 'ManualSuppression',
            Origin: 'Customer',
          }),
        },
        NOW,
      ),
    ).toEqual([]);

    // Empty MessageID -> []
    expect(
      parsePostmarkWebhook(
        secretOpts,
        {
          headers: secretHeaders,
          body: JSON.stringify({
            RecordType: 'SubscriptionChange',
            MessageID: '',
            SuppressSending: true,
            SuppressionReason: 'HardBounce',
          }),
        },
        NOW,
      ),
    ).toEqual([]);
  });

  it('acknowledges Click and Open events with [] and produces deterministic idempotent providerEventId', () => {
    for (const recordType of ['Click', 'Open']) {
      expect(
        parsePostmarkWebhook(
          secretOpts,
          {
            headers: secretHeaders,
            body: JSON.stringify({
              RecordType: recordType,
              MessageID: 'pm-track-1',
              ReceivedAt: '2026-12-23T08:05:00Z',
              OriginalLink: 'https://example.com/offer',
            }),
          },
          NOW,
        ),
      ).toEqual([]);
    }

    const body = JSON.stringify({
      RecordType: 'Delivery',
      MessageID: 'pm-idem-1',
      DeliveredAt: '2026-12-23T08:05:00Z',
    });
    const first = parsePostmarkWebhook(secretOpts, { headers: secretHeaders, body }, NOW);
    const second = parsePostmarkWebhook(secretOpts, { headers: secretHeaders, body }, NOW + 60_000);
    expect(first[0]!.providerEventId).toBe(second[0]!.providerEventId);

    // Retries without ID and without timestamp still produce the exact same deterministic providerEventId.
    const noTsBody = JSON.stringify({ RecordType: 'Delivery', MessageID: 'pm-idem-nots' });
    const noTsFirst = parsePostmarkWebhook(secretOpts, { headers: secretHeaders, body: noTsBody }, NOW);
    const noTsSecond = parsePostmarkWebhook(secretOpts, { headers: secretHeaders, body: noTsBody }, NOW + 120_000);
    expect(noTsFirst[0]!.providerEventId).toBe(noTsSecond[0]!.providerEventId);
  });

  it('verifies header secret or Basic Auth via verifyPostmarkWebhook', () => {
    expect(() => verifyPostmarkWebhook(secretOpts, { headers: secretHeaders, body: '{}' })).not.toThrow();
    expect(() =>
      verifyPostmarkWebhook(
        { webhookUsername: BASIC_USER, webhookPassword: BASIC_PASS },
        { headers: { authorization: basicAuthHeader(BASIC_USER, BASIC_PASS) }, body: '{}' },
      ),
    ).not.toThrow();
    expect(() => verifyPostmarkWebhook(secretOpts, { headers: {}, body: '{}' })).toThrow(WebhookRejected);
  });
});
