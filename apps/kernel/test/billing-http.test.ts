// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Slice 1A (#12738): open-core signed HTTP Billing adapter, config.ts env validation,
// and discriminated Billing.snapshot() / selfHostBilling contract.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import {
  BILLING_HEADER_EXPIRES_AT,
  BILLING_HEADER_KEY_ID,
  BILLING_HEADER_SIGNATURE,
  BILLING_HEADER_TIMESTAMP,
  ENTITLEMENT_MAX_BODY_BYTES,
  ENTITLEMENT_RETRY_MS,
  ENTITLEMENT_STALE_MAX_MS,
  ENTITLEMENT_TTL_MS,
  buildBillingRequestCanonical,
  buildBillingResponseCanonical,
  createHttpBillingAdapter,
  sha256Hex,
  signBillingCanonical,
  type BillingHttpConfig,
} from '../src/billing-http.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { defaultAdapters, failOpenHttpBilling, selfHostBilling } from '../src/kernel.ts';

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';
const ACTIVE_KEY_ID = 'key-2026-12';
const ACTIVE_SECRET = 'unit-test-active-billing-secret-00000000';
const PREV_KEY_ID = 'key-2026-11';
const PREV_SECRET = 'unit-test-previous-billing-secret-111111';
const BASE_URL = 'https://billing.example.test/v1/entitlements';

const BASE_ENV = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
  AUTH_ISSUER: 'crove-auth',
};

const VALID_BILLING_ENV = {
  BILLING_ENTITLEMENTS_URL: BASE_URL,
  BILLING_ENTITLEMENTS_KEY_ID: ACTIVE_KEY_ID,
  BILLING_ENTITLEMENTS_SECRET: ACTIVE_SECRET,
  BILLING_AI_CURRENCY: 'VND',
};

function makeConfig(overrides: Partial<BillingHttpConfig> = {}): BillingHttpConfig {
  return {
    baseUrl: BASE_URL,
    keyId: ACTIVE_KEY_ID,
    secret: ACTIVE_SECRET,
    previousKeyId: PREV_KEY_ID,
    previousSecret: PREV_SECRET,
    aiCurrency: 'VND',
    ...overrides,
  };
}

function makePayload(nowMs: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    orgId: ORG_A,
    planKey: 'starter_sme',
    subscriptionStatus: 'active',
    modules: ['full'],
    quotas: {
      seats: { hard: 5 },
      esignEnvelopesPerMonth: { soft: 25, hard: 40 },
      outboundEmailsPerMonth: { soft: 2000, hard: 3000 },
      storageBytes: { soft: 10_737_418_240, hard: 16_106_127_360 },
    },
    aiBudget: {
      currency: 'VND',
      billingPeriod: '2026-12',
      monthlyCap: '80000.000000',
      topUpBalance: '150000.000000',
      topUpDeductedThisPeriod: '0.000000',
      topUpExpiresAt: new Date(nowMs + 365 * 86_400_000).toISOString(),
    },
    coworkers: [
      { key: 'gm', active: true, source: 'included', trialEndsAt: null },
      { key: 'finance', active: true, source: 'addon', trialEndsAt: null },
      { key: 'sales', active: false, source: 'none', trialEndsAt: null },
      { key: 'marketing', active: false, source: 'none', trialEndsAt: null },
    ],
    foundingCohort: {
      member: true,
      trialEndsAt: new Date(nowMs + 90 * 86_400_000).toISOString(),
    },
    generatedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 3_600_000).toISOString(),
    ...overrides,
  };
}

function signed200(
  payload: unknown,
  opts: {
    nowMs: number;
    orgId?: string;
    keyId?: string;
    secret?: string;
    etag?: string;
    timestampSec?: number;
    signatureOverride?: string;
  },
): Response {
  const bodyStr = JSON.stringify(payload);
  const bodyBuf = Buffer.from(bodyStr, 'utf8');
  const orgId = (opts.orgId ?? ORG_A).toLowerCase();
  const keyId = opts.keyId ?? ACTIVE_KEY_ID;
  const secret = opts.secret ?? ACTIVE_SECRET;
  const ts = String(opts.timestampSec ?? Math.floor(opts.nowMs / 1000));
  const canonical = buildBillingResponseCanonical(200, orgId, ts, sha256Hex(bodyBuf));
  const signature = opts.signatureOverride ?? signBillingCanonical(secret, canonical);
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    [BILLING_HEADER_KEY_ID]: keyId,
    [BILLING_HEADER_TIMESTAMP]: ts,
    [BILLING_HEADER_SIGNATURE]: signature,
  };
  if (opts.etag) headers.etag = opts.etag;
  return new Response(bodyBuf, { status: 200, headers });
}

