// SPDX-License-Identifier: AGPL-3.0-only
// Unit and security tests for MailboxProvisioningAdapter port, sandbox, external_imap, and stalwart adapters (#13489).
import { describe, expect, it, vi } from 'vitest';
import {
  ExternalImapMailboxProvisioningAdapter,
  ProvisioningError,
  SandboxMailboxProvisioningAdapter,
  StalwartMailboxProvisioningAdapter,
  createMailboxProvisioningAdapter,
  normalizeHostedDomain,
  normalizeMailboxAddress,
  redactProvisioningText,
  validateStalwartAdminUrl,
  type StalwartFetchFn,
} from '../src/index.ts';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('createMailboxProvisioningAdapter factory & validators', () => {
  it('defaults to sandbox adapter and instantiates external_imap and stalwart cleanly', () => {
    expect(createMailboxProvisioningAdapter().provider).toBe('sandbox');
    expect(createMailboxProvisioningAdapter({}).provider).toBe('sandbox');
    expect(createMailboxProvisioningAdapter({ provider: 'external_imap', serverLabel: 'Mailcow' }).provider).toBe(
      'external_imap',
    );
    expect(
      createMailboxProvisioningAdapter({
        provider: 'stalwart',
        adminUrl: 'https://mail-admin.acme.vn',
        auth: { type: 'bearer', token: 'operator-demo-token-value' },
      }).provider,
    ).toBe('stalwart');

    expect(() =>
      createMailboxProvisioningAdapter({ provider: 'unsupported' as 'sandbox' }),
    ).toThrowError(ProvisioningError);
  });

  it('normalizes valid FQDNs and rejects IP literals, wildcards, reserved TLDs, CRLF, and path traversal', () => {
    expect(normalizeHostedDomain('ACME.VN.')).toBe('acme.vn');
    expect(normalizeHostedDomain('côngty.vn')).toBe('xn--cngty-dua.vn');
    expect(normalizeMailboxAddress('An.Nguyen+sales@ACME.VN')).toEqual({
      address: 'an.nguyen+sales@acme.vn',
      localPart: 'an.nguyen+sales',
      domain: 'acme.vn',
    });

    for (const bad of [
      '',
      '127.0.0.1',
      '192.168.1.10',
      '[::1]',
      '*.acme.vn',
      'localhost',
      'mail.local',
      'svc.internal',
      'acme.vn\r\n',
      'acme.vn/admin',
      '..acme.vn',
      'a..b.vn',
    ]) {
      expect(normalizeHostedDomain(bad), bad).toBeNull();
    }

    for (const badAddr of [
      '../admin@acme.vn',
      'alice/bob@acme.vn',
      'alice%2fbob@acme.vn',
      'alice\r\n@acme.vn',
      '.alice@acme.vn',
      'alice.@acme.vn',
      'a..b@acme.vn',
      'alice@127.0.0.1',
      'alice@mail.local',
    ]) {
      expect(normalizeMailboxAddress(badAddr), badAddr).toBeNull();
    }
  });

  it('redacts secrets and authorization schemes from diagnostic text', () => {
    const raw = 'Authorization: Bearer secret-token-999 password=my-pass-123\r\nnext';
    const clean = redactProvisioningText(raw, ['secret-token-999', 'my-pass-123']);
    expect(clean).not.toContain('secret-token-999');
    expect(clean).not.toContain('my-pass-123');
    expect(clean).not.toContain('\r');
    expect(clean).not.toContain('\n');
  });
});

