// SPDX-License-Identifier: AGPL-3.0-only
// Product lifecycle unit tests for MailboxProvisioningAdapter port, sandbox, external_imap, and stalwart adapters (#13489).
// Security invariants (HTTPS/SSRF, path traversal, credential redaction, DNS input rejection) live in
// `packages/mail/test/invariant/provisioning-security.test.ts`.
// Uses synthetic example.com/example.org/example.net domains for PII scan compliance.
import { describe, expect, it, vi } from 'vitest';
import {
  ExternalImapMailboxProvisioningAdapter,
  ProvisioningError,
  STALWART_MAILBOX_DEFAULT_ROLES,
  STALWART_SUSPEND_PERMISSIONS,
  SandboxMailboxProvisioningAdapter,
  StalwartMailboxProvisioningAdapter,
  createMailboxProvisioningAdapter,
  normalizeHostedDomain,
  normalizeMailboxAddress,
  normalizeSpfIncludeDomain,
  type StalwartFetchFn,
} from '../src/index.ts';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('createMailboxProvisioningAdapter factory & normalization', () => {
  it('defaults to sandbox adapter and instantiates external_imap and stalwart cleanly', () => {
    expect(createMailboxProvisioningAdapter().provider).toBe('sandbox');
    expect(createMailboxProvisioningAdapter({}).provider).toBe('sandbox');
    expect(createMailboxProvisioningAdapter({ provider: 'external_imap', serverLabel: 'Mailcow' }).provider).toBe(
      'external_imap',
    );
    expect(
      createMailboxProvisioningAdapter({
        provider: 'stalwart',
        adminUrl: 'https://mail-admin.example.com',
        auth: { type: 'bearer', token: 'operator-demo-token-value' },
      }).provider,
    ).toBe('stalwart');

    expect(() =>
      createMailboxProvisioningAdapter({ provider: 'unsupported' as 'sandbox' }),
    ).toThrowError(ProvisioningError);
  });

  it('normalizes valid FQDNs, IDNA domains, SPF includes with underscores, and mailbox addresses', () => {
    expect(normalizeHostedDomain('EXAMPLE.COM.')).toBe('example.com');
    expect(normalizeHostedDomain('côngty.vn')).toBe('xn--cngty-6ta.vn');
    expect(normalizeSpfIncludeDomain('_spf.google.com.')).toBe('_spf.google.com');
    expect(normalizeMailboxAddress('An.Nguyen+sales@EXAMPLE.COM')).toEqual({
      address: 'an.nguyen+sales@example.com',
      localPart: 'an.nguyen+sales',
      domain: 'example.com',
    });
  });
});