function signed304(opts: {
  nowMs: number;
  orgId?: string;
  etag: string;
  keyId?: string;
  secret?: string;
  expiresAtHeader?: string;
  signatureOverride?: string;
}): Response {
  const orgId = (opts.orgId ?? ORG_A).toLowerCase();
  const keyId = opts.keyId ?? ACTIVE_KEY_ID;
  const secret = opts.secret ?? ACTIVE_SECRET;
  const ts = String(Math.floor(opts.nowMs / 1000));
  const canonical = buildBillingResponseCanonical(304, orgId, ts, opts.etag, opts.expiresAtHeader ?? null);
  const signature = opts.signatureOverride ?? signBillingCanonical(secret, canonical);
  const headers: Record<string, string> = {
    etag: opts.etag,
    [BILLING_HEADER_KEY_ID]: keyId,
    [BILLING_HEADER_TIMESTAMP]: ts,
    [BILLING_HEADER_SIGNATURE]: signature,
  };
  if (opts.expiresAtHeader) headers[BILLING_HEADER_EXPIRES_AT] = opts.expiresAtHeader;
  return new Response(null, { status: 304, headers });
}

describe('selfHostBilling and defaultAdapters wiring', () => {
  it('returns full entitlements and self_host snapshot by default', async () => {
    expect(await selfHostBilling.entitlements(ORG_A)).toEqual(['full']);
    expect(await selfHostBilling.snapshot?.(ORG_A)).toEqual({ kind: 'self_host' });
    expect(() => selfHostBilling.invalidate?.(ORG_A)).not.toThrow();

    const adapters = defaultAdapters(loadConfig(BASE_ENV));
    expect(adapters.billing).toBe(selfHostBilling);
  });

  it('wires HTTP billing adapter in defaultAdapters when BILLING_ENTITLEMENTS_URL is configured', () => {
    const adapters = defaultAdapters(loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV }));
    expect(adapters.billing).toBeDefined();
    expect(adapters.billing).not.toBe(selfHostBilling);
    expect(typeof adapters.billing?.snapshot).toBe('function');
    expect(typeof adapters.billing?.invalidate).toBe('function');
  });
});

