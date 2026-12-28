// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7): Ludy Mail Phase 2 provisioning & hosted-DNS security invariants (#13489).
// Self-contained: imports only vitest and `@ludy/mail` modules under test; covers HTTPS/SSRF enforcement,
// path traversal and CRLF injection refusal, credential redaction, bounded timeouts/response byte caps,
// and hostile DNS string isolation.
import { describe, expect, it, vi } from 'vitest';
import {
  ProvisioningError,
  StalwartMailboxProvisioningAdapter,
  normalizeHostedDomain,
  normalizeMailboxAddress,
  redactProvisioningText,
  validateStalwartAdminUrl,
  verifyHostedMailDnsRecords,
  type DnsRecordReader,
  type StalwartFetchFn,
} from '../../src/index.ts';

const SAMPLE_DKIM_KEY = Buffer.from('ludy-phase2-invariant-rsa-spki-public-key-0001').toString('base64');

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('Phase 2 provisioning & hosted-DNS security invariants', () => {
  it('enforces HTTPS by default, permits local HTTP only on explicit opt-in, and blocks SSRF targets', () => {
    expect(validateStalwartAdminUrl('https://mail-admin.example.com/stalwart/').toString()).toBe(
      'https://mail-admin.example.com/stalwart',
    );

    // Default rejects plain HTTP (including localhost)
    expect(() => validateStalwartAdminUrl('http://mail-admin.example.com')).toThrowError(ProvisioningError);
    expect(() => validateStalwartAdminUrl('http://localhost:8080')).toThrowError(ProvisioningError);

    // Explicit local docker compose opt-in allows localhost / stalwart ONLY
    expect(validateStalwartAdminUrl('http://localhost:8080', { allowInsecureLocalHttp: true }).origin).toBe(
      'http://localhost:8080',
    );
    expect(validateStalwartAdminUrl('http://stalwart:8080', { allowInsecureLocalHttp: true }).origin).toBe(
      'http://stalwart:8080',
    );
    expect(() =>
      validateStalwartAdminUrl('http://evil.example.org:8080', { allowInsecureLocalHttp: true }),
    ).toThrowError(ProvisioningError);
    expect(() =>
      validateStalwartAdminUrl('http://169.254.169.254', { allowInsecureLocalHttp: true }),
    ).toThrowError(ProvisioningError);

    // SSRF & URL smuggling checks (trailing dots, IPv6 link-local, IPv4-mapped IPv6, NAT64, multicast, private)
    for (const blockedUrl of [
      'https://user:pass@mail-admin.example.com',
      'https://mail-admin.example.com?foo=bar',
      'https://mail-admin.example.com//evil.example.org',
      'https://169.254.169.254/latest',
      'https://metadata.google.internal',
      'https://metadata.google.internal.',
      'https://localhost.',
      'https://sub.localhost.',
      'https://[fe81::1]',
      'https://[::ffff:10.0.0.1]',
      'https://[::ffff:0.1.2.3]',
      'https://[::ffff:169.254.169.254]',
      'https://[64:ff9b::169.254.169.254]',
      'https://[ff02::1]',
      'https://224.0.0.1',
      'https://10.0.0.5:8443',
    ]) {
      expect(() => validateStalwartAdminUrl(blockedUrl), blockedUrl).toThrowError(ProvisioningError);
    }

    // Even with allowPrivateHosts: true, metadata, link-local, IPv4-mapped, NAT64, and AWS IMDSv2 remain blocked
    for (const alwaysBlocked of [
      'https://169.254.169.254/latest',
      'https://metadata.google.internal',
      'https://metadata.google.internal.',
      'https://[fe81::1]',
      'https://[::ffff:10.0.0.1]',
      'https://[::ffff:0.1.2.3]',
      'https://[64:ff9b::169.254.169.254]',
      'https://[fd00:ec2::254]',
    ]) {
      expect(
        () => validateStalwartAdminUrl(alwaysBlocked, { allowPrivateHosts: true }),
        alwaysBlocked,
      ).toThrowError(ProvisioningError);
    }

    expect(validateStalwartAdminUrl('https://10.0.0.5:8443', { allowPrivateHosts: true }).origin).toBe(
      'https://10.0.0.5:8443',
    );
    expect(
      () =>
        new StalwartMailboxProvisioningAdapter({
          adminUrl: 'https://mail-admin.example.com',
          auth: { type: 'bearer', token: 'token with space' },
        }),
    ).toThrowError(ProvisioningError);
  });

  it('rejects IP literals, wildcards, reserved TLDs, path traversal, and CRLF before any fetch or DNS call', async () => {
    for (const bad of [
      '',
      '127.0.0.1',
      '192.168.1.10',
      '[::1]',
      '*.example.com',
      'localhost',
      'mail.local',
      'svc.internal',
      'example.com\r\n',
      'example.com/admin',
      '..example.com',
      'a..b.com',
    ]) {
      expect(normalizeHostedDomain(bad), bad).toBeNull();
    }

    for (const badAddr of [
      '../admin@example.com',
      'alice/bob@example.com',
      'alice%2fbob@example.com',
      'alice\r\n@example.com',
      '.alice@example.com',
      'alice.@example.com',
      'a..b@example.com',
      'alice@127.0.0.1',
      'alice@mail.invalid',
      'alice@sub.localhost',
    ]) {
      expect(normalizeMailboxAddress(badAddr), badAddr).toBeNull();
    }

    const fetchMock = vi.fn<StalwartFetchFn>().mockResolvedValue(jsonResponse(200, { data: 'ok' }));
    const adapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'operator-token-xyz' },
      fetch: fetchMock,
    });

    await expect(adapter.suspendMailbox({ address: '../admin@example.com' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(adapter.suspendMailbox({ address: 'user%2f..@example.com' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(adapter.provisionDomain({ domain: 'example.com\r\nX-Test: 1' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await adapter.suspendMailbox({ address: 'an+ops@example.com' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe('https://mail-admin.example.com/api/principal/an%2Bops%40example.com');
    expect(calledInit?.redirect).toBe('manual');

    const readMx = vi.fn<DnsRecordReader['readMx']>(async () => ({ ok: true, records: [] }));
    const readTxt = vi.fn<DnsRecordReader['readTxt']>(async () => ({ ok: true, values: [] }));
    const resolver: DnsRecordReader = { readMx, readTxt };
    const baseExpected = {
      mx: { exchange: 'mail.example.net', priority: 10 },
      dkim: { selector: 'ludy202612', publicKey: SAMPLE_DKIM_KEY },
    };
    for (const bad of ['127.0.0.1', '[::1]', '*.example.com', 'localhost', 'mail.local', 'example.com\r\n']) {
      await expect(verifyHostedMailDnsRecords(bad, baseExpected, resolver)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    await expect(
      verifyHostedMailDnsRecords(
        'example.com',
        { mx: { exchange: 'mail.example.net', priority: 10 }, dkim: { selector: '../evil', publicKey: SAMPLE_DKIM_KEY } },
        resolver,
      ),
    ).rejects.toBeInstanceOf(ProvisioningError);
    expect(readMx).not.toHaveBeenCalled();
    expect(readTxt).not.toHaveBeenCalled();
  });

  it('redacts secrets on HTTP 401/500, stream aborts, and diagnostic text; enforces timeouts, redirect refusal, rate limits, and response caps', async () => {
    const rawDiag = 'Authorization: Bearer secret-token-999 "password": "my-pass-123"\r\nnext';
    const cleanDiag = redactProvisioningText(rawDiag, ['secret-token-999', 'my-pass-123']);
    expect(cleanDiag).not.toContain('secret-token-999');
    expect(cleanDiag).not.toContain('my-pass-123');
    expect(cleanDiag).not.toContain('\r');
    expect(cleanDiag).not.toContain('\n');

    const bearerSecret = 'ultra-secret-operator-bearer-token-9876';
    const mailboxPass = 'mailbox-initial-passphrase-54321';
    const adapter401 = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: bearerSecret },
      fetch: vi
        .fn<StalwartFetchFn>()
        .mockResolvedValue(jsonResponse(401, { error: `Invalid credentials: Bearer ${bearerSecret} and ${mailboxPass}` })),
    });
    let err401: unknown;
    try {
      await adapter401.createMailbox({ domain: 'example.com', localPart: 'alice', initialPassword: mailboxPass });
    } catch (error) {
      err401 = error;
    }
    expect(err401).toBeInstanceOf(ProvisioningError);
    expect((err401 as ProvisioningError).code).toBe('AUTH_FAILED');
    expect((err401 as ProvisioningError).message).not.toContain(bearerSecret);
    expect((err401 as ProvisioningError).message).not.toContain(mailboxPass);

    const basicPass = 'basic-admin-secret-7777';
    const adapter500 = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'basic', username: 'admin', password: basicPass },
      fetch: vi.fn<StalwartFetchFn>().mockResolvedValue(new Response(`Upstream crash leaking ${basicPass}`, { status: 500 })),
    });
    let err500: unknown;
    try {
      await adapter500.provisionDomain({ domain: 'example.com' });
    } catch (error) {
      err500 = error;
    }
    expect(err500).toBeInstanceOf(ProvisioningError);
    expect((err500 as ProvisioningError).code).toBe('UNREACHABLE');
    expect((err500 as ProvisioningError).message).not.toContain(basicPass);

    const timeoutAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'tok-timeout-check' },
      timeoutMs: 250,
      fetch: vi.fn<StalwartFetchFn>().mockRejectedValue(new DOMException('Aborted', 'TimeoutError')),
    });
    await expect(timeoutAdapter.provisionDomain({ domain: 'example.com' })).rejects.toMatchObject({
      code: 'UNREACHABLE',
    });

    const redirectAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'tok-redirect-check' },
      fetch: vi
        .fn<StalwartFetchFn>()
        .mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://evil.example.org' } })),
    });
    await expect(redirectAdapter.provisionDomain({ domain: 'example.com' })).rejects.toMatchObject({
      code: 'UNREACHABLE',
      httpStatus: 302,
    });

    const rateAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'tok-rate-check' },
      fetch: vi
        .fn<StalwartFetchFn>()
        .mockResolvedValue(new Response(null, { status: 429, headers: { 'retry-after': '45' } })),
    });
    await expect(rateAdapter.provisionDomain({ domain: 'example.com' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterMs: 45_000,
    });

    const sizeCapAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'tok-size-check' },
      maxResponseBytes: 1024,
      fetch: vi
        .fn<StalwartFetchFn>()
        .mockResolvedValue(new Response(JSON.stringify({ data: 'x'.repeat(5000) }), { status: 200 })),
    });
    await expect(sizeCapAdapter.provisionDomain({ domain: 'example.com' })).rejects.toMatchObject({
      code: 'UNREACHABLE',
    });

    const streamSecret = 'secret-stream-abort-token-1234';
    const failingStream = new ReadableStream<Uint8Array>({
      pull() {
        throw new DOMException(`Stream aborted while using ${streamSecret}`, 'TimeoutError');
      },
    });
    const streamAbortAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: streamSecret },
      fetch: vi.fn<StalwartFetchFn>().mockResolvedValue(new Response(failingStream, { status: 200 })),
    });
    let streamErr: unknown;
    try {
      await streamAbortAdapter.provisionDomain({ domain: 'example.com' });
    } catch (error) {
      streamErr = error;
    }
    expect(streamErr).toBeInstanceOf(ProvisioningError);
    expect((streamErr as ProvisioningError).code).toBe('UNREACHABLE');
    expect((streamErr as ProvisioningError).message).not.toContain(streamSecret);
  });

  it('never echoes hostile raw DNS TXT strings into verification diagnostics or guidance keys', async () => {
    const hostilePayload = '<script>alert(1)</script> secret_leak_token_xyz';
    const resolver: DnsRecordReader = {
      async readMx() {
        return { ok: false };
      },
      async readTxt(name: string) {
        if (name === 'example.com') return { ok: true, values: [`v=spf1 ${hostilePayload}`] };
        if (name === 'sel1._domainkey.example.com') return { ok: true, values: [`v=DKIM1; p=${hostilePayload}`] };
        return { ok: true, values: [`v=DMARC1; p=${hostilePayload}`] };
      },
    };
    const result = await verifyHostedMailDnsRecords(
      'example.com',
      {
        mx: { exchange: 'mail.example.net', priority: 10 },
        spf: { include: 'spf.example.net' },
        dkim: { selector: 'sel1', publicKey: SAMPLE_DKIM_KEY },
      },
      resolver,
    );
    expect(result.unavailable).toBe(true);
    expect(result.allVerified).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('<script>');
    expect(serialized).not.toContain('secret_leak_token_xyz');
  });
});