describe('SandboxMailboxProvisioningAdapter', () => {
  it('supports full domain, mailbox, alias, suspend/resume, transfer, and delete lifecycle cleanly', async () => {
    const adapter = new SandboxMailboxProvisioningAdapter();

    expect(await adapter.provisionDomain({ domain: 'EXAMPLE.COM' })).toEqual({
      provider: 'sandbox',
      domain: 'example.com',
      status: 'provisioned',
      operatorManaged: false,
    });
    expect(await adapter.provisionDomain({ domain: 'example.com' })).toMatchObject({ status: 'already_exists' });
    await expect(adapter.provisionDomain({ domain: 'example.com', idempotent: false })).rejects.toMatchObject({
      code: 'DOMAIN_ALREADY_EXISTS',
    });

    const created = await adapter.createMailbox({
      domain: 'example.com',
      localPart: 'An.Le',
      displayName: 'An Le',
      quotaBytes: 2 * 1024 * 1024 * 1024,
      initialPassword: 'very-secret-initial-password-1234',
    });
    expect(created).toMatchObject({
      provider: 'sandbox',
      address: 'an.le@example.com',
      localPart: 'an.le',
      domain: 'example.com',
      status: 'active',
      quotaBytes: 2 * 1024 * 1024 * 1024,
      operatorManaged: false,
    });
    expect(JSON.stringify(created)).not.toContain('very-secret-initial-password-1234');

    expect(await adapter.createMailbox({ domain: 'example.com', localPart: 'an.le' })).toMatchObject({
      status: 'already_exists',
    });
    await expect(
      adapter.createMailbox({ domain: 'example.com', localPart: 'an.le', idempotent: false }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });

    await adapter.createMailbox({ domain: 'example.com', localPart: 'manager' });

    expect(
      await adapter.addAlias({ mailboxAddress: 'an.le@example.com', aliasAddress: 'sales@example.com' }),
    ).toMatchObject({ status: 'added' });
    expect(
      await adapter.addAlias({ mailboxAddress: 'an.le@example.com', aliasAddress: 'sales@example.com' }),
    ).toMatchObject({ status: 'already_exists' });
    await expect(
      adapter.addAlias({ mailboxAddress: 'manager@example.com', aliasAddress: 'sales@example.com' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });

    expect(
      await adapter.removeAlias({ mailboxAddress: 'an.le@example.com', aliasAddress: 'sales@example.com' }),
    ).toMatchObject({ status: 'removed' });
    expect(
      await adapter.removeAlias({ mailboxAddress: 'an.le@example.com', aliasAddress: 'sales@example.com' }),
    ).toMatchObject({ status: 'not_present' });

    expect(await adapter.suspendMailbox({ address: 'an.le@example.com', reason: 'Leave' })).toMatchObject({
      status: 'suspended',
    });
    expect(await adapter.resumeMailbox({ address: 'an.le@example.com' })).toMatchObject({ status: 'active' });

    // Resigned employee archive transfer (R3 flow)
    const transferred = await adapter.transferMailbox({
      sourceAddress: 'an.le@example.com',
      targetAddress: 'manager@example.com',
      mode: 'alias_and_suspend',
    });
    expect(transferred).toEqual({
      provider: 'sandbox',
      sourceAddress: 'an.le@example.com',
      targetAddress: 'manager@example.com',
      mode: 'alias_and_suspend',
      sourceSuspended: true,
      aliasAdded: true,
      archiveFolderName: 'Archive/an.le',
      operatorManaged: false,
    });
    expect(adapter.getMailbox('an.le@example.com')?.status).toBe('suspended');
    expect(adapter.getMailbox('manager@example.com')?.aliases).toContain('an.le@example.com');

    expect(await adapter.deleteMailbox({ address: 'an.le@example.com' })).toMatchObject({ status: 'deleted' });
    expect(await adapter.deleteMailbox({ address: 'an.le@example.com' })).toMatchObject({ status: 'not_found' });
    await expect(adapter.deleteMailbox({ address: 'an.le@example.com', idempotent: false })).rejects.toMatchObject({
      code: 'MAILBOX_NOT_FOUND',
    });
  });

  it('rejects self-alias, self-transfer, invalid quotas, control characters, and combined addresses over 254 chars', async () => {
    const adapter = new SandboxMailboxProvisioningAdapter();
    await adapter.createMailbox({ domain: 'example.com', localPart: 'user1' });

    await expect(
      adapter.addAlias({ mailboxAddress: 'user1@example.com', aliasAddress: 'user1@example.com' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      adapter.transferMailbox({ sourceAddress: 'user1@example.com', targetAddress: 'user1@example.com' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      adapter.createMailbox({ domain: 'example.com', localPart: 'user2', quotaBytes: 1024 }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      adapter.createMailbox({ domain: 'example.com', localPart: 'user2', displayName: 'Bad\r\nName' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    // 191-char domain + 1 '@' + 64-char localPart = 256 chars (> 254 RFC 5321 limit)
    const longDomain = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(59)}.com`;
    const longLocal = 'u'.repeat(64);
    await expect(adapter.createMailbox({ domain: longDomain, localPart: longLocal })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });
});

describe('ExternalImapMailboxProvisioningAdapter', () => {
  it('tracks deterministic metadata and returns explicit operatorManaged hints across all lifecycle operations', async () => {
    const adapter = new ExternalImapMailboxProvisioningAdapter({
      serverLabel: 'Mailcow VN',
      imapHost: 'imap.example.com',
      smtpHost: 'smtp.example.com',
    });

    const dom = await adapter.provisionDomain({ domain: 'example.com' });
    expect(dom).toEqual({
      provider: 'external_imap',
      domain: 'example.com',
      status: 'provisioned',
      operatorManaged: true,
      operatorActionHint: 'external_imap.provision_domain',
    });

    const m1 = await adapter.createMailbox({
      domain: 'example.com',
      localPart: 'staff',
      initialPassword: 'external-temp-secret-1234',
    });
    expect(m1.operatorManaged).toBe(true);
    expect(m1.operatorActionHint).toBe('external_imap.create_mailbox');
    expect(JSON.stringify(m1)).not.toContain('external-temp-secret-1234');

    await adapter.createMailbox({ domain: 'example.com', localPart: 'lead' });

    const aliasAdd = await adapter.addAlias({
      mailboxAddress: 'staff@example.com',
      aliasAddress: 'info@example.com',
    });
    expect(aliasAdd).toMatchObject({
      status: 'added',
      operatorManaged: true,
      operatorActionHint: 'external_imap.add_alias',
    });

    const aliasRemove = await adapter.removeAlias({
      mailboxAddress: 'staff@example.com',
      aliasAddress: 'info@example.com',
    });
    expect(aliasRemove).toMatchObject({
      status: 'removed',
      operatorManaged: true,
      operatorActionHint: 'external_imap.remove_alias',
    });

    expect(await adapter.suspendMailbox({ address: 'staff@example.com' })).toMatchObject({
      status: 'suspended',
      operatorManaged: true,
      operatorActionHint: 'external_imap.suspend_mailbox',
    });
    expect(await adapter.resumeMailbox({ address: 'staff@example.com' })).toMatchObject({
      status: 'active',
      operatorManaged: true,
      operatorActionHint: 'external_imap.resume_mailbox',
    });

    const transfer = await adapter.transferMailbox({
      sourceAddress: 'staff@example.com',
      targetAddress: 'lead@example.com',
    });
    expect(transfer).toMatchObject({
      sourceSuspended: true,
      aliasAdded: true,
      archiveFolderName: 'Archive/staff',
      operatorManaged: true,
      operatorActionHint: 'external_imap.transfer_mailbox',
    });

    expect(await adapter.deleteMailbox({ address: 'staff@example.com' })).toMatchObject({
      status: 'deleted',
      operatorManaged: true,
      operatorActionHint: 'external_imap.delete_mailbox',
    });
  });

  it('rejects invalid config hosts and unknown mailboxes', async () => {
    expect(() => new ExternalImapMailboxProvisioningAdapter({ imapHost: '127.0.0.1' })).toThrowError(ProvisioningError);
    const adapter = new ExternalImapMailboxProvisioningAdapter();
    await expect(adapter.suspendMailbox({ address: 'missing@example.com' })).rejects.toMatchObject({
      code: 'MAILBOX_NOT_FOUND',
    });
  });
});

describe('StalwartMailboxProvisioningAdapter lifecycle', () => {
  it('handles idempotent 409 conflicts and distinguishes mailbox/alias ownership on 409', async () => {
    const fetchMock = vi
      .fn<StalwartFetchFn>()
      // 1. provisionDomain 409 idempotent -> already_exists
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      // 2. provisionDomain 409 non-idempotent -> DOMAIN_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      // 3. createMailbox 409 idempotent + GET confirms existing individual principal -> already_exists with real id
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { id: 'mbx-99', type: 'individual', name: 'alice@example.com' } }))
      // 4. createMailbox 409 idempotent + GET resolves to another principal holding address as alias -> MAILBOX_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          data: { id: 'mbx-other', type: 'individual', name: 'owner@example.com', emails: ['owner@example.com', 'sales@example.com'] },
        }),
      )
      // 5. createMailbox 409 non-idempotent -> MAILBOX_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      // 6. addAlias 409 + GET principal shows alias already owned by same mailbox -> already_exists
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { emails: ['alice@example.com', 'sales@example.com'] } }))
      // 7. addAlias 409 + GET principal does NOT have alias (owned by another mailbox) -> MAILBOX_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(409, { error: 'conflict' }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { emails: ['alice@example.com'] } }));

    const adapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'tok-conflict-check' },
      fetch: fetchMock,
    });

    expect(await adapter.provisionDomain({ domain: 'example.com' })).toMatchObject({ status: 'already_exists' });
    await expect(adapter.provisionDomain({ domain: 'example.com', idempotent: false })).rejects.toMatchObject({
      code: 'DOMAIN_ALREADY_EXISTS',
    });
    expect(await adapter.createMailbox({ domain: 'example.com', localPart: 'alice' })).toMatchObject({
      status: 'already_exists',
      externalId: 'mbx-99',
    });
    await expect(adapter.createMailbox({ domain: 'example.com', localPart: 'sales' })).rejects.toMatchObject({
      code: 'MAILBOX_ALREADY_EXISTS',
    });
    await expect(
      adapter.createMailbox({ domain: 'example.com', localPart: 'alice', idempotent: false }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });

    expect(
      await adapter.addAlias({ mailboxAddress: 'alice@example.com', aliasAddress: 'sales@example.com' }),
    ).toMatchObject({ status: 'already_exists' });
    await expect(
      adapter.addAlias({ mailboxAddress: 'alice@example.com', aliasAddress: 'billing@example.com' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });
  });

  it('uses Stalwart disabledPermissions for suspend/resume, executes transferMailbox, and rejects archive_copy', async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchMock = vi.fn<StalwartFetchFn>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (method === 'GET' && url.endsWith('/resigned%40example.com')) {
        return jsonResponse(200, { data: { name: 'resigned@example.com', emails: ['resigned@example.com'] } });
      }
      if (method === 'GET' && url.endsWith('/manager%40example.com')) {
        return jsonResponse(200, { data: { name: 'manager@example.com', emails: ['manager@example.com'] } });
      }
      if (method === 'DELETE' && url.endsWith('/gone%40example.com')) {
        return jsonResponse(404, {});
      }
      return jsonResponse(200, { data: 42 });
    });

    const adapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'tok-transfer-check' },
      fetch: fetchMock,
    });

    // Verify createMailbox assigns default Stalwart `user` role so mailbox can authenticate and send/receive
    const created = await adapter.createMailbox({
      domain: 'example.com',
      localPart: 'newuser',
      displayName: 'New User',
      initialPassword: 'initial-password-demo-123',
    });
    expect(created).toMatchObject({ status: 'active', address: 'newuser@example.com', externalId: '42' });
    expect(calls[0]?.body).toMatchObject({
      type: 'individual',
      name: 'newuser@example.com',
      emails: ['newuser@example.com'],
      roles: [...STALWART_MAILBOX_DEFAULT_ROLES],
    });
    calls.length = 0;

    // Fail closed when archive_copy or reassign_owner is requested on Stalwart Admin API
    await expect(
      adapter.transferMailbox({
        sourceAddress: 'resigned@example.com',
        targetAddress: 'manager@example.com',
        mode: 'archive_copy',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      adapter.transferMailbox({
        sourceAddress: 'resigned@example.com',
        targetAddress: 'manager@example.com',
        mode: 'reassign_owner',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(calls).toHaveLength(0);

    const transfer = await adapter.transferMailbox({
      sourceAddress: 'resigned@example.com',
      targetAddress: 'manager@example.com',
      mode: 'alias_and_suspend',
    });
    expect(transfer).toEqual({
      provider: 'stalwart',
      sourceAddress: 'resigned@example.com',
      targetAddress: 'manager@example.com',
      mode: 'alias_and_suspend',
      sourceSuspended: true,
      aliasAdded: true,
      archiveFolderName: 'Archive/resigned',
      operatorManaged: false,
    });

    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /api/principal/resigned%40example.com',
      'GET /api/principal/manager%40example.com',
      'PATCH /api/principal/resigned%40example.com',
      'PATCH /api/principal/resigned%40example.com',
      'PATCH /api/principal/manager%40example.com',
    ]);
    // Verify suspend uses Stalwart disabledPermissions addItem
    expect(calls[2]?.body).toEqual(
      STALWART_SUSPEND_PERMISSIONS.map((value) => ({ action: 'addItem', field: 'disabledPermissions', value })),
    );

    expect(await adapter.resumeMailbox({ address: 'manager@example.com' })).toMatchObject({ status: 'active' });
    expect(calls[5]?.body).toEqual(
      STALWART_SUSPEND_PERMISSIONS.map((value) => ({ action: 'removeItem', field: 'disabledPermissions', value })),
    );

    expect(
      await adapter.removeAlias({ mailboxAddress: 'manager@example.com', aliasAddress: 'resigned@example.com' }),
    ).toMatchObject({ status: 'removed' });
    expect(await adapter.deleteMailbox({ address: 'resigned@example.com' })).toMatchObject({ status: 'deleted' });
    expect(await adapter.deleteMailbox({ address: 'gone@example.com' })).toMatchObject({ status: 'not_found' });
  });

  it('normalizes Stalwart HTTP 200 JSON error responses (fieldAlreadyExists, notFound, unauthorized, internalError)', async () => {
    const secretToken = 'operator-token-http200-error-check';
    const fetchMock = vi
      .fn<StalwartFetchFn>()
      // 1. HTTP 200 { error: 'fieldAlreadyExists' } on non-idempotent createMailbox -> MAILBOX_ALREADY_EXISTS
      .mockResolvedValueOnce(jsonResponse(200, { error: 'fieldAlreadyExists', item: 'emails' }))
      // 2. HTTP 200 { error: 'fieldAlreadyExists' } on idempotent provisionDomain -> already_exists
      .mockResolvedValueOnce(jsonResponse(200, { error: 'fieldAlreadyExists' }))
      // 3. HTTP 200 { error: 'notFound' } on suspendMailbox -> MAILBOX_NOT_FOUND
      .mockResolvedValueOnce(jsonResponse(200, { error: 'notFound' }))
      // 4. HTTP 200 { error: 'notFound' } on idempotent deleteMailbox -> not_found
      .mockResolvedValueOnce(jsonResponse(200, { error: 'notFound' }))
      // 5. HTTP 200 { error: 'unauthorized' } -> AUTH_FAILED (secret redacted)
      .mockResolvedValueOnce(jsonResponse(200, { error: 'unauthorized', details: `Bad token ${secretToken}` }))
      // 6. HTTP 200 { error: 'internalError' } -> UNREACHABLE
      .mockResolvedValueOnce(jsonResponse(200, { error: 'internalError' }));

    const adapter = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: secretToken },
      fetch: fetchMock,
    });

    await expect(
      adapter.createMailbox({ domain: 'example.com', localPart: 'dup', idempotent: false }),
    ).rejects.toMatchObject({ code: 'MAILBOX_ALREADY_EXISTS' });
    expect(await adapter.provisionDomain({ domain: 'example.com' })).toMatchObject({ status: 'already_exists' });
    await expect(adapter.suspendMailbox({ address: 'missing@example.com' })).rejects.toMatchObject({
      code: 'MAILBOX_NOT_FOUND',
    });
    expect(await adapter.deleteMailbox({ address: 'missing@example.com' })).toMatchObject({ status: 'not_found' });

    let authErr: unknown;
    try {
      await adapter.provisionDomain({ domain: 'example.com' });
    } catch (error) {
      authErr = error;
    }
    expect(authErr).toBeInstanceOf(ProvisioningError);
    expect((authErr as ProvisioningError).code).toBe('AUTH_FAILED');
    expect((authErr as ProvisioningError).message).not.toContain(secretToken);

    await expect(adapter.provisionDomain({ domain: 'example.com' })).rejects.toMatchObject({ code: 'UNREACHABLE' });
  });

  it('rotates credentials cleanly across sandbox, external_imap, and Stalwart while redacting secrets', async () => {
    const sandbox = new SandboxMailboxProvisioningAdapter();
    await sandbox.createMailbox({ domain: 'example.com', localPart: 'ops', displayName: 'Ops' });
    const rotatedSandbox = await sandbox.rotatePassword({
      address: 'ops@example.com',
      newPassword: 'SandboxRotatedPassword-1234',
      reason: 'Member offboarded',
    });
    expect(rotatedSandbox).toEqual({
      provider: 'sandbox',
      address: 'ops@example.com',
      status: 'rotated',
      operatorManaged: false,
    });
    expect(sandbox.getMailbox('ops@example.com')?.passwordRotationCount).toBe(1);
    await expect(
      sandbox.rotatePassword({ address: 'missing@example.com', newPassword: 'SandboxRotatedPassword-1234' }),
    ).rejects.toMatchObject({ code: 'MAILBOX_NOT_FOUND' });

    const external = new ExternalImapMailboxProvisioningAdapter();
    await external.createMailbox({ domain: 'example.com', localPart: 'ops' });
    expect(
      await external.rotatePassword({
        address: 'ops@example.com',
        newPassword: 'ExternalRotatedPassword-1234',
      }),
    ).toEqual({
      provider: 'external_imap',
      address: 'ops@example.com',
      status: 'rotated',
      operatorManaged: true,
      operatorActionHint: 'external_imap.rotate_password',
    });

    const patchCalls: Array<{ method: string; path: string; body: unknown }> = [];
    const rotatedFixture = 'rotated-test-pass-fixture';
    const fetchMock = vi.fn<StalwartFetchFn>(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      patchCalls.push({ method: init?.method ?? 'GET', path: url.pathname, body });
      if (url.pathname.endsWith('missing%40example.com')) {
        return jsonResponse(404, { error: 'notFound' });
      }
      if (url.pathname.endsWith('fail%40example.com')) {
        return jsonResponse(500, { error: 'internalError', details: `leaked ${rotatedFixture}` });
      }
      return jsonResponse(200, { ok: true });
    });

    const stalwart = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'operator-token-rotate-test' },
      fetch: fetchMock,
    });

    const res = await stalwart.rotatePassword({
      address: 'ops@example.com',
      newPassword: rotatedFixture,
      reason: 'Member offboarded',
    });
    expect(res).toEqual({
      provider: 'stalwart',
      address: 'ops@example.com',
      status: 'rotated',
      operatorManaged: false,
    });
    expect(patchCalls[0]).toEqual({
      method: 'PATCH',
      path: '/api/principal/ops%40example.com',
      body: [{ action: 'set', field: 'secrets', value: [rotatedFixture] }],
    });

    await expect(
      stalwart.rotatePassword({ address: 'missing@example.com', newPassword: rotatedFixture }),
    ).rejects.toMatchObject({ code: 'MAILBOX_NOT_FOUND' });

    let err: unknown;
    try {
      await stalwart.rotatePassword({ address: 'fail@example.com', newPassword: rotatedFixture });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(ProvisioningError);
    expect((err as ProvisioningError).code).toBe('UNREACHABLE');
    expect((err as ProvisioningError).message).not.toContain(rotatedFixture);
  });

  it('Stalwart rollbackTransfer removes newly added target alias, restores source principal email, and resumes source', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const principals = new Map<string, { emails: string[]; disabledPermissions: string[] }>([
      ['an@example.com', { emails: ['an@example.com'], disabledPermissions: [] }],
      ['mgr@example.com', { emails: ['mgr@example.com'], disabledPermissions: [] }],
    ]);
    const fetchMock = vi.fn<StalwartFetchFn>(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path: url.pathname, body });
      const addr = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const principal = principals.get(addr);
      if (!principal) return jsonResponse(404, { error: 'notFound' });
      if (method === 'GET') {
        return jsonResponse(200, { data: { name: addr, emails: [...principal.emails] } });
      }
      if (method === 'PATCH' && Array.isArray(body)) {
        for (const op of body as Array<{ action: string; field: string; value: string }>) {
          if (op.field === 'emails' && op.action === 'removeItem') {
            principal.emails = principal.emails.filter((e) => e !== op.value);
          } else if (op.field === 'emails' && op.action === 'addItem') {
            if (!principal.emails.includes(op.value)) principal.emails.push(op.value);
          } else if (op.field === 'disabledPermissions' && op.action === 'addItem') {
            if (!principal.disabledPermissions.includes(op.value)) principal.disabledPermissions.push(op.value);
          } else if (op.field === 'disabledPermissions' && op.action === 'removeItem') {
            principal.disabledPermissions = principal.disabledPermissions.filter((p) => p !== op.value);
          }
        }
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(200, { ok: true });
    });

    const stalwart = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'operator-token-rollback-test' },
      fetch: fetchMock,
    });

    await stalwart.transferMailbox({
      sourceAddress: 'an@example.com',
      targetAddress: 'mgr@example.com',
      mode: 'alias_and_suspend',
      suspendSource: true,
      addSourceAsAlias: true,
    });
    expect(principals.get('an@example.com')?.emails).toEqual([]);
    expect(principals.get('mgr@example.com')?.emails).toEqual(['mgr@example.com', 'an@example.com']);
    expect(principals.get('an@example.com')?.disabledPermissions.length).toBeGreaterThan(0);

    await stalwart.rollbackTransfer({
      sourceAddress: 'an@example.com',
      targetAddress: 'mgr@example.com',
      removeAlias: true,
      restoreSourceEmail: true,
      resumeSource: true,
    });
    expect(principals.get('an@example.com')?.emails).toEqual(['an@example.com']);
    expect(principals.get('mgr@example.com')?.emails).toEqual(['mgr@example.com']);
    expect(principals.get('an@example.com')?.disabledPermissions).toEqual([]);

    // Skipping alias removal preserves an existing alias on target.
    principals.get('mgr@example.com')!.emails.push('an@example.com');
    await stalwart.rollbackTransfer({
      sourceAddress: 'an@example.com',
      targetAddress: 'mgr@example.com',
      removeAlias: false,
      restoreSourceEmail: false,
      resumeSource: false,
    });
    expect(principals.get('mgr@example.com')?.emails).toContain('an@example.com');
    expect(calls.length).toBeGreaterThan(4);
  });

  it('Stalwart transferMailbox resumes source and restores source email if addAlias fails upstream', async () => {
    const principals = new Map<string, { emails: string[]; disabledPermissions: string[] }>([
      ['an@example.com', { emails: ['an@example.com'], disabledPermissions: [] }],
      ['mgr@example.com', { emails: ['mgr@example.com'], disabledPermissions: [] }],
    ]);
    const fetchMock = vi.fn<StalwartFetchFn>(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      const addr = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const principal = principals.get(addr);
      if (!principal) return jsonResponse(404, { error: 'notFound' });
      if (method === 'GET') {
        return jsonResponse(200, {
          data: { name: addr, emails: [...principal.emails], disabledPermissions: [...principal.disabledPermissions] },
        });
      }
      if (method === 'PATCH' && addr === 'mgr@example.com') {
        // Simulate upstream failure when attaching alias to target.
        return jsonResponse(500, { error: 'internalError' });
      }
      if (method === 'PATCH' && Array.isArray(body)) {
        for (const op of body as Array<{ action: string; field: string; value: string }>) {
          if (op.field === 'emails' && op.action === 'removeItem') {
            principal.emails = principal.emails.filter((e) => e !== op.value);
          } else if (op.field === 'emails' && op.action === 'addItem') {
            if (!principal.emails.includes(op.value)) principal.emails.push(op.value);
          } else if (op.field === 'disabledPermissions' && op.action === 'addItem') {
            if (!principal.disabledPermissions.includes(op.value)) principal.disabledPermissions.push(op.value);
          } else if (op.field === 'disabledPermissions' && op.action === 'removeItem') {
            principal.disabledPermissions = principal.disabledPermissions.filter((p) => p !== op.value);
          }
        }
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(200, { ok: true });
    });

    const stalwart = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'operator-token-upstream-fail-test' },
      fetch: fetchMock,
    });

    await expect(
      stalwart.transferMailbox({
        sourceAddress: 'an@example.com',
        targetAddress: 'mgr@example.com',
        mode: 'alias_and_suspend',
        suspendSource: true,
        addSourceAsAlias: true,
      }),
    ).rejects.toMatchObject({ code: 'UNREACHABLE' });

    // Source must remain routable and unsuspended after upstream failure.
    expect(principals.get('an@example.com')?.emails).toEqual(['an@example.com']);
    expect(principals.get('an@example.com')?.disabledPermissions).toEqual([]);
  });

  it('Stalwart rollbackTransfer still resumes source even when removeAlias fails', async () => {
    const principals = new Map<string, { emails: string[]; disabledPermissions: string[] }>([
      ['an@example.com', { emails: [], disabledPermissions: ['imap-authenticate'] }],
      ['mgr@example.com', { emails: ['mgr@example.com', 'an@example.com'], disabledPermissions: [] }],
    ]);
    const fetchMock = vi.fn<StalwartFetchFn>(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      const addr = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      if (method === 'PATCH' && addr === 'mgr@example.com') {
        return jsonResponse(500, { error: 'internalError' });
      }
      const principal = principals.get(addr);
      if (!principal) return jsonResponse(404, { error: 'notFound' });
      if (method === 'PATCH' && Array.isArray(body)) {
        for (const op of body as Array<{ action: string; field: string; value: string }>) {
          if (op.field === 'emails' && op.action === 'addItem') {
            if (!principal.emails.includes(op.value)) principal.emails.push(op.value);
          } else if (op.field === 'disabledPermissions' && op.action === 'removeItem') {
            principal.disabledPermissions = principal.disabledPermissions.filter((p) => p !== op.value);
          }
        }
      }
      return jsonResponse(200, { ok: true });
    });

    const stalwart = new StalwartMailboxProvisioningAdapter({
      adminUrl: 'https://mail-admin.example.com',
      auth: { type: 'bearer', token: 'operator-token-partial-rollback' },
      fetch: fetchMock,
    });

    await expect(
      stalwart.rollbackTransfer({
        sourceAddress: 'an@example.com',
        targetAddress: 'mgr@example.com',
        removeAlias: true,
        restoreSourceEmail: true,
        resumeSource: true,
      }),
    ).rejects.toMatchObject({ code: 'UNREACHABLE' });

    // Despite removeAlias failing, restoreSourceEmail and resumeMailbox still executed independently.
    expect(principals.get('an@example.com')?.emails).toEqual(['an@example.com']);
    expect(principals.get('an@example.com')?.disabledPermissions).toEqual([]);
  });
});