describe('createHttpBillingAdapter', () => {
  it('signs outbound requests, verifies signed 200 responses, and filters unknown module keys', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');
    const warnings: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`${BASE_URL}/${ORG_A}`);
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      expect(headers.get('accept')).toBe('application/json');
      expect(headers.get(BILLING_HEADER_KEY_ID)).toBe(ACTIVE_KEY_ID);
      const ts = headers.get(BILLING_HEADER_TIMESTAMP) ?? '';
      expect(ts).toBe(String(Math.floor(nowMs / 1000)));
      const expectedSig = signBillingCanonical(
        ACTIVE_SECRET,
        buildBillingRequestCanonical(`/v1/entitlements/${ORG_A}`, ORG_A, ts),
      );
      expect(headers.get(BILLING_HEADER_SIGNATURE)).toBe(expectedSig);
      return signed200(
        makePayload(nowMs, { modules: ['finance', 'unknown_mod', 'crm', 'finance'] }),
        { nowMs, etag: '"v1-abc"' },
      );
    });

    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      warn: (msg) => warnings.push(msg),
    });

    const res = await adapter.snapshot(ORG_A.toUpperCase());
    expect(res.kind).toBe('fresh');
    if (res.kind !== 'fresh') throw new Error('expected fresh');
    expect(res.snapshot.orgId).toBe(ORG_A);
    expect(res.snapshot.modules).toEqual(['finance', 'crm']);
    expect(res.fetchedAt).toBe(nowMs);
    expect(warnings.some((w) => w.includes('unknown_mod'))).toBe(true);

    // Served from 60s cache with zero additional fetches.
    expect(await adapter.entitlements(ORG_A)).toEqual(['finance', 'crm']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('supports dual-key kid rotation with previousKeyId and previousSecret', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');
    const fetchMock = vi.fn(async () =>
      signed200(makePayload(nowMs), { nowMs, keyId: PREV_KEY_ID, secret: PREV_SECRET }),
    );
    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    const res = await adapter.snapshot(ORG_A);
    expect(res.kind).toBe('fresh');
  });

  it('rejects non-UUID orgId without making any network call', async () => {
    const fetchMock = vi.fn();
    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(adapter.entitlements('../other-org')).rejects.toThrow(/canonical UUID/);
    expect(await adapter.snapshot('../other-org')).toEqual({ kind: 'unavailable', reason: 'invalid_org_id' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects tampered signature, unknown kid, forged orgId, currency mismatch, and replay window violations', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');

    const cases: Array<{ name: string; response: () => Response; expectedReason: string }> = [
      {
        name: 'tampered signature',
        response: () => signed200(makePayload(nowMs), { nowMs, signatureOverride: `v1=${'a'.repeat(64)}` }),
        expectedReason: 'invalid_signature',
      },
      {
        name: 'unknown key id',
        response: () => signed200(makePayload(nowMs), { nowMs, keyId: 'unknown-kid' }),
        expectedReason: 'invalid_signature',
      },
      {
        name: 'forged orgId',
        response: () => signed200(makePayload(nowMs, { orgId: ORG_B }), { nowMs, orgId: ORG_A }),
        expectedReason: 'org_mismatch',
      },
      {
        name: 'currency mismatch',
        response: () =>
          signed200(
            makePayload(nowMs, {
              aiBudget: {
                currency: 'USD',
                billingPeriod: '2026-12',
                monthlyCap: '3.00',
                topUpBalance: '0',
                topUpDeductedThisPeriod: '0',
                topUpExpiresAt: null,
              },
            }),
            { nowMs },
          ),
        expectedReason: 'currency_mismatch',
      },
      {
        name: 'timestamp too old (>300s)',
        response: () => signed200(makePayload(nowMs), { nowMs, timestampSec: Math.floor(nowMs / 1000) - 301 }),
        expectedReason: 'replay_window',
      },
      {
        name: 'timestamp too far in future (>300s)',
        response: () => signed200(makePayload(nowMs), { nowMs, timestampSec: Math.floor(nowMs / 1000) + 301 }),
        expectedReason: 'replay_window',
      },
      {
        name: 'invalid decimal money field',
        response: () =>
          signed200(
            makePayload(nowMs, {
              aiBudget: {
                currency: 'VND',
                billingPeriod: '2026-12',
                monthlyCap: -50,
                topUpBalance: '0',
                topUpDeductedThisPeriod: '0',
                topUpExpiresAt: null,
              },
            }),
            { nowMs },
          ),
        expectedReason: 'schema_invalid',
      },
      {
        name: '404 not found never synthesizes empty modules',
        response: () => new Response(null, { status: 404 }),
        expectedReason: 'not_found',
      },
    ];

    for (const tc of cases) {
      const adapter = createHttpBillingAdapter(makeConfig(), {
        fetch: (async () => tc.response()) as unknown as typeof fetch,
        now: () => nowMs,
      });
      const result = await adapter.snapshot(ORG_A);
      expect(result, tc.name).toEqual({ kind: 'unavailable', reason: tc.expectedReason });
    }
  });

  it('logs ALERT billing_auth_error on 401/403 and throws on entitlements()', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');
    const errors: string[] = [];
    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: (async () => new Response(null, { status: 403 })) as unknown as typeof fetch,
      now: () => nowMs,
      error: (msg) => errors.push(msg),
    });

    await expect(adapter.entitlements(ORG_A)).rejects.toThrow(/HTTP 403/);
    expect(errors.some((line) => line.includes('billing_auth_error') && line.includes('403'))).toBe(true);
  });

  it('supports ETag / 304 Not Modified revalidation and retries without If-None-Match when expired', async () => {
    let nowMs = Date.parse('2026-12-25T10:00:00Z');
    let callCount = 0;
    const seenIfNoneMatch: Array<string | null> = [];

    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const headers = new Headers(init?.headers);
      seenIfNoneMatch.push(headers.get('if-none-match'));
      if (callCount === 1) {
        return signed200(
          makePayload(nowMs, { expiresAt: new Date(nowMs + 120_000).toISOString() }),
          { nowMs, etag: '"v1-etag-1"' },
        );
      }
      if (callCount === 2) {
        return signed304({ nowMs, etag: '"v1-etag-1"' });
      }
      if (callCount === 3) {
        // Snapshot has now passed expiresAt; 304 should trigger retry without If-None-Match.
        return signed304({ nowMs, etag: '"v1-etag-1"' });
      }
      return signed200(
        makePayload(nowMs, { planKey: 'growth_sme', expiresAt: new Date(nowMs + 3_600_000).toISOString() }),
        { nowMs, etag: '"v1-etag-2"' },
      );
    });

    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    const first = await adapter.snapshot(ORG_A);
    expect(first.kind).toBe('fresh');

    // Advance past 60s TTL (still before 120s expiresAt) -> 304 extends freshness.
    nowMs += ENTITLEMENT_TTL_MS + 1_000;
    const second = await adapter.snapshot(ORG_A);
    expect(second.kind).toBe('fresh');
    expect(seenIfNoneMatch).toEqual([null, '"v1-etag-1"']);

    // Advance past 120s expiresAt -> 304 rejected and retried without If-None-Match -> fresh 200 OK.
    nowMs += 70_000;
    const third = await adapter.snapshot(ORG_A);
    expect(third.kind).toBe('fresh');
    if (third.kind !== 'fresh') throw new Error('expected fresh');
    expect(third.snapshot.planKey).toBe('growth_sme');
    expect(seenIfNoneMatch).toEqual([null, '"v1-etag-1"', '"v1-etag-1"', null]);
  });

  it('deduplicates concurrent inflight fetches per org', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    const p1 = adapter.snapshot(ORG_A);
    const p2 = adapter.snapshot(ORG_A);
    const p3 = adapter.entitlements(ORG_A);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(signed200(makePayload(nowMs), { nowMs }));
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.kind).toBe('fresh');
    expect(r2.kind).toBe('fresh');
    expect(r3).toEqual(['full']);
  });

  it('serves stale snapshot up to 24h during outage while entitlements() throws, with 10s failure backoff', async () => {
    let nowMs = Date.parse('2026-12-25T10:00:00Z');
    let shouldFail = false;
    const fetchMock = vi.fn(async () => {
      if (shouldFail) return new Response(null, { status: 503 });
      return signed200(
        makePayload(nowMs, { expiresAt: new Date(nowMs + 300_000).toISOString() }),
        { nowMs, etag: '"v1-lkg"' },
      );
    });

    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    expect((await adapter.snapshot(ORG_A)).kind).toBe('fresh');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Trigger outage well past expiresAt and even after 48h of idle time: stale window starts at outage start.
    shouldFail = true;
    nowMs += 48 * 3_600_000;
    const outageStartMs = nowMs;
    const stale1 = await adapter.snapshot(ORG_A);
    expect(stale1.kind).toBe('stale');
    if (stale1.kind !== 'stale') throw new Error('expected stale');
    expect(stale1.staleSince).toBe(new Date(outageStartMs).toISOString());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Within 10s failure backoff: no new upstream call, snapshot stays stale, entitlements throws.
    nowMs += ENTITLEMENT_RETRY_MS - 1_000;
    expect((await adapter.snapshot(ORG_A)).kind).toBe('stale');
    await expect(adapter.entitlements(ORG_A)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Past 24h from outage start: snapshot transitions to unavailable.
    nowMs = outageStartMs + ENTITLEMENT_STALE_MAX_MS + 1_000;
    const unavail = await adapter.snapshot(ORG_A);
    expect(unavail).toEqual({ kind: 'unavailable', reason: 'http_503' });
  });

  it('bypasses cache on Vietnam month rollover and zeroes prior-month topUpDeductedThisPeriod', async () => {
    // 2026-12-31T16:59:50Z is 2026-12-31 23:59:50 Asia/Ho_Chi_Minh (month 2026-12).
    let nowMs = Date.parse('2026-12-31T16:59:50Z');
    const warnings: string[] = [];
    const fetchMock = vi.fn(async () =>
      signed200(
        makePayload(nowMs, {
          aiBudget: {
            currency: 'VND',
            billingPeriod: '2026-12',
            monthlyCap: '80000',
            topUpBalance: '50000',
            topUpDeductedThisPeriod: '25000',
            topUpExpiresAt: null,
          },
        }),
        { nowMs, etag: '"v1-dec"' },
      ),
    );

    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      warn: (msg) => warnings.push(msg),
    });

    const dec = await adapter.snapshot(ORG_A);
    expect(dec.kind).toBe('fresh');
    if (dec.kind !== 'fresh') throw new Error('expected fresh');
    expect(dec.snapshot.aiBudget.topUpDeductedThisPeriod).toBe('25000');

    // Advance 20s -> 2027-01-01 00:00:10 Asia/Ho_Chi_Minh (still within 60s TTL, but new month 2027-01).
    nowMs += 20_000;
    const jan = await adapter.snapshot(ORG_A);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(jan.kind).toBe('fresh');
    if (jan.kind !== 'fresh') throw new Error('expected fresh');
    expect(jan.snapshot.aiBudget.topUpDeductedThisPeriod).toBe('0');
    expect(warnings.some((w) => w.includes('month rollover'))).toBe(true);

    // Subsequent call within ENTITLEMENT_RETRY_MS uses the short-cached rollover snapshot instead of hammering upstream.
    nowMs += 2_000;
    const janCached = await adapter.snapshot(ORG_A);
    expect(janCached.kind === 'fresh' && janCached.snapshot.aiBudget.topUpDeductedThisPeriod).toBe('0');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After ENTITLEMENT_RETRY_MS, refetches again to check if billing rolled over.
    nowMs += ENTITLEMENT_RETRY_MS;
    await adapter.snapshot(ORG_A);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('refetches without If-None-Match when 304 returns a mismatched ETag', async () => {
    let nowMs = Date.parse('2026-12-25T10:00:00Z');
    let calls = 0;
    const seenIfNoneMatch: Array<string | null> = [];
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      seenIfNoneMatch.push(new Headers(init?.headers).get('if-none-match'));
      if (calls === 1) {
        return signed200(makePayload(nowMs, { planKey: 'free_opc' }), { nowMs, etag: '"v1-old"' });
      }
      if (calls === 2) {
        return signed304({ nowMs, etag: '"v1-different"' });
      }
      return signed200(makePayload(nowMs, { planKey: 'scale_sme' }), { nowMs, etag: '"v1-different"' });
    });

    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    expect((await adapter.snapshot(ORG_A)).kind).toBe('fresh');
    nowMs += ENTITLEMENT_TTL_MS + 1_000;
    const refreshed = await adapter.snapshot(ORG_A);
    expect(refreshed.kind === 'fresh' && refreshed.snapshot.planKey).toBe('scale_sme');
    expect(seenIfNoneMatch).toEqual([null, '"v1-old"', null]);
  });

  it('enforces single deadline timeout across stalled response body stream', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');
    const fetchMock = vi.fn(async () => {
      const stalledBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
          // Never closes or sends remaining bytes.
        },
      });
      return new Response(stalledBody, { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      timeoutMs: 30,
    });

    const result = await adapter.snapshot(ORG_A);
    expect(result).toEqual({ kind: 'unavailable', reason: 'timeout' });
  });

  it('caches accepted clock-skewed expiresAt responses for ENTITLEMENT_RETRY_MS instead of hammering upstream', async () => {
    let nowMs = Date.parse('2026-12-25T10:00:00Z');
    const fetchMock = vi.fn(async () =>
      signed200(
        makePayload(nowMs, { expiresAt: new Date(nowMs - 30_000).toISOString() }),
        { nowMs },
      ),
    );
    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    expect((await adapter.snapshot(ORG_A)).kind).toBe('fresh');
    nowMs += 2_000;
    expect((await adapter.snapshot(ORG_A)).kind).toBe('fresh');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    nowMs += ENTITLEMENT_RETRY_MS;
    expect((await adapter.snapshot(ORG_A)).kind).toBe('fresh');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('failOpenHttpBilling serves cached LKG on outage and falls back to full on cold outage', async () => {
    let nowMs = Date.parse('2026-12-25T10:00:00Z');
    let fail = true;
    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: (async () => {
        if (fail) return new Response(null, { status: 503 });
        return signed200(makePayload(nowMs, { modules: ['sign', 'finance'] }), { nowMs });
      }) as unknown as typeof fetch,
      now: () => nowMs,
    });

    const httpBilling = failOpenHttpBilling(adapter);
    // Cold outage fails open to ['full'] while raw adapter.entitlements() still throws.
    expect(await httpBilling.entitlements(ORG_A)).toEqual(['full']);
    await expect(adapter.entitlements(ORG_A)).rejects.toThrow();

    // After recovery, caches ['sign', 'finance'].
    fail = false;
    nowMs += ENTITLEMENT_RETRY_MS + 1_000;
    expect(await httpBilling.entitlements(ORG_A)).toEqual(['sign', 'finance']);

    // Subsequent outage serves last-known-good ['sign', 'finance'] instead of 500 or ['full'].
    fail = true;
    nowMs += ENTITLEMENT_TTL_MS + 1_000;
    expect(await httpBilling.entitlements(ORG_A)).toEqual(['sign', 'finance']);
    await expect(adapter.entitlements(ORG_A)).rejects.toThrow();

    // Even past the 24h snapshot stale window, direct HTTP routes retain last-known modules and never widen to ['full'].
    nowMs += ENTITLEMENT_STALE_MAX_MS + ENTITLEMENT_RETRY_MS + 1_000;
    expect(await httpBilling.entitlements(ORG_A)).toEqual(['sign', 'finance']);

    // Explicit invalidate forces immediate refetch while retaining last-known modules during outage (never widening to ['full']).
    httpBilling.invalidate?.(ORG_A);
    expect(await httpBilling.entitlements(ORG_A)).toEqual(['sign', 'finance']);
  });

  it('logs sanitized failure reason on refresh failure without leaking secrets or URLs', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');
    const warnings: string[] = [];
    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: (async () =>
        signed200(makePayload(nowMs), { nowMs, signatureOverride: `v1=${'0'.repeat(64)}` })) as unknown as typeof fetch,
      now: () => nowMs,
      warn: (msg) => warnings.push(msg),
    });

    expect(await adapter.snapshot(ORG_A)).toEqual({ kind: 'unavailable', reason: 'invalid_signature' });
    expect(warnings.some((w) => w.includes('reason=invalid_signature') && w.includes(ORG_A))).toBe(true);
    expect(warnings.every((w) => !w.includes(ACTIVE_SECRET) && !w.includes(BASE_URL))).toBe(true);
  });

  it('zeroes prior-month topUpDeductedThisPeriod on stale fallback across Vietnam month rollover', async () => {
    let nowMs = Date.parse('2026-12-31T16:59:50Z');
    let fail = false;
    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: (async () => {
        if (fail) return new Response(null, { status: 503 });
        return signed200(
          makePayload(nowMs, {
            aiBudget: {
              currency: 'VND',
              billingPeriod: '2026-12',
              monthlyCap: '80000',
              topUpBalance: '50000',
              topUpDeductedThisPeriod: '25000',
              topUpExpiresAt: null,
            },
          }),
          { nowMs },
        );
      }) as unknown as typeof fetch,
      now: () => nowMs,
    });

    const dec = await adapter.snapshot(ORG_A);
    expect(dec.kind === 'fresh' && dec.snapshot.aiBudget.topUpDeductedThisPeriod).toBe('25000');

    fail = true;
    nowMs += 20_000;
    const staleJan = await adapter.snapshot(ORG_A);
    expect(staleJan.kind).toBe('stale');
    if (staleJan.kind !== 'stale') throw new Error('expected stale');
    expect(staleJan.snapshot.aiBudget.topUpDeductedThisPeriod).toBe('0');

    // Backoff stale hit also returns zeroed prior-month topUpDeductedThisPeriod.
    nowMs += 1_000;
    const backoffStale = await adapter.snapshot(ORG_A);
    expect(backoffStale.kind === 'stale' && backoffStale.snapshot.aiBudget.topUpDeductedThisPeriod).toBe('0');
  });

  it('evicts inflight promise on invalidate() so post-invalidation callers fetch fresh state', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');
    const resolvers: Array<(res: Response) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });

    const oldPromise = adapter.snapshot(ORG_A);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    adapter.invalidate(ORG_A);
    const newPromise = adapter.snapshot(ORG_A);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Resolve the newer request first with upgraded plan, then the superseded request with old plan.
    resolvers[1]?.(signed200(makePayload(nowMs, { planKey: 'growth_sme' }), { nowMs }));
    const newer = await newPromise;
    expect(newer.kind === 'fresh' && newer.snapshot.planKey).toBe('growth_sme');

    resolvers[0]?.(signed200(makePayload(nowMs, { planKey: 'free_opc' }), { nowMs }));
    await oldPromise;

    // Cache must retain growth_sme and not be overwritten by the superseded pre-invalidation response.
    const cached = await adapter.snapshot(ORG_A);
    expect(cached.kind === 'fresh' && cached.snapshot.planKey).toBe('growth_sme');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('enforces 64 KiB body cap, refuses redirects, and respects invalidate()', async () => {
    const nowMs = Date.parse('2026-12-25T10:00:00Z');

    // Oversized body (> 64 KiB).
    const oversized = createHttpBillingAdapter(makeConfig(), {
      fetch: (async () =>
        new Response('x'.repeat(ENTITLEMENT_MAX_BODY_BYTES + 1), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(await oversized.snapshot(ORG_A)).toEqual({ kind: 'unavailable', reason: 'too_large' });

    // Redirect response refused.
    const redirected = createHttpBillingAdapter(makeConfig(), {
      fetch: (async () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })) as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(await redirected.snapshot(ORG_A)).toEqual({ kind: 'unavailable', reason: 'redirect_refused' });

    // Invalidation forces refetch.
    let calls = 0;
    const adapter = createHttpBillingAdapter(makeConfig(), {
      fetch: (async () => {
        calls += 1;
        return signed200(makePayload(nowMs, { planKey: calls === 1 ? 'free_opc' : 'growth_sme' }), { nowMs });
      }) as unknown as typeof fetch,
      now: () => nowMs,
    });
    const before = await adapter.snapshot(ORG_A);
    expect(before.kind === 'fresh' && before.snapshot.planKey).toBe('free_opc');
    adapter.invalidate(ORG_A);
    const after = await adapter.snapshot(ORG_A);
    expect(after.kind === 'fresh' && after.snapshot.planKey).toBe('growth_sme');
    expect(calls).toBe(2);
  });
});

describe('BILLING_* boot config validation', () => {
  it('accepts unset billing settings (self-host) and valid https billing config', () => {
    const selfHost = loadConfig(BASE_ENV);
    expect(selfHost.BILLING_ENTITLEMENTS_URL).toBeUndefined();

    const hosted = loadConfig({
      ...BASE_ENV,
      ...VALID_BILLING_ENV,
      BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID: PREV_KEY_ID,
      BILLING_ENTITLEMENTS_PREVIOUS_SECRET: PREV_SECRET,
      BILLING_USAGE_REPORT_URL: 'https://billing.example.test/v1/usage/ai-overage',
    });
    expect(hosted.BILLING_ENTITLEMENTS_URL).toBe(BASE_URL);
    expect(hosted.BILLING_AI_CURRENCY).toBe('VND');
  });

  it('fails fast on missing required fields, bad URLs, non-test http, or invalid rotation pairs', () => {
    expect(() => loadConfig({ ...BASE_ENV, BILLING_ENTITLEMENTS_URL: BASE_URL })).toThrow(/BILLING_ENTITLEMENTS_KEY_ID/);
    expect(() =>
      loadConfig({ ...BASE_ENV, BILLING_ENTITLEMENTS_URL: BASE_URL, BILLING_ENTITLEMENTS_KEY_ID: ACTIVE_KEY_ID }),
    ).toThrow(/BILLING_ENTITLEMENTS_SECRET/);
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        BILLING_ENTITLEMENTS_URL: BASE_URL,
        BILLING_ENTITLEMENTS_KEY_ID: ACTIVE_KEY_ID,
        BILLING_ENTITLEMENTS_SECRET: ACTIVE_SECRET,
      }),
    ).toThrow(/BILLING_AI_CURRENCY/);
    expect(() => loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, BILLING_AI_CURRENCY: 'EUR' })).toThrow(
      /BILLING_AI_CURRENCY/,
    );

    // Rejects http unless NODE_ENV=test with loopback.
    expect(() =>
      loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, BILLING_ENTITLEMENTS_URL: 'http://127.0.0.1:4010/v1/entitlements' }),
    ).toThrow(/must use https/);
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        ...VALID_BILLING_ENV,
        NODE_ENV: 'test',
        BILLING_ENTITLEMENTS_URL: 'http://billing.example.test/v1/entitlements',
      }),
    ).toThrow(/must use https/);
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        ...VALID_BILLING_ENV,
        NODE_ENV: 'test',
        BILLING_ENTITLEMENTS_URL: 'http://127.0.0.1:4010/v1/entitlements',
      }),
    ).not.toThrow();

    // Rejects query string, userinfo, and fragment.
    expect(() =>
      loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, BILLING_ENTITLEMENTS_URL: `${BASE_URL}?foo=1` }),
    ).toThrow(/query string/);
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        ...VALID_BILLING_ENV,
        BILLING_ENTITLEMENTS_URL: 'https://user:pass@billing.example.test/v1/entitlements',
      }),
    ).toThrow(/userinfo/);
    expect(() =>
      loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, BILLING_ENTITLEMENTS_URL: `${BASE_URL}#frag` }),
    ).toThrow(/fragment/);

    // Previous key pair validation.
    expect(() =>
      loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID: PREV_KEY_ID }),
    ).toThrow(/both BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID and BILLING_ENTITLEMENTS_PREVIOUS_SECRET/);
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        ...VALID_BILLING_ENV,
        BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID: ACTIVE_KEY_ID,
        BILLING_ENTITLEMENTS_PREVIOUS_SECRET: PREV_SECRET,
      }),
    ).toThrow(/must differ from BILLING_ENTITLEMENTS_KEY_ID/);
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        ...VALID_BILLING_ENV,
        BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID: PREV_KEY_ID,
        BILLING_ENTITLEMENTS_PREVIOUS_SECRET: ACTIVE_SECRET,
      }),
    ).toThrow(/must differ from BILLING_ENTITLEMENTS_SECRET/);

    // Usage report URL requires BILLING_ENTITLEMENTS_URL and same https rules.
    expect(() =>
      loadConfig({ ...BASE_ENV, BILLING_USAGE_REPORT_URL: 'https://billing.example.test/v1/usage' }),
    ).toThrow(/require BILLING_ENTITLEMENTS_URL/);
    expect(() =>
      loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, BILLING_USAGE_REPORT_URL: 'https://billing.example.test/v1/usage?x=1' }),
    ).toThrow(/query string/);
  });

  it('never exposes BILLING_* env vars or secrets in /api/config', async () => {
    const app = createHttpApp({
      config: loadConfig({
        ...BASE_ENV,
        ...VALID_BILLING_ENV,
        BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID: PREV_KEY_ID,
        BILLING_ENTITLEMENTS_PREVIOUS_SECRET: PREV_SECRET,
        BILLING_USAGE_REPORT_URL: 'https://billing.example.test/v1/usage/ai-overage',
        WEB_DIST: '/nonexistent',
      }),
      runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new Error('not used');
      },
      pool: {} as pg.Pool,
      aiEnabled: false,
    });
    const text = await (await app.request('/api/config')).text();
    expect(text).not.toContain('BILLING_');
    expect(text).not.toContain(ACTIVE_SECRET);
    expect(text).not.toContain(PREV_SECRET);
    expect(text).not.toContain('billing.example.test');
  });

  it('forwards all seven BILLING_* env vars in docker-compose.yml and documents them in .env.example', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    const envExample = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    for (const key of [
      'BILLING_ENTITLEMENTS_URL',
      'BILLING_ENTITLEMENTS_KEY_ID',
      'BILLING_ENTITLEMENTS_SECRET',
      'BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID',
      'BILLING_ENTITLEMENTS_PREVIOUS_SECRET',
      'BILLING_AI_CURRENCY',
      'BILLING_USAGE_REPORT_URL',
    ]) {
      expect(compose).toContain(`${key}: \${${key}:-}`);
      expect(envExample).toContain(key);
    }
  });
});
