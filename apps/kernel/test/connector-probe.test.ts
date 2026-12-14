// SPDX-License-Identifier: AGPL-3.0-only
// Unit and oRPC tests for shared SSRF-safe pre-save connector probes (#8835, PROBE-1).
// Covers fixed-origin SSRF guards, per-user/per-org/per-process rate limits, owner/admin auth,
// legalEntityId cross-org isolation, timeout/auth-failure mapping, zero secret echo, and zero DB writes.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import {
  SEPAY_PRODUCTION_HOST,
  SepayError,
  TINGEE_PRODUCTION_HOST,
  TingeeError,
  type BankFeedProvider,
} from '@ludy/bank-feed';
import { zConnectorProbeResult } from '@ludy/kernel-contract';
import { CredentialVault, EgressError, parseVaultKey, type Actor, type BlobStore, type EgressOptions, type EgressResponse, type GuardedRequest, type guardedRequest, type Runtime } from '@ludy/kernel-runtime';
import { AmisError, type AmisClient } from '@ludy/misa-amis';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import {
  CONNECTOR_PROBE_MAX_BYTES,
  CONNECTOR_PROBE_TIMEOUT_MS,
  ConnectorProbeRateLimiter,
  createGuardedAmisProbeTransport,
  createGuardedProbeFetch,
  probeMisaDraft,
  probeSepayDraft,
  probeTingeeDraft,
  scrubSecrets,
} from '../src/connector-probe.ts';
import { createHttpApp } from '../src/http.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000010';
const OTHER_ORG_ID = '01900000-0000-7000-8000-000000000011';
const USER_ID = '01900000-0000-7000-8000-000000000020';
const SECOND_USER_ID = '01900000-0000-7000-8000-000000000021';
const ENTITY_ID = '01900000-0000-7000-8000-000000000030';
const FOREIGN_ENTITY_ID = '01900000-0000-7000-8000-000000000099';

const OWNER_ACTOR: Actor = { type: 'user', userId: USER_ID, aal: 'aal1' };

const WEB_DIST = mkdtempSync(join(tmpdir(), 'ludy-connector-probe-rpc-'));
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
    sessionId: 'sess-probe-1',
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

function makeFakeRuntime(entities: Array<{ id: string; taxCode: string | null; isDefault: boolean }> = [{ id: ENTITY_ID, taxCode: '0312345678', isDefault: true }]) {
  const execute = vi.fn(async () => ({}));
  const query = vi.fn(async (name: string) => {
    if (name === 'finance.legal_entities.list') return entities;
    return [];
  });
  const runtime = { query, execute } as unknown as Runtime;
  return { runtime, query, execute };
}

