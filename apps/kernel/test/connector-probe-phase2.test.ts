// SPDX-License-Identifier: AGPL-3.0-only
// Unit and oRPC tests for PROBE-2 pre-save connector probes (#8836):
// E-Invoice (sandbox & MISA), Marketplace (sandbox & OAuth app-key validation), and CQT Portal Sync pre-flight login.
// Verifies fixed-origin SSRF guards, 3-tier rate limiting, owner/admin user-only auth, legalEntityId isolation,
// zero secret/token echo, and zero DB writes.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import {
  EInvoiceProviderError,
  MISA_BASE_URL,
  MISA_CONNECT_FIELDS,
  MISA_HOSTS,
  createSandboxEInvoiceProvider,
  type EInvoiceProvider,
} from '@ludy/einvoice';
import { zConnectorProbeResult } from '@ludy/kernel-contract';
import {
  CredentialVault,
  EgressError,
  parseVaultKey,
  type Actor,
  type BlobStore,
  type EgressOptions,
  type EgressResponse,
  type GuardedRequest,
  type guardedRequest,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { createSandboxMarketplaceProvider, type MarketplaceProvider } from '@ludy/mod-finance';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import {
  CONNECTOR_PROBE_MAX_BYTES,
  CONNECTOR_PROBE_TIMEOUT_MS,
  ConnectorProbeRateLimiter,
  createGuardedMisaEInvoiceProbeTransport,
  probeEInvoiceDraft,
  probeMarketplaceDraft,
} from '../src/connector-probe.ts';
import { createHttpApp } from '../src/http.ts';
import { LAZADA_HOSTS } from '../src/marketplace-lazada.ts';
import { SHOPEE_HOSTS } from '../src/marketplace-shopee.ts';
import { createPortalSync } from '../src/portal-sync.ts';
import { TAX_PORTAL_DEFAULT_URL, TaxPortalError, type TaxPortalClient } from '../src/tax-portal.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000010';
const USER_ID = '01900000-0000-7000-8000-000000000020';
const ENTITY_ID = '01900000-0000-7000-8000-000000000030';
const FOREIGN_ENTITY_ID = '01900000-0000-7000-8000-000000000099';

const OWNER_ACTOR: UserActor = { type: 'user', userId: USER_ID, aal: 'aal1' };

const WEB_DIST = mkdtempSync(join(tmpdir(), 'ludy-connector-probe2-rpc-'));
writeFileSync(join(WEB_DIST, 'index.html'), '<!doctype html><title>Ludy</title>');

afterAll(() => {
  rmSync(WEB_DIST, { recursive: true, force: true });
});

function buildConfig() {
  return loadConfig({
    DATABASE_URL: 'postgres://localhost/x',
    AUTH_JWT_SECRET: 'x'.repeat(32),
    AUTH_ISSUER: 'ludy-auth',
    AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
    STATUS_FILE: join(WEB_DIST, 'status.json').replace(/^[A-Za-z]:[\\/]/, '/').replace(/\\/g, '/'),
    WEB_DIST,
  });
}

function buildUser(userId = USER_ID): AuthUser {
  return {
    userId,
    email: 'owner@example.com',
    name: 'Owner',
    aal: 'aal1',
    sessionId: 'sess-probe-2',
    mfaAt: null,
  };
}

function fakeEgressJson(url: string, status: number, payload: unknown): EgressResponse {
  return {
    url,
    status,
    contentType: 'application/json',
    body: Buffer.from(JSON.stringify(payload), 'utf8'),
    truncated: false,
  };
}

function makeFakeRuntime(
  entities: Array<{ id: string; taxCode: string | null; isDefault: boolean }> = [{ id: ENTITY_ID, taxCode: '0312345678', isDefault: true }],
) {
  const execute = vi.fn(async () => ({}));
  const query = vi.fn(async (name: string) => {
    if (name === 'finance.legal_entities.list') return entities;
    if (name === 'finance.portal_sync.check') return { taxCode: '0312345678' };
    return [];
  });
  const runtime = { query, execute } as unknown as Runtime;
  return { runtime, query, execute };
}

function makeFakeMisaEInvoiceProvider(overrides: Partial<EInvoiceProvider> = {}): EInvoiceProvider {
  return {
    id: 'misa',
    hosts: MISA_HOSTS,
    connectFields: MISA_CONNECT_FIELDS,
    capabilities: {
      cancel: false,
      draftCall: false,
      signing: 'provider_hsm',
      batchSize: 30,
      maxLinesPerInvoice: 400,
      sequentialPerSeries: true,
      retry: {
        testConnection: 'safe',
        listTemplates: 'safe',
        issue: 'idempotent',
        status: 'safe',
        files: 'safe',
        adjust: 'idempotent',
        replace: 'idempotent',
      },
    },
    testConnection: vi.fn(async () => 'works' as const),
    listTemplates: vi.fn(async () => []),
    issue: vi.fn(),
    status: vi.fn(),
    files: vi.fn(),
    adjust: vi.fn(),
    replace: vi.fn(),
    ...overrides,
  };
}

function makeFakeLazadaProvider(overrides: Partial<MarketplaceProvider> = {}): MarketplaceProvider {
  return {
    id: 'lazada',
    hosts: LAZADA_HOSTS,
    connectFields: ['appKey', 'appSecret'],
    capabilities: {
      platforms: { lazada: { pageSize: 100, windowDays: 30, ratePerMinute: 60 } },
    },
    authorizeUrl: ({ appKey, redirectUri, state }) =>
      `https://auth.lazada.com/oauth/authorize?response_type=code&client_id=${encodeURIComponent(appKey)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`,
    testConnection: vi.fn(async () => 'works' as const),
    listOrders: vi.fn(async () => ({ orders: [], nextCursor: null })),
    orderFinance: vi.fn(async () => null),
    listStock: vi.fn(async () => []),
    ...overrides,
  };
}

function makeFakeShopeeProvider(overrides: Partial<MarketplaceProvider> = {}): MarketplaceProvider {
  return {
    id: 'shopee',
    hosts: SHOPEE_HOSTS,
    connectFields: ['partnerId', 'partnerKey', 'shopId'],
    authorizePublicField: 'partnerId',
    capabilities: {
      platforms: { shopee: { pageSize: 100, windowDays: 15, ratePerMinute: 60 } },
    },
    authorizeUrl: ({ appKey, redirectUri, state }) =>
      `https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=${encodeURIComponent(appKey)}&redirect=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`,
    testConnection: vi.fn(async () => 'works' as const),
    listOrders: vi.fn(async () => ({ orders: [], nextCursor: null })),
    orderFinance: vi.fn(async () => null),
    listStock: vi.fn(async () => []),
    ...overrides,
  };
}

describe('createGuardedMisaEInvoiceProbeTransport (#8836)', () => {
  it('blocks non-HTTPS, non-allowlisted hosts, embedded credentials, and non-443 ports before calling guardedRequest', async () => {
    const request = vi.fn(async (raw: string) => fakeEgressJson(raw, 200, { success: true }));
    const transport = createGuardedMisaEInvoiceProbeTransport({ request });

    for (const badUrl of [
      `http://${MISA_HOSTS[0]}/token`,
      'https://evil.example.com/token',
      'https://169.254.169.254/latest/meta-data/',
      `https://user:pass@${MISA_HOSTS[0]}/token`,
      `https://${MISA_HOSTS[0]}:8443/token`,
      'not-a-url',
    ]) {
      await expect(transport({ method: 'POST', url: badUrl, headers: {}, body: '{}' })).rejects.toMatchObject({
        name: 'EInvoiceProviderError',
        kind: 'unreachable',
      });
    }
    expect(request).not.toHaveBeenCalled();

    const ok = await transport({ method: 'POST', url: `${MISA_BASE_URL}/token`, headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(ok.status).toBe(200);
    expect(request).toHaveBeenCalledTimes(1);
    const [, , egressOpts] = request.mock.calls[0] as unknown as [string, GuardedRequest, EgressOptions];
    expect(egressOpts.maxRedirects).toBe(0);
    expect(egressOpts.httpsOnly).toBe(true);
    expect(egressOpts.timeoutMs).toBeLessThanOrEqual(CONNECTOR_PROBE_TIMEOUT_MS);
    expect(egressOpts.maxBytes).toBeLessThanOrEqual(CONNECTOR_PROBE_MAX_BYTES);
    expect(egressOpts.overLimit).toBe('fail');
  });

  it('maps EgressError timeout to EInvoiceProviderError timeout', async () => {
    const request = vi.fn(async () => {
      throw new EgressError('timeout', 'timed out');
    });
    const transport = createGuardedMisaEInvoiceProbeTransport({ request });
    await expect(transport({ method: 'GET', url: `${MISA_BASE_URL}/templates`, headers: {}, body: null })).rejects.toMatchObject({
      name: 'EInvoiceProviderError',
      kind: 'timeout',
    });
  });
});

describe('probeEInvoiceDraft (#8836)', () => {
  it('probes sandbox e-invoice provider, returns template previewCount, and makes zero DB writes', async () => {
    const { runtime, execute } = makeFakeRuntime();
    const { provider } = createSandboxEInvoiceProvider();
    const limiter = new ConnectorProbeRateLimiter();

    const result = await probeEInvoiceDraft(
      { runtime, provider, limiter, now: () => 1_000 },
      OWNER_ACTOR,
      ORG_ID,
      { provider: 'sandbox', legalEntityId: ENTITY_ID, fields: {} },
    );

    const parsed = zConnectorProbeResult.parse(result);
    expect(parsed.ok).toBe(true);
    expect(parsed.state).toBe('ok');
    expect(parsed.meta?.previewCount).toBe(4);
    expect(execute).not.toHaveBeenCalled();
  });

  it('probes MISA e-invoice provider (testConnection + listTemplates) with zero secret echo and zero DB writes', async () => {
    const { runtime, execute } = makeFakeRuntime();
    const misaProvider = makeFakeMisaEInvoiceProvider({
      testConnection: vi.fn(async () => 'works' as const),
      listTemplates: vi.fn(async () => [
        { templateNo: '1', symbol: 'C26TAA', description: 'VAT invoice' },
        { templateNo: '2', symbol: 'C26MAB', description: 'POS invoice' },
      ]),
    });

    const result = await probeEInvoiceDraft(
      { runtime, provider: misaProvider, misaProbeProvider: misaProvider, limiter: new ConnectorProbeRateLimiter(), now: () => 2_000 },
      OWNER_ACTOR,
      ORG_ID,
      {
        provider: 'misa',
        legalEntityId: ENTITY_ID,
        fields: {
          clientId: 'misa-client-id-1',
          clientSecret: 'super-secret-misa-key',
          taxCode: '0312345678',
          username: 'admin@example.com',
          password: 'super-secret-misa-password',
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.state).toBe('ok');
    expect(result.meta?.previewCount).toBe(2);
    expect(JSON.stringify(result)).not.toContain('super-secret-misa-key');
    expect(JSON.stringify(result)).not.toContain('super-secret-misa-password');
    expect(execute).not.toHaveBeenCalled();
  });

  it('maps MISA auth failure, signing_needs_person, timeout, taxCode mismatch, and rate limit cleanly', async () => {
    const { runtime } = makeFakeRuntime();
    const baseMisa = makeFakeMisaEInvoiceProvider();
    const validFields = {
      clientId: 'cid',
      clientSecret: 'csec-999',
      taxCode: '0312345678',
      username: 'user',
      password: 'pw-secret-999',
    };

    // Auth failure
    const authFailProvider: EInvoiceProvider = {
      ...baseMisa,
      testConnection: vi.fn(async () => 'wrong_credentials' as const),
    };
    const authRes = await probeEInvoiceDraft(
      { runtime, provider: authFailProvider, misaProbeProvider: authFailProvider, limiter: new ConnectorProbeRateLimiter() },
      OWNER_ACTOR,
      ORG_ID,
      { provider: 'misa', legalEntityId: ENTITY_ID, fields: validFields },
    );
    expect(authRes.ok).toBe(false);
    expect(authRes.state).toBe('auth_failed');
    expect(JSON.stringify(authRes)).not.toContain('csec-999');
    expect(JSON.stringify(authRes)).not.toContain('pw-secret-999');

    // USB token / signing_needs_person
    const tokenProvider: EInvoiceProvider = {
      ...baseMisa,
      testConnection: vi.fn(async () => 'signing_needs_person' as const),
    };
    const tokenRes = await probeEInvoiceDraft(
      { runtime, provider: tokenProvider, misaProbeProvider: tokenProvider, limiter: new ConnectorProbeRateLimiter() },
      OWNER_ACTOR,
      ORG_ID,
      { provider: 'misa', legalEntityId: ENTITY_ID, fields: validFields },
    );
    expect(tokenRes.ok).toBe(false);
    expect(tokenRes.state).toBe('invalid_input');

    // Timeout
    const timeoutProvider: EInvoiceProvider = {
      ...baseMisa,
      testConnection: vi.fn(async () => {
        throw new EInvoiceProviderError('timeout');
      }),
    };
    const timeoutRes = await probeEInvoiceDraft(
      { runtime, provider: timeoutProvider, misaProbeProvider: timeoutProvider, limiter: new ConnectorProbeRateLimiter() },
      OWNER_ACTOR,
      ORG_ID,
      { provider: 'misa', legalEntityId: ENTITY_ID, fields: validFields },
    );
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.state).toBe('unreachable');

    // Tax code mismatch with selected legal entity
    const mismatchRes = await probeEInvoiceDraft(
      { runtime, provider: authFailProvider, misaProbeProvider: authFailProvider, limiter: new ConnectorProbeRateLimiter() },
      OWNER_ACTOR,
      ORG_ID,
      { provider: 'misa', legalEntityId: ENTITY_ID, fields: { ...validFields, taxCode: '0100109100' } },
    );
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.state).toBe('invalid_input');

    // Rate limit
    const tightLimiter = new ConnectorProbeRateLimiter({ perUserPerMinute: 1 });
    await probeEInvoiceDraft(
      { runtime, provider: authFailProvider, misaProbeProvider: authFailProvider, limiter: tightLimiter },
      OWNER_ACTOR,
      ORG_ID,
      { provider: 'misa', legalEntityId: ENTITY_ID, fields: validFields },
    );
    const limited = await probeEInvoiceDraft(
      { runtime, provider: authFailProvider, misaProbeProvider: authFailProvider, limiter: tightLimiter },
      OWNER_ACTOR,
      ORG_ID,
      { provider: 'misa', legalEntityId: ENTITY_ID, fields: validFields },
    );
    expect(limited.ok).toBe(false);
    expect(limited.state).toBe('rate_limited');
  });

  it('rejects foreign legalEntityId BEFORE rate-limit burn or outbound call and refuses non-user actors', async () => {
    const { runtime } = makeFakeRuntime();
    const { provider } = createSandboxEInvoiceProvider();
    const testSpy = vi.spyOn(provider, 'testConnection');
    const limiter = new ConnectorProbeRateLimiter({ perUserPerMinute: 1 });

    await expect(
      probeEInvoiceDraft({ runtime, provider, limiter }, OWNER_ACTOR, ORG_ID, {
        provider: 'sandbox',
        legalEntityId: FOREIGN_ENTITY_ID,
        fields: {},
      }),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_FOUND', status: 404 });
    expect(testSpy).not.toHaveBeenCalled();

    // Budget was NOT burned by the rejected foreign entity check.
    const next = await probeEInvoiceDraft({ runtime, provider, limiter }, OWNER_ACTOR, ORG_ID, {
      provider: 'sandbox',
      legalEntityId: ENTITY_ID,
      fields: {},
    });
    expect(next.ok).toBe(true);

    const agentActor = { type: 'agent', agentId: 'a1' } as unknown as Actor;
    await expect(
      probeEInvoiceDraft({ runtime, provider, limiter: new ConnectorProbeRateLimiter() }, agentActor, ORG_ID, {
        provider: 'sandbox',
        legalEntityId: ENTITY_ID,
        fields: {},
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });
});

describe('probeMarketplaceDraft (#8836)', () => {
  it('probes sandbox marketplace provider and returns sample orders previewCount with zero DB writes', async () => {
    const { runtime, execute } = makeFakeRuntime();
    const provider = createSandboxMarketplaceProvider();

    const result = await probeMarketplaceDraft(
      { runtime, provider, limiter: new ConnectorProbeRateLimiter(), now: () => 500 },
      OWNER_ACTOR,
      ORG_ID,
      { adapter: 'sandbox', platform: 'shopee', legalEntityId: ENTITY_ID, fields: {} },
    );

    const parsed = zConnectorProbeResult.parse(result);
    expect(parsed.ok).toBe(true);
    expect(parsed.state).toBe('ok');
    expect(parsed.meta?.previewCount).toBe(3);
    expect(execute).not.toHaveBeenCalled();
  });

  it('validates OAuth app credentials for Lazada & Shopee without echoing secrets and enforces fixed hosts', async () => {
    const { runtime, execute } = makeFakeRuntime();
    const lazada = makeFakeLazadaProvider();
    const shopee = makeFakeShopeeProvider();

    const lazadaRes = await probeMarketplaceDraft(
      { runtime, provider: lazada, limiter: new ConnectorProbeRateLimiter() },
      OWNER_ACTOR,
      ORG_ID,
      {
        adapter: 'lazada',
        platform: 'lazada',
        legalEntityId: ENTITY_ID,
        fields: { appKey: 'laz-app-12345', appSecret: 'laz-ultra-secret-xyz' },
      },
    );
    expect(lazadaRes.ok).toBe(true);
    expect(lazadaRes.state).toBe('ok');
    expect(lazadaRes.meta?.accountLabel).toBe('laz-app-12345');
    expect(JSON.stringify(lazadaRes)).not.toContain('laz-ultra-secret-xyz');

    // Non-numeric Shopee partnerId rejected as invalid_input
    const badShopee = await probeMarketplaceDraft(
      { runtime, provider: shopee, limiter: new ConnectorProbeRateLimiter() },
      OWNER_ACTOR,
      ORG_ID,
      {
        adapter: 'shopee',
        platform: 'shopee',
        legalEntityId: ENTITY_ID,
        fields: { partnerId: 'not-a-number', partnerKey: 'shopee-secret-key', shopId: '12345' },
      },
    );
    expect(badShopee.ok).toBe(false);
    expect(badShopee.state).toBe('invalid_input');
    expect(JSON.stringify(badShopee)).not.toContain('shopee-secret-key');

    // Non-allowlisted host blocked
    const evilProvider = makeFakeLazadaProvider({ hosts: ['evil.example.com'] });
    const blocked = await probeMarketplaceDraft(
      { runtime, provider: evilProvider, limiter: new ConnectorProbeRateLimiter() },
      OWNER_ACTOR,
      ORG_ID,
      {
        adapter: 'lazada',
        platform: 'lazada',
        legalEntityId: ENTITY_ID,
        fields: { appKey: 'laz-app-12345', appSecret: 'laz-secret' },
      },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.state).toBe('unreachable');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects foreign legalEntityId BEFORE rate-limit burn and enforces rate limiting', async () => {
    const { runtime } = makeFakeRuntime();
    const provider = createSandboxMarketplaceProvider();
    const limiter = new ConnectorProbeRateLimiter({ perUserPerMinute: 1 });

    await expect(
      probeMarketplaceDraft({ runtime, provider, limiter }, OWNER_ACTOR, ORG_ID, {
        adapter: 'sandbox',
        platform: 'shopee',
        legalEntityId: FOREIGN_ENTITY_ID,
        fields: {},
      }),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_FOUND', status: 404 });

    const first = await probeMarketplaceDraft({ runtime, provider, limiter }, OWNER_ACTOR, ORG_ID, {
      adapter: 'sandbox',
      platform: 'shopee',
      legalEntityId: ENTITY_ID,
      fields: {},
    });
    expect(first.ok).toBe(true);

    const second = await probeMarketplaceDraft({ runtime, provider, limiter }, OWNER_ACTOR, ORG_ID, {
      adapter: 'sandbox',
      platform: 'shopee',
      legalEntityId: ENTITY_ID,
      fields: {},
    });
    expect(second.ok).toBe(false);
    expect(second.state).toBe('rate_limited');
  });
});

describe('portalSync.testLogin (#8836)', () => {
  function makePortalSyncHarness(loginImpl: TaxPortalClient['login'], limits?: { perUserPerMinute?: number }) {
    const { runtime, execute, query } = makeFakeRuntime();
    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const client: TaxPortalClient = {
      origin: TAX_PORTAL_DEFAULT_URL,
      captcha: vi.fn(async () => ({ key: 'cap-key-1', svg: '<svg/>' })),
      login: vi.fn(loginImpl),
      purchaseInvoices: vi.fn(async () => []),
      salesInvoices: vi.fn(async () => []),
      invoiceXml: vi.fn(async () => new Uint8Array()),
    };
    let clock = 10_000;
    const sync = createPortalSync({
      runtime,
      store: {} as BlobStore,
      broker: vault,
      client,
      now: () => clock,
      probeLimiter: new ConnectorProbeRateLimiter({ perUserPerMinute: limits?.perUserPerMinute ?? 6, now: () => clock }),
    });
    const sealChallenge = (expOffsetMs = 60_000) => {
      const sealed = vault.seal(
        JSON.stringify({ key: 'cap-key-1', exp: clock + expOffsetMs, nonce: 'n1' }),
        { orgId: ORG_ID, provider: 'gdt_einvoice_captcha', externalAccountId: `${USER_ID}:2026-11` },
      );
      return `${sealed.keyId}.${sealed.envelope.toString('base64url')}`;
    };
    return { sync, client, execute, query, sealChallenge, advance: (ms: number) => { clock += ms; } };
  }

  it('verifies ephemeral CAPTCHA + password without starting fetchList, writing to DB, or echoing secrets/tokens', async () => {
    const { sync, client, execute, sealChallenge } = makePortalSyncHarness(async () => 'portal-jwt-secret-token-xyz-999');
    const challenge = sealChallenge();

    const result = await sync.testLogin(ORG_ID, OWNER_ACTOR, {
      period: '2026-11',
      challenge,
      captcha: 'AB12',
      password: 'portal-password-secret-888',
      consent: true,
      legalEntityId: ENTITY_ID,
    });

    const parsed = zConnectorProbeResult.parse(result);
    expect(parsed.ok).toBe(true);
    expect(parsed.state).toBe('ok');
    expect(parsed.meta?.accountLabel).toBe('0312345678');
    expect(JSON.stringify(result)).not.toContain('portal-password-secret-888');
    expect(JSON.stringify(result)).not.toContain('portal-jwt-secret-token-xyz-999');
    expect(client.login).toHaveBeenCalledTimes(1);
    expect(client.purchaseInvoices).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('maps WRONG_CAPTCHA, WRONG_PASSWORD, ACCOUNT_LOCKED, RATE_LIMITED, timeout, expired challenge, and foreign legalEntityId', async () => {
    // WRONG_CAPTCHA -> invalid_input
    {
      const { sync, sealChallenge } = makePortalSyncHarness(async () => {
        throw new TaxPortalError('WRONG_CAPTCHA');
      });
      const res = await sync.testLogin(ORG_ID, OWNER_ACTOR, {
        period: '2026-11',
        challenge: sealChallenge(),
        captcha: 'BAD1',
        password: 'pw-secret',
        consent: true,
      });
      expect(res.ok).toBe(false);
      expect(res.state).toBe('invalid_input');
    }

    // WRONG_PASSWORD -> auth_failed
    {
      const { sync, sealChallenge } = makePortalSyncHarness(async () => {
        throw new TaxPortalError('WRONG_PASSWORD');
      });
      const res = await sync.testLogin(ORG_ID, OWNER_ACTOR, {
        period: '2026-11',
        challenge: sealChallenge(),
        captcha: 'OK12',
        password: 'wrong-pw-secret',
        consent: true,
      });
      expect(res.ok).toBe(false);
      expect(res.state).toBe('auth_failed');
      expect(JSON.stringify(res)).not.toContain('wrong-pw-secret');
    }

    // ACCOUNT_LOCKED -> auth_failed
    {
      const { sync, sealChallenge } = makePortalSyncHarness(async () => {
        throw new TaxPortalError('ACCOUNT_LOCKED');
      });
      const res = await sync.testLogin(ORG_ID, OWNER_ACTOR, {
        period: '2026-11',
        challenge: sealChallenge(),
        captcha: 'OK12',
        password: 'pw-secret',
        consent: true,
      });
      expect(res.ok).toBe(false);
      expect(res.state).toBe('auth_failed');
    }

    // Timeout -> unreachable
    {
      const { sync, sealChallenge } = makePortalSyncHarness(async () => {
        throw new EgressError('timeout', 'timed out');
      });
      const res = await sync.testLogin(ORG_ID, OWNER_ACTOR, {
        period: '2026-11',
        challenge: sealChallenge(),
        captcha: 'OK12',
        password: 'pw-secret',
        consent: true,
      });
      expect(res.ok).toBe(false);
      expect(res.state).toBe('unreachable');
    }

    // Expired challenge -> invalid_input without calling client.login
    {
      const { sync, client, sealChallenge } = makePortalSyncHarness(async () => 'tok');
      const res = await sync.testLogin(ORG_ID, OWNER_ACTOR, {
        period: '2026-11',
        challenge: sealChallenge(-1_000),
        captcha: 'OK12',
        password: 'pw-secret',
        consent: true,
      });
      expect(res.ok).toBe(false);
      expect(res.state).toBe('invalid_input');
      expect(client.login).not.toHaveBeenCalled();
    }

    // Foreign legalEntityId rejected 404 BEFORE rate-limit burn or outbound call
    {
      const { sync, client, sealChallenge } = makePortalSyncHarness(async () => 'tok', { perUserPerMinute: 1 });
      await expect(
        sync.testLogin(ORG_ID, OWNER_ACTOR, {
          period: '2026-11',
          challenge: sealChallenge(),
          captcha: 'OK12',
          password: 'pw-secret',
          consent: true,
          legalEntityId: FOREIGN_ENTITY_ID,
        }),
      ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_FOUND', status: 404 });
      expect(client.login).not.toHaveBeenCalled();

      // Local rate limit still has full budget (1 call succeeds, 2nd is rate_limited)
      const first = await sync.testLogin(ORG_ID, OWNER_ACTOR, {
        period: '2026-11',
        challenge: sealChallenge(),
        captcha: 'OK12',
        password: 'pw-secret',
        consent: true,
        legalEntityId: ENTITY_ID,
      });
      expect(first.ok).toBe(true);
      const second = await sync.testLogin(ORG_ID, OWNER_ACTOR, {
        period: '2026-11',
        challenge: sealChallenge(),
        captcha: 'OK12',
        password: 'pw-secret',
        consent: true,
        legalEntityId: ENTITY_ID,
      });
      expect(second.ok).toBe(false);
      expect(second.state).toBe('rate_limited');
    }
  });
});

describe('oRPC edge tests for PROBE-2 endpoints (#8836)', () => {
  function createProbe2TestApp(opts: { role: 'owner' | 'admin' | 'member'; request?: typeof guardedRequest }) {
    const { runtime: baseRuntime, execute } = makeFakeRuntime();
    const fakeDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: () => ({ query: {}, sql: '', parameters: [] }),
        executeQuery: async () => ({
          rows: [{ org_id: ORG_ID, slug: 'acme', name: 'Acme', role: opts.role }],
        }),
      }),
    };
    const runtime = {
      installed: () => true,
      modules: () => ['kernel', 'finance'],
      forUser: async <T>(_actor: unknown, fn: (db: never) => Promise<T>) => fn(fakeDb as never),
      query: baseRuntime.query,
      execute,
    } as unknown as Runtime;

    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const openSpy = vi.spyOn(vault, 'open');
    const portalClient: TaxPortalClient = {
      origin: TAX_PORTAL_DEFAULT_URL,
      captcha: vi.fn(async () => ({ key: 'cap-rpc-1', svg: '<svg/>' })),
      login: vi.fn(async () => 'ephemeral-portal-token-secret'),
      purchaseInvoices: vi.fn(async () => []),
      salesInvoices: vi.fn(async () => []),
      invoiceXml: vi.fn(async () => new Uint8Array()),
    };
    const portalSync = createPortalSync({
      runtime,
      store: {} as BlobStore,
      broker: vault,
      client: portalClient,
    });

    const app = createHttpApp({
      config: buildConfig(),
      pool: {} as pg.Pool,
      runtime,
      store: {} as BlobStore,
      authenticate: async () => buildUser(),
      aiEnabled: false,
      portalSync,
      channels: {
        broker: vault,
        sandbox: false,
        einvoiceProviders: {
          sandbox: createSandboxEInvoiceProvider().provider,
        },
        marketplaceProviders: {
          sandbox: createSandboxMarketplaceProvider(),
          lazada: makeFakeLazadaProvider(),
        },
        connectorProbeLimiter: new ConnectorProbeRateLimiter(),
        ...(opts.request ? { connectorProbeRequest: opts.request } : {}),
      },
    });

    const sealChallenge = () => {
      const sealed = vault.seal(
        JSON.stringify({ key: 'cap-rpc-1', exp: Date.now() + 60_000, nonce: 'rpc-n1' }),
        { orgId: ORG_ID, provider: 'gdt_einvoice_captcha', externalAccountId: `${USER_ID}:2026-11` },
      );
      return `${sealed.keyId}.${sealed.envelope.toString('base64url')}`;
    };

    return { app, execute, openSpy, portalClient, sealChallenge };
  }

  async function callRpc(app: ReturnType<typeof createHttpApp>, path: string, json: unknown) {
    return app.request(`/api/rpc${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-session',
        'x-ludy-org': 'acme',
      },
      body: JSON.stringify({ json }),
    });
  }

  it('refuses non-owner/admin (member) with 403 on all 3 PROBE-2 endpoints', async () => {
    const { app, execute, portalClient, sealChallenge } = createProbe2TestApp({ role: 'member' });

    const r1 = await callRpc(app, '/einvoice/connections/testDraft', {
      provider: 'sandbox',
      legalEntityId: ENTITY_ID,
      fields: {},
    });
    expect(r1.status).toBe(403);

    const r2 = await callRpc(app, '/marketplace/connections/testDraft', {
      adapter: 'sandbox',
      platform: 'shopee',
      legalEntityId: ENTITY_ID,
      fields: {},
    });
    expect(r2.status).toBe(403);

    const r3 = await callRpc(app, '/portalSync/testLogin', {
      period: '2026-11',
      challenge: sealChallenge(),
      captcha: 'AB12',
      password: 'secret',
      consent: true,
    });
    expect(r3.status).toBe(403);

    expect(portalClient.login).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('executes E-Invoice, Marketplace, and Portal Sync probes for owner with strictObject validation and zero DB writes', async () => {
    const { app, execute, portalClient, sealChallenge } = createProbe2TestApp({ role: 'owner' });

    const einvRes = await callRpc(app, '/einvoice/connections/testDraft', {
      provider: 'sandbox',
      legalEntityId: ENTITY_ID,
      fields: {},
    });
    expect(einvRes.status).toBe(200);
    const einvParsed = zConnectorProbeResult.parse(((await einvRes.json()) as { json: unknown }).json);
    expect(einvParsed.ok).toBe(true);
    expect(einvParsed.meta?.previewCount).toBe(4);

    const mpRes = await callRpc(app, '/marketplace/connections/testDraft', {
      adapter: 'lazada',
      platform: 'lazada',
      legalEntityId: ENTITY_ID,
      fields: { appKey: 'laz-key-77', appSecret: 'laz-secret-never-echo' },
    });
    expect(mpRes.status).toBe(200);
    const mpJson = (await mpRes.json()) as { json: unknown };
    const mpParsed = zConnectorProbeResult.parse(mpJson.json);
    expect(mpParsed.ok).toBe(true);
    expect(mpParsed.meta?.accountLabel).toBe('laz-key-77');
    expect(JSON.stringify(mpJson)).not.toContain('laz-secret-never-echo');

    const portalRes = await callRpc(app, '/portalSync/testLogin', {
      period: '2026-11',
      challenge: sealChallenge(),
      captcha: 'CD34',
      password: 'portal-secret-never-echo',
      consent: true,
      legalEntityId: ENTITY_ID,
    });
    expect(portalRes.status).toBe(200);
    const portalJson = (await portalRes.json()) as { json: unknown };
    const portalParsed = zConnectorProbeResult.parse(portalJson.json);
    expect(portalParsed.ok).toBe(true);
    expect(portalParsed.meta?.accountLabel).toBe('0312345678');
    expect(JSON.stringify(portalJson)).not.toContain('portal-secret-never-echo');
    expect(JSON.stringify(portalJson)).not.toContain('ephemeral-portal-token-secret');
    expect(portalClient.login).toHaveBeenCalledTimes(1);

    // Rejects unknown baseUrl field via z.strictObject on all 3 endpoints
    const bad1 = await callRpc(app, '/einvoice/connections/testDraft', {
      provider: 'sandbox',
      legalEntityId: ENTITY_ID,
      fields: {},
      baseUrl: 'https://169.254.169.254/',
    });
    expect(bad1.status).toBe(400);

    const bad2 = await callRpc(app, '/marketplace/connections/testDraft', {
      adapter: 'sandbox',
      platform: 'shopee',
      legalEntityId: ENTITY_ID,
      fields: {},
      baseUrl: 'https://169.254.169.254/',
    });
    expect(bad2.status).toBe(400);

    const bad3 = await callRpc(app, '/portalSync/testLogin', {
      period: '2026-11',
      challenge: sealChallenge(),
      captcha: 'CD34',
      password: 'secret',
      consent: true,
      baseUrl: 'https://169.254.169.254/',
    });
    expect(bad3.status).toBe(400);

    expect(execute).not.toHaveBeenCalled();
  });
});