describe('SandboxMailboxProvisioningAdapter', () => {
  it('supports full domain, mailbox, alias, suspend/resume, transfer, and delete lifecycle cleanly', async () => {
    const adapter = new SandboxMailboxProvisioningAdapter();

    expect(await adapter.provisionDomain({ domain: 'ACME.VN' })).toEqual({
      provider: 'sandbox',
      domain: 'acme.vn',
      status: 'provisioned',
      operatorManaged: false,
    });
    expect(await adapter.provisionDomain({ domain: 'acme.vn' })).toMatchObject({ status: 'already_exists' });
    await expect(adapter.provisionDomain({ domain: 'acme.vn', idempotent: false })).rejects.toMatchObject({
      code: 'DOMAIN_ALREADY_EXISTS',
    });

    const created = await adapter.createMailbox({
      domain: 'acme.vn',
      localPart: 'An.Le',
      displayName: 'An Le',
      quotaBytes: 2 * 1024 * 1024 * 1024,
      initialPassword: 'very-secret-initial-password-1234',
    });
    expect(created).toMatchObject({
      provider: 'sandbox',
      address: 'an.le@acme.vn',
      localPart: 'an.le',
      domain: 'acme.vn',
      status: 'active',
      quotaBytes: 2 * 1024 * 1024 * 1024,
      operatorManaged: false,
    });
    expect(JSON.stringify(created)).not.toContain('very-secret-initial-password-1234');

    expect(await adapter.createMailbox({ domain: 'acme.vn', localPart: 'an.le' })).toMatchObject({
      status: 'already_exists',
    });
    await expect(
      adapter.createMailbox({ domain: 'acme.vn', localPart: 'an.le', idempotent: false }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });

    await adapter.createMailbox({ domain: 'acme.vn', localPart: 'manager' });

    expect(await adapter.addAlias({ mailboxAddress: 'an.le@acme.vn', aliasAddress: 'sales@acme.vn' })).toMatchObject({
      status: 'added',
    });
    expect(await adapter.addAlias({ mailboxAddress: 'an.le@acme.vn', aliasAddress: 'sales@acme.vn' })).toMatchObject({
      status: 'already_exists',
    });
    await expect(
      adapter.addAlias({ mailboxAddress: 'manager@acme.vn', aliasAddress: 'sales@acme.vn' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });

    expect(await adapter.removeAlias({ mailboxAddress: 'an.le@acme.vn', aliasAddress: 'sales@acme.vn' })).toMatchObject({
      status: 'removed',
    });
    expect(await adapter.removeAlias({ mailboxAddress: 'an.le@acme.vn', aliasAddress: 'sales@acme.vn' })).toMatchObject({
      status: 'not_present',
    });

    expect(await adapter.suspendMailbox({ address: 'an.le@acme.vn', reason: 'Leave' })).toMatchObject({
      status: 'suspended',
    });
    expect(await adapter.resumeMailbox({ address: 'an.le@acme.vn' })).toMatchObject({ status: 'active' });

    // Resigned employee archive transfer (R3 flow)
    const transferred = await adapter.transferMailbox({
      sourceAddress: 'an.le@acme.vn',
      targetAddress: 'manager@acme.vn',
      mode: 'alias_and_suspend',
    });
    expect(transferred).toEqual({
      provider: 'sandbox',
      sourceAddress: 'an.le@acme.vn',
      targetAddress: 'manager@acme.vn',
      mode: 'alias_and_suspend',
      sourceSuspended: true,
      aliasAdded: true,
      archiveFolderName: 'Archive/an.le',
      operatorManaged: false,
    });
    expect(adapter.getMailbox('an.le@acme.vn')?.status).toBe('suspended');
    expect(adapter.getMailbox('manager@acme.vn')?.aliases).toContain('an.le@acme.vn');

    expect(await adapter.deleteMailbox({ address: 'an.le@acme.vn' })).toMatchObject({ status: 'deleted' });
    expect(await adapter.deleteMailbox({ address: 'an.le@acme.vn' })).toMatchObject({ status: 'not_found' });
    await expect(adapter.deleteMailbox({ address: 'an.le@acme.vn', idempotent: false })).rejects.toMatchObject({
      code: 'MAILBOX_NOT_FOUND',
    });
  });

  it('rejects self-alias, self-transfer, invalid quotas, and control characters', async () => {
    const adapter = new SandboxMailboxProvisioningAdapter();
    await adapter.createMailbox({ domain: 'acme.vn', localPart: 'user1' });

    await expect(
      adapter.addAlias({ mailboxAddress: 'user1@acme.vn', aliasAddress: 'user1@acme.vn' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      adapter.transferMailbox({ sourceAddress: 'user1@acme.vn', targetAddress: 'user1@acme.vn' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      adapter.createMailbox({ domain: 'acme.vn', localPart: 'user2', quotaBytes: 1024 }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      adapter.createMailbox({ domain: 'acme.vn', localPart: 'user2', displayName: 'Bad\r\nName' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('ExternalImapMailboxProvisioningAdapter', () => {
  it('tracks deterministic metadata and returns explicit operatorManaged hints across all lifecycle operations', async () => {
    const adapter = new ExternalImapMailboxProvisioningAdapter({
      serverLabel: 'Mailcow VN',
      imapHost: 'imap.acme.vn',
      smtpHost: 'smtp.acme.vn',
    });

    const dom = await adapter.provisionDomain({ domain: 'acme.vn' });
    expect(dom).toEqual({
      provider: 'external_imap',
      domain: 'acme.vn',
      status: 'provisioned',
      operatorManaged: true,
      operatorActionHint: 'external_imap.provision_domain',
    });

    const m1 = await adapter.createMailbox({
      domain: 'acme.vn',
      localPart: 'staff',
      initialPassword: 'external-temp-secret-1234',
    });
    expect(m1.operatorManaged).toBe(true);
    expect(m1.operatorActionHint).toBe('external_imap.create_mailbox');
    expect(JSON.stringify(m1)).not.toContain('external-temp-secret-1234');

    await adapter.createMailbox({ domain: 'acme.vn', localPart: 'lead' });

    const aliasAdd = await adapter.addAlias({ mailboxAddress: 'staff@acme.vn', aliasAddress: 'info@acme.vn' });
    expect(aliasAdd).toMatchObject({
      status: 'added',
      operatorManaged: true,
      operatorActionHint: 'external_imap.add_alias',
    });

    const aliasRemove = await adapter.removeAlias({ mailboxAddress: 'staff@acme.vn', aliasAddress: 'info@acme.vn' });
    expect(aliasRemove).toMatchObject({
      status: 'removed',
      operatorManaged: true,
      operatorActionHint: 'external_imap.remove_alias',
    });

    expect(await adapter.suspendMailbox({ address: 'staff@acme.vn' })).toMatchObject({
      status: 'suspended',
      operatorManaged: true,
      operatorActionHint: 'external_imap.suspend_mailbox',
    });
    expect(await adapter.resumeMailbox({ address: 'staff@acme.vn' })).toMatchObject({
      status: 'active',
      operatorManaged: true,
      operatorActionHint: 'external_imap.resume_mailbox',
    });

    const transfer = await adapter.transferMailbox({
      sourceAddress: 'staff@acme.vn',
      targetAddress: 'lead@acme.vn',
    });
    expect(transfer).toMatchObject({
      sourceSuspended: true,
      aliasAdded: true,
      archiveFolderName: 'Archive/staff',
      operatorManaged: true,
      operatorActionHint: 'external_imap.transfer_mailbox',
    });

    expect(await adapter.deleteMailbox({ address: 'staff@acme.vn' })).toMatchObject({
      status: 'deleted',
      operatorManaged: true,
      operatorActionHint: 'external_imap.delete_mailbox',
    });
  });

  it('rejects invalid config hosts and unknown mailboxes', async () => {
    expect(() => new ExternalImapMailboxProvisioningAdapter({ imapHost: '127.0.0.1' })).toThrowError(ProvisioningError);
    const adapter = new ExternalImapMailboxProvisioningAdapter();
    await expect(adapter.suspendMailbox({ address: 'missing@acme.vn' })).rejects.toMatchObject({
      code: 'MAILBOX_NOT_FOUND',
    });
  });
});

describe('StalwartMailboxProvisioningAdapter', () => {
  it('enforces HTTPS by default, allows explicit local docker compose HTTP opt-in, and blocks SSRF targets', () => {
    expect(validateStalwartAdminUrl('https://mail-admin.acme.vn/stalwart/').toString()).toBe(
      'https://mail-admin.acme.vn/stalwart',
    );

    // Default rejects plain HTTP (including localhost)
    expect(() => validateStalwartAdminUrl('http://mail-admin.acme.vn')).toThrowError(ProvisioningError);
    expect(() => validateStalwartAdminUrl('http://localhost:8080')).toThrowError(ProvisioningError);

    // Explicit local docker compose opt-in allows localhost / stalwart ONLY
    expect(validateStalwartAdminUrl('http://localhost:8080', { allowInsecureLocalHttp: true }).origin).toBe(
      'http://localhost:8080',
    );
    expect(validateStalwartAdminUrl('http://stalwart:8080', { allowInsecureLocalHttp: true }).origin).toBe(
      'http://stalwart:8080',
    );
    expect(() =>
      validateStalwartAdminUrl('http://evil.com:8080', { allowInsecureLocalHttp: true }),
    ).toThrowError(ProvisioningError);
    expect(() =>
      validateStalwartAdminUrl('http://169.254.169.254', { allowInsecureLocalHttp: true }),
    ).toThrowError(ProvisioningError);

    // SSRF & URL smuggling checks (including trailing-dot, IPv6 link-local, IPv4-mapped IPv6, NAT64, multicast)
    for (const blockedUrl of [
      'https://user:pass@mail-admin.acme.vn',
      'https://mail-admin.acme.vn?foo=bar',
      'https://mail-admin.acme.vn//evil.com',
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

    // Even with allowPrivateHosts: true, cloud metadata, link-local, IPv4-mapped, NAT64, and multicast remain blocked.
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
          adminUrl: 'https://mail-admin.acme.vn',
          auth: { type: 'bearer', token: 'token with space' },
        }),
    ).toThrowError(ProvisioningError);
  });

  it('rejects path traversal and CRLF injection before invoking fetch, and URL-encodes valid segments', async () => {
    const fetchMock = vi.fn<StalwartFetchFn>().mockResolvedValue(jsonResponse(200, { data: 'ok' }));
    const adapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: 'operator-token-xyz' },
      fetch: fetchMock,
    });

    await expect(adapter.suspendMailbox({ address: '../admin@acme.vn' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(adapter.suspendMailbox({ address: 'user%2f..@acme.vn' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(adapter.provisionDomain({ domain: 'acme.vn\r\nX-Test: 1' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await adapter.suspendMailbox({ address: 'an+ops@acme.vn' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe('https://mail-admin.acme.vn/api/principal/an%2Bops%40acme.vn');
    expect(calledInit?.redirect).toBe('manual');
  });

  it('redacts bearer token, basic password, and mailbox initialPassword on HTTP 401/500/400 errors', async () => {
    const bearerSecret = 'ultra-secret-operator-bearer-token-9876';
    const mailboxPass = 'mailbox-initial-passphrase-54321';

    const fetch401 = vi.fn<StalwartFetchFn>().mockResolvedValue(
      jsonResponse(401, { error: `Invalid credentials: Bearer ${bearerSecret} and ${mailboxPass}` }),
    );
    const adapter401 = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: bearerSecret },
      fetch: fetch401,
    });

    let err401: unknown;
    try {
      await adapter401.createMailbox({
        domain: 'acme.vn',
        localPart: 'alice',
        initialPassword: mailboxPass,
      });
    } catch (error) {
      err401 = error;
    }
    expect(err401).toBeInstanceOf(ProvisioningError);
    expect((err401 as ProvisioningError).code).toBe('AUTH_FAILED');
    expect((err401 as ProvisioningError).message).not.toContain(bearerSecret);
    expect((err401 as ProvisioningError).message).not.toContain(mailboxPass);

    const basicPass = 'basic-admin-secret-7777';
    const fetch500 = vi.fn<StalwartFetchFn>().mockResolvedValue(
      new Response(`Upstream crash leaking ${basicPass}`, { status: 500 }),
    );
    const adapter500 = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'basic', username: 'admin', password: basicPass },
      fetch: fetch500,
    });

    let err500: unknown;
    try {
      await adapter500.provisionDomain({ domain: 'acme.vn' });
    } catch (error) {
      err500 = error;
    }
    expect(err500).toBeInstanceOf(ProvisioningError);
    expect((err500 as ProvisioningError).code).toBe('UNREACHABLE');
    expect((err500 as ProvisioningError).message).not.toContain(basicPass);
  });

  it('handles timeouts, redirects, rate limits, and response body byte caps', async () => {
    const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const timeoutAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: 'tok-timeout-check' },
      timeoutMs: 250,
      fetch: vi.fn<StalwartFetchFn>().mockRejectedValue(timeoutErr),
    });
    await expect(timeoutAdapter.provisionDomain({ domain: 'acme.vn' })).rejects.toMatchObject({
      code: 'UNREACHABLE',
    });

    const redirectAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: 'tok-redirect-check' },
      fetch: vi.fn<StalwartFetchFn>().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://evil.com' } })),
    });
    await expect(redirectAdapter.provisionDomain({ domain: 'acme.vn' })).rejects.toMatchObject({
      code: 'UNREACHABLE',
      httpStatus: 302,
    });

    const rateAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: 'tok-rate-check' },
      fetch: vi.fn<StalwartFetchFn>().mockResolvedValue(new Response(null, { status: 429, headers: { 'retry-after': '45' } })),
    });
    await expect(rateAdapter.provisionDomain({ domain: 'acme.vn' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterMs: 45_000,
    });

    const hugePayload = JSON.stringify({ data: 'x'.repeat(5000) });
    const sizeCapAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: 'tok-size-check' },
      maxResponseBytes: 1024,
      fetch: vi.fn<StalwartFetchFn>().mockResolvedValue(new Response(hugePayload, { status: 200 })),
    });
    await expect(sizeCapAdapter.provisionDomain({ domain: 'acme.vn' })).rejects.toMatchObject({
      code: 'UNREACHABLE',
    });

    // Mid-body stream abort/timeout wraps cleanly into redacted ProvisioningError('UNREACHABLE', ...)
    const streamSecret = 'secret-stream-abort-token-1234';
    const failingStream = new ReadableStream<Uint8Array>({
      pull() {
        throw new DOMException(`Stream aborted while using ${streamSecret}`, 'TimeoutError');
      },
    });
    const streamAbortAdapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: streamSecret },
      fetch: vi.fn<StalwartFetchFn>().mockResolvedValue(new Response(failingStream, { status: 200 })),
    });
    let streamErr: unknown;
    try {
      await streamAbortAdapter.provisionDomain({ domain: 'acme.vn' });
    } catch (error) {
      streamErr = error;
    }
    expect(streamErr).toBeInstanceOf(ProvisioningError);
    expect((streamErr as ProvisioningError).code).toBe('UNREACHABLE');
    expect((streamErr as ProvisioningError).message).not.toContain(streamSecret);
  });

  it('handles idempotent 409 conflicts and distinguishes mailbox/alias ownership on 409', async () => {
    const fetchMock = vi
      .fn<StalwartFetchFn>()
      // 1. provisionDomain 409 idempotent -> already_exists
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      // 2. provisionDomain 409 non-idempotent -> DOMAIN_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      // 3. createMailbox 409 idempotent + GET confirms existing individual principal -> already_exists with real id
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { id: 'mbx-99', type: 'individual', name: 'alice@acme.vn' } }))
      // 4. createMailbox 409 idempotent + GET returns 404 (owned as alias on another mailbox) -> MAILBOX_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      .mockResolvedValueOnce(jsonResponse(404, {}))
      // 5. createMailbox 409 non-idempotent -> MAILBOX_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      // 6. addAlias 409 + GET principal shows alias already owned by same mailbox -> already_exists
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { emails: ['alice@acme.vn', 'sales@acme.vn'] } }))
      // 7. addAlias 409 + GET principal does NOT have alias (owned by another mailbox) -> MAILBOX_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { emails: ['alice@acme.vn'] } }));

    const adapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: 'tok-conflict-check' },
      fetch: fetchMock,
    });

    expect(await adapter.provisionDomain({ domain: 'acme.vn' })).toMatchObject({ status: 'already_exists' });
    await expect(adapter.provisionDomain({ domain: 'acme.vn', idempotent: false })).rejects.toMatchObject({
      code: 'DOMAIN_ALREADY_EXISTS',
    });
    expect(await adapter.createMailbox({ domain: 'acme.vn', localPart: 'alice' })).toMatchObject({
      status: 'already_exists',
      externalId: 'mbx-99',
    });
    await expect(adapter.createMailbox({ domain: 'acme.vn', localPart: 'sales' })).rejects.toMatchObject({
      code: 'MAILBOX_ALREADY_EXISTS',
    });
    await expect(
      adapter.createMailbox({ domain: 'acme.vn', localPart: 'alice', idempotent: false }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });

    expect(await adapter.addAlias({ mailboxAddress: 'alice@acme.vn', aliasAddress: 'sales@acme.vn' })).toMatchObject({
      status: 'already_exists',
    });
    await expect(
      adapter.addAlias({ mailboxAddress: 'alice@acme.vn', aliasAddress: 'billing@acme.vn' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });
  });

  it('executes full transferMailbox, resumeMailbox, removeAlias, and deleteMailbox flows against Stalwart API', async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchMock = vi.fn<StalwartFetchFn>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (method === 'GET' && url.endsWith('/resigned%40acme.vn')) {
        return jsonResponse(200, { data: { name: 'resigned@acme.vn', emails: ['resigned@acme.vn'] } });
      }
      if (method === 'GET' && url.endsWith('/manager%40acme.vn')) {
        return jsonResponse(200, { data: { name: 'manager@acme.vn', emails: ['manager@acme.vn'] } });
      }
      if (method === 'DELETE' && url.endsWith('/gone%40acme.vn')) {
        return jsonResponse(404, {});
      }
      return jsonResponse(200, { data: 42 });
    });

    const adapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.acme.vn',
      auth: { type: 'bearer', token: 'tok-transfer-check' },
      fetch: fetchMock,
    });

    const transfer = await adapter.transferMailbox({
      sourceAddress: 'resigned@acme.vn',
      targetAddress: 'manager@acme.vn',
      mode: 'alias_and_suspend',
    });
    expect(transfer).toEqual({
      provider: 'stalwart',
      sourceAddress: 'resigned@acme.vn',
      targetAddress: 'manager@acme.vn',
      mode: 'alias_and_suspend',
      sourceSuspended: true,
      aliasAdded: true,
      archiveFolderName: 'Archive/resigned',
      operatorManaged: false,
    });

    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /api/principal/resigned%40acme.vn',
      'GET /api/principal/manager%40acme.vn',
      'PATCH /api/principal/resigned%40acme.vn',
      'PATCH /api/principal/resigned%40acme.vn',
      'PATCH /api/principal/manager%40acme.vn',
    ]);

    expect(await adapter.resumeMailbox({ address: 'manager@acme.vn' })).toMatchObject({ status: 'active' });
    expect(await adapter.removeAlias({ mailboxAddress: 'manager@acme.vn', aliasAddress: 'resigned@acme.vn' })).toMatchObject({
      status: 'removed',
    });
    expect(await adapter.deleteMailbox({ address: 'resigned@acme.vn' })).toMatchObject({ status: 'deleted' });
    expect(await adapter.deleteMailbox({ address: 'gone@acme.vn' })).toMatchObject({ status: 'not_found' });
  });
});