describe('connector-probe SSRF guards & secret scrubbing (#8835)', () => {
  it('blocks non-HTTPS, non-allowlisted hosts, URL credentials, and non-443 ports before calling guardedRequest', async () => {
    const request = vi.fn(async (raw: string) => fakeEgressJson(raw, 200, {}));
    const guardedFetch = createGuardedProbeFetch([TINGEE_PRODUCTION_HOST], { request });

    for (const badUrl of [
      `http://${TINGEE_PRODUCTION_HOST}/v1/get-va-paging`,
      'https://evil.example.com/v1/get-va-paging',
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/v1/get-va-paging',
      `https://user:pass@${TINGEE_PRODUCTION_HOST}/v1/get-va-paging`,
      `https://${TINGEE_PRODUCTION_HOST}:8443/v1/get-va-paging`,
      'not-a-url',
    ]) {
      await expect(guardedFetch(badUrl, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(EgressError);
    }
    expect(request).not.toHaveBeenCalled();

    const okRes = await guardedFetch(`https://${TINGEE_PRODUCTION_HOST}/v1/get-va-paging`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(okRes.status).toBe(200);
    expect(request).toHaveBeenCalledTimes(1);
    const [, , egressOpts] = request.mock.calls[0] as unknown as [string, GuardedRequest, EgressOptions];
    expect(egressOpts.maxRedirects).toBe(0);
    expect(egressOpts.httpsOnly).toBe(true);
    expect(egressOpts.timeoutMs).toBeLessThanOrEqual(CONNECTOR_PROBE_TIMEOUT_MS);
    expect(egressOpts.maxBytes).toBeLessThanOrEqual(CONNECTOR_PROBE_MAX_BYTES);
    expect(egressOpts.overLimit).toBe('fail');
    expect(egressOpts.hostAllowed?.(TINGEE_PRODUCTION_HOST)).toBe(true);
    expect(egressOpts.hostAllowed?.('evil.example.com')).toBe(false);
  });

  it('enforces AMIS_HOSTS allowlist and maps timeout in createGuardedAmisProbeTransport', async () => {
    const request = vi.fn(async () => {
      throw new EgressError('timeout', 'timed out');
    });
    const transport = createGuardedAmisProbeTransport({ request });

    await expect(
      transport({ method: 'POST', url: 'https://evil.example.com/apis/amiskt/v1/token', headers: {}, body: '{}' }),
    ).rejects.toMatchObject({ kind: 'unreachable' });
    expect(request).not.toHaveBeenCalled();

    await expect(
      transport({ method: 'POST', url: 'https://developer.misa.vn/apis/amiskt/v1/token', headers: {}, body: '{}' }),
    ).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('scrubs candidate secrets and common credential patterns', () => {
    const scrubbed = scrubSecrets(
      'Failed with Bearer top-secret-jwt and apiToken=sepay-tok-999 and my-secret-value',
      ['my-secret-value', 'sepay-tok-999'],
    );
    expect(scrubbed).not.toContain('top-secret-jwt');
    expect(scrubbed).not.toContain('sepay-tok-999');
    expect(scrubbed).not.toContain('my-secret-value');
    expect(scrubbed).toContain('[REDACTED]');
  });
});

describe('ConnectorProbeRateLimiter (#8835)', () => {
  it('enforces per-user, per-org, and per-process limits and refunds narrower buckets on refusal', () => {
    let clock = 1_000_000;
    const limiter = new ConnectorProbeRateLimiter({
      perUserPerMinute: 2,
      perOrgPerMinute: 3,
      perProcessPerMinute: 4,
      now: () => clock,
    });

    // User 1 in Org 1 uses 2/2 user tokens (and 2/3 org, 2/4 process).
    expect(limiter.take(ORG_ID, USER_ID).allowed).toBe(true);
    expect(limiter.take(ORG_ID, USER_ID).allowed).toBe(true);
    expect(limiter.take(ORG_ID, USER_ID).allowed).toBe(false);

    // User 2 in Org 1 uses the 3rd org token (3/3 org, 3/4 process), then hits org limit (refunding user 2).
    expect(limiter.take(ORG_ID, SECOND_USER_ID).allowed).toBe(true);
    expect(limiter.take(ORG_ID, SECOND_USER_ID).allowed).toBe(false);

    // Org 2 uses the 4th process token (4/4 process), then hits process limit.
    expect(limiter.take(OTHER_ORG_ID, USER_ID).allowed).toBe(true);
    expect(limiter.take(OTHER_ORG_ID, USER_ID).allowed).toBe(false);

    // After 60s, budgets refill.
    clock += 60_000;
    expect(limiter.take(ORG_ID, USER_ID).allowed).toBe(true);
  });
});

describe('probeTingeeDraft, probeSepayDraft, probeMisaDraft unit tests (#8835)', () => {
  it('probes Tingee draft: success, auth failure, timeout, rate limit, zero secret leakage', async () => {
    let clock = 1000;
    const now = () => {
      clock += 42;
      return clock;
    };
    const limiter = new ConnectorProbeRateLimiter({ perUserPerMinute: 3, perOrgPerMinute: 10, perProcessPerMinute: 20, now: () => 1000 });
    const secretToken = 'tingee-ultra-secret-token-xyz';

    const okProvider: BankFeedProvider = {
      id: 'bank_tingee',
      hosts: [TINGEE_PRODUCTION_HOST],
      accounts: vi.fn(async () => [
        { externalAccountId: 'va-1', displayName: 'VCB Operating' },
        { externalAccountId: 'va-2', displayName: 'BIDV Treasury' },
      ]),
      pull: vi.fn(),
    };
    const ok = await probeTingeeDraft({ limiter, provider: okProvider, now }, OWNER_ACTOR, ORG_ID, {
      clientId: 'client-001',
      secretToken,
    });
    expect(zConnectorProbeResult.parse(ok)).toEqual(ok);
    expect(ok.ok).toBe(true);
    expect(ok.state).toBe('ok');
    expect(ok.latencyMs).toBe(42);
    expect(ok.meta).toEqual({ previewCount: 2, accountLabel: 'VCB Operating' });
    expect(JSON.stringify(ok)).not.toContain(secretToken);

    const authFailProvider: BankFeedProvider = {
      id: 'bank_tingee',
      hosts: [TINGEE_PRODUCTION_HOST],
      accounts: vi.fn(async () => {
        throw new TingeeError('credentials', `bad signature for ${secretToken}`);
      }),
      pull: vi.fn(),
    };
    const authFail = await probeTingeeDraft({ limiter, provider: authFailProvider, now }, OWNER_ACTOR, ORG_ID, {
      clientId: 'client-001',
      secretToken,
    });
    expect(authFail.ok).toBe(false);
    expect(authFail.state).toBe('auth_failed');
    expect(JSON.stringify(authFail)).not.toContain(secretToken);

    const timeoutProvider: BankFeedProvider = {
      id: 'bank_tingee',
      hosts: [TINGEE_PRODUCTION_HOST],
      accounts: vi.fn(async () => {
        throw new EgressError('timeout', 'timed out');
      }),
      pull: vi.fn(),
    };
    const timedOut = await probeTingeeDraft({ limiter, provider: timeoutProvider, now }, OWNER_ACTOR, ORG_ID, {
      clientId: 'client-001',
      secretToken,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.state).toBe('unreachable');
    expect(timedOut.detailVi).toContain('8 giây');

    // 4th call hits per-user rate limit without calling provider.accounts.
    const spyAccounts = vi.fn(async () => []);
    const limited = await probeTingeeDraft(
      { limiter, provider: { id: 'bank_tingee', hosts: [TINGEE_PRODUCTION_HOST], accounts: spyAccounts, pull: vi.fn() }, now },
      OWNER_ACTOR,
      ORG_ID,
      { clientId: 'client-001', secretToken },
    );
    expect(limited.ok).toBe(false);
    expect(limited.state).toBe('rate_limited');
    expect(spyAccounts).not.toHaveBeenCalled();
  });

  it('probes SePay draft: success, auth failure, redacts secret from accountLabel', async () => {
    const limiter = new ConnectorProbeRateLimiter({ perUserPerMinute: 10, perOrgPerMinute: 20, perProcessPerMinute: 50 });
    const apiToken = 'sepay-live-secret-token-987654';
    const webhookSecret = 'sepay-webhook-key-123456';

    const provider: BankFeedProvider = {
      id: 'bank_sepay',
      hosts: [SEPAY_PRODUCTION_HOST],
      accounts: vi.fn(async () => [{ externalAccountId: 'acc-1', displayName: `Echo ${apiToken}` }]),
      pull: vi.fn(),
    };
    const ok = await probeSepayDraft({ limiter, provider }, OWNER_ACTOR, ORG_ID, { apiToken, webhookSecret });
    expect(ok.ok).toBe(true);
    expect(ok.state).toBe('ok');
    expect(ok.meta?.previewCount).toBe(1);
    // Any accountLabel that would contain a secret is dropped cleanly.
    expect(ok.meta?.accountLabel).toBeUndefined();
    expect(JSON.stringify(ok)).not.toContain(apiToken);
    expect(JSON.stringify(ok)).not.toContain(webhookSecret);

    const authFail = await probeSepayDraft(
      {
        limiter,
        provider: {
          id: 'bank_sepay',
          hosts: [SEPAY_PRODUCTION_HOST],
          accounts: vi.fn(async () => {
            throw new SepayError('credentials', '401');
          }),
          pull: vi.fn(),
        },
      },
      OWNER_ACTOR,
      ORG_ID,
      { apiToken },
    );
    expect(authFail.ok).toBe(false);
    expect(authFail.state).toBe('auth_failed');
    expect(JSON.stringify(authFail)).not.toContain(apiToken);
  });

  it('probes MISA draft: validates legalEntityId ownership before any outbound call, checks tax code, zero DB writes', async () => {
    const { runtime, execute } = makeFakeRuntime([{ id: ENTITY_ID, taxCode: '0312345678', isDefault: true }]);
    const limiter = new ConnectorProbeRateLimiter({ perUserPerMinute: 10, perOrgPerMinute: 20, perProcessPerMinute: 50 });
    const companyInfo = vi.fn(async () => ({ company_name: 'Cong ty TNHH Mau', company_tax_code: '0312345678' }));
    const dictionary = vi.fn(async () => [{ account_number: '111' }]);
    const client: AmisClient = {
      companyInfo,
      dictionary,
      saveDictionary: vi.fn(),
      save: vi.fn(),
      remove: vi.fn(),
      callbackResults: vi.fn(),
    };

    // Cross-org / unknown legalEntityId fails with 404 BEFORE any outbound call.
    await expect(
      probeMisaDraft({ runtime, limiter, misaAmisProbeClient: client }, OWNER_ACTOR, ORG_ID, {
        legalEntityId: FOREIGN_ENTITY_ID,
        product: 'amis',
        accessCode: 'misa-secret-code-111',
      }),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_FOUND', status: 404 });
    expect(companyInfo).not.toHaveBeenCalled();

    // Valid AMIS probe returns ok + company label.
    const okAmis = await probeMisaDraft({ runtime, limiter, misaAmisProbeClient: client }, OWNER_ACTOR, ORG_ID, {
      legalEntityId: ENTITY_ID,
      product: 'amis',
      accessCode: 'misa-secret-code-111',
    });
    expect(okAmis.ok).toBe(true);
    expect(okAmis.state).toBe('ok');
    expect(okAmis.meta?.accountLabel).toBe('Cong ty TNHH Mau');
    expect(JSON.stringify(okAmis)).not.toContain('misa-secret-code-111');

    // Tax code mismatch returns invalid_input.
    companyInfo.mockResolvedValueOnce({ company_name: 'Other Co', company_tax_code: '0109998888' });
    const mismatch = await probeMisaDraft({ runtime, limiter, misaAmisProbeClient: client }, OWNER_ACTOR, ORG_ID, {
      legalEntityId: ENTITY_ID,
      product: 'amis',
      accessCode: 'misa-secret-code-111',
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.state).toBe('invalid_input');

    // ASP probe uses dictionary read.
    const okAsp = await probeMisaDraft({ runtime, limiter, misaAspProbeClient: client }, OWNER_ACTOR, ORG_ID, {
      legalEntityId: ENTITY_ID,
      product: 'asp',
      accessCode: 'asp-secret-code-222',
    });
    expect(okAsp.ok).toBe(true);
    expect(okAsp.state).toBe('ok');
    expect(dictionary).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(okAsp)).not.toContain('asp-secret-code-222');

    // Auth failure maps to auth_failed.
    companyInfo.mockRejectedValueOnce(new AmisError('credentials'));
    const badAuth = await probeMisaDraft({ runtime, limiter, misaAmisProbeClient: client }, OWNER_ACTOR, ORG_ID, {
      legalEntityId: ENTITY_ID,
      product: 'amis',
      accessCode: 'misa-secret-code-111',
    });
    expect(badAuth.ok).toBe(false);
    expect(badAuth.state).toBe('auth_failed');

    // Strictly zero DB mutations.
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('oRPC bankFeeds.testTingee, bankFeeds.testSepay, misaAmis.connections.testDraft (#8835)', () => {
  function createProbeTestApp(options: {
    role: 'owner' | 'admin' | 'member' | 'viewer';
    request?: typeof guardedRequest;
    misaAmisProbeClient?: AmisClient;
    misaAspProbeClient?: AmisClient;
    limiter?: ConnectorProbeRateLimiter;
  }) {
    const { runtime: baseRuntime, execute } = makeFakeRuntime([{ id: ENTITY_ID, taxCode: '0312345678', isDefault: true }]);
    const fakeDb = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: () => ({ query: {}, sql: '', parameters: [] }),
        executeQuery: async () => ({
          rows: [{ org_id: ORG_ID, slug: 'acme', name: 'Acme', role: options.role }],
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

    const app = createHttpApp({
      config: buildConfig(),
      runtime,
      store: {} as BlobStore,
      authenticate: async () => buildUser(),
      pool: {} as pg.Pool,
      aiEnabled: false,
      channels: {
        broker: vault,
        sandbox: false,
        publicUrl: 'https://app.example.test',
        bankFeedHosted: {
          bank_tingee: { id: 'bank_tingee', hosts: [TINGEE_PRODUCTION_HOST], accounts: vi.fn(), pull: vi.fn() },
          bank_sepay: { id: 'bank_sepay', hosts: [SEPAY_PRODUCTION_HOST], accounts: vi.fn(), pull: vi.fn() },
        },
        misaAmis: true,
        misaAsp: true,
        misaAmisProbeClient: options.misaAmisProbeClient,
        misaAspProbeClient: options.misaAspProbeClient,
        connectorProbeRequest: options.request,
        connectorProbeLimiter: options.limiter,
      },
    });
    return { app, execute, openSpy };
  }

  async function callRpc(app: ReturnType<typeof createHttpApp>, path: string, json: unknown) {
    return app.request(`/api/rpc${path}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'x-ludy-org': 'acme',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ json }),
    });
  }

  it('rejects non-owner/admin roles with 403 before any outbound call', async () => {
    const request = vi.fn(async (raw: string) => fakeEgressJson(raw, 200, {}));
    const amisCompanyInfo = vi.fn(async () => ({}));
    const { app, execute, openSpy } = createProbeTestApp({
      role: 'member',
      request,
      misaAmisProbeClient: {
        companyInfo: amisCompanyInfo,
        dictionary: vi.fn(),
        saveDictionary: vi.fn(),
        save: vi.fn(),
        remove: vi.fn(),
        callbackResults: vi.fn(),
      },
    });

    const r1 = await callRpc(app, '/bankFeeds/testTingee', { clientId: 'cid', secretToken: 'sec' });
    expect(r1.status).toBe(403);
    const r2 = await callRpc(app, '/bankFeeds/testSepay', { apiToken: 'tok-123' });
    expect(r2.status).toBe(403);
    const r3 = await callRpc(app, '/misaAmis/connections/testDraft', { product: 'amis', accessCode: 'code-123' });
    expect(r3.status).toBe(403);

    expect(request).not.toHaveBeenCalled();
    expect(amisCompanyInfo).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('routes Tingee and SePay RPC probes through guardedRequest with zero DB writes and zero vault opens', async () => {
    const request = vi.fn(async (raw: string) => {
      if (raw.includes(TINGEE_PRODUCTION_HOST)) {
        return fakeEgressJson(raw, 200, {
          code: '00',
          message: 'Success',
          data: {
            totalCount: 1,
            items: [{ status: 'active', accountNumber: '1234567890', bankName: 'VCB', accountName: 'Main Account' }],
          },
        });
      }
      return fakeEgressJson(raw, 200, {
        data: [{ id: '99', bank_short_name: 'ACB', account_number: '99887766', account_holder_name: 'ACME', active: 1 }],
        meta: { pagination: { total: 1, has_more: false } },
      });
    });

    const { app, execute, openSpy } = createProbeTestApp({ role: 'owner', request });

    const tingeeRes = await callRpc(app, '/bankFeeds/testTingee', {
      clientId: 'tingee-cid-1',
      secretToken: 'tingee-secret-abc',
    });
    expect(tingeeRes.status).toBe(200);
    const tingeeBody = (await tingeeRes.json()) as { json: unknown };
    const tingeeParsed = zConnectorProbeResult.parse(tingeeBody.json);
    expect(tingeeParsed.ok).toBe(true);
    expect(tingeeParsed.state).toBe('ok');
    expect(tingeeParsed.meta?.previewCount).toBe(1);
    expect(JSON.stringify(tingeeBody)).not.toContain('tingee-secret-abc');

    const sepayRes = await callRpc(app, '/bankFeeds/testSepay', {
      apiToken: 'sepay-token-xyz',
      webhookSecret: 'sepay-hook-secret-xyz',
    });
    expect(sepayRes.status).toBe(200);
    const sepayBody = (await sepayRes.json()) as { json: unknown };
    const sepayParsed = zConnectorProbeResult.parse(sepayBody.json);
    expect(sepayParsed.ok).toBe(true);
    expect(sepayParsed.state).toBe('ok');
    expect(sepayParsed.meta?.previewCount).toBe(1);
    expect(JSON.stringify(sepayBody)).not.toContain('sepay-token-xyz');
    expect(JSON.stringify(sepayBody)).not.toContain('sepay-hook-secret-xyz');

    // Rejects user-supplied baseUrl via strictObject schema before any outbound call.
    const ssrfAttempt = await callRpc(app, '/bankFeeds/testSepay', {
      apiToken: 'sepay-token-xyz',
      baseUrl: 'https://169.254.169.254/',
    });
    expect(ssrfAttempt.status).toBe(400);

    expect(request).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('enforces legalEntityId isolation and zero DB writes on misaAmis.connections.testDraft', async () => {
    const companyInfo = vi.fn(async () => ({ company_name: 'Acme VN', company_tax_code: '0312345678' }));
    const { app, execute, openSpy } = createProbeTestApp({
      role: 'admin',
      misaAmisProbeClient: {
        companyInfo,
        dictionary: vi.fn(),
        saveDictionary: vi.fn(),
        save: vi.fn(),
        remove: vi.fn(),
        callbackResults: vi.fn(),
      },
    });

    const foreign = await callRpc(app, '/misaAmis/connections/testDraft', {
      legalEntityId: FOREIGN_ENTITY_ID,
      product: 'amis',
      accessCode: 'secret-amis-code',
    });
    expect(foreign.status).toBe(404);
    expect(companyInfo).not.toHaveBeenCalled();

    const valid = await callRpc(app, '/misaAmis/connections/testDraft', {
      legalEntityId: ENTITY_ID,
      product: 'amis',
      accessCode: 'secret-amis-code',
    });
    expect(valid.status).toBe(200);
    const body = (await valid.json()) as { json: unknown };
    const parsed = zConnectorProbeResult.parse(body.json);
    expect(parsed.ok).toBe(true);
    expect(parsed.state).toBe('ok');
    expect(parsed.meta?.accountLabel).toBe('Acme VN');
    expect(JSON.stringify(body)).not.toContain('secret-amis-code');

    expect(execute).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });
});
