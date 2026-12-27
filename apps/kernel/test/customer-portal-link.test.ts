// SPDX-License-Identifier: AGPL-3.0-only
// Unit and HTTP edge tests for Unified Customer Self-Service Hub (/-/customer#<token>, #12389, Wave F3):
// - normalizePublicCustomerPortalUrl strict fragment-only URL validation.
// - detectCustomerPortalInquiryTopics Vietnamese & English inquiry detection.
// - POST /api/customer-portal/view and POST /api/customer-portal/logo:
//   * 1 KB body cap (413), per-IP rate limit (429 with Retry-After + no-store/no-referrer/noindex),
//   * uniform opaque 404 CUSTOMER_PORTAL_LINK_INVALID for unknown/malformed/unentitled tokens,
//   * bounded logo concurrency cap (503 CUSTOMER_PORTAL_LOGO_BUSY),
//   * image headers (content-type, nosniff, no-store, no-referrer, noindex, sandbox CSP),
//   * routes unmounted when CRM module is not installed.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { PostgresQueryCompiler } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import type { CustomerPortalPublicHub } from '@ludy/kernel-contract';
import { sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { detectCustomerPortalInquiryTopics } from '@ludy/mod-crm';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { normalizePublicCustomerPortalUrl } from '../src/customer-portal-ai.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';

const config = loadConfig({
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  AUTH_ISSUER: 'ludy-auth',
  WEB_DIST: '/nonexistent',
  BRAND_NAME: 'Ludy',
});
const user: AuthUser = { userId: randomUUID(), email: 'staff@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null };
const TOKEN = 'P'.repeat(43);
const ORG_ID = randomUUID();
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const INVALID = {
  code: 'CUSTOMER_PORTAL_LINK_INVALID',
  message: 'Liên kết cổng khách hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
};

const logoRef = (bytes: Uint8Array, contentType = 'image/png') => ({
  storageKey: 'org/portal-logo',
  generation: null,
  sha256: sha256Hex(bytes),
  contentType,
  sizeBytes: bytes.byteLength,
});

const SAMPLE_HUB: CustomerPortalPublicHub = {
  localizationPack: 'vn',
  seller: { name: 'Tiệm Minh Anh', taxCode: null, address: null, phone: null, email: null, bankNote: null },
  hasLogo: true,
  quotes: [],
  orders: [],
  retainers: [],
  servicePacks: [],
  giftCards: [],
  bookings: [],
};

const compiler = new PostgresQueryCompiler();

function appWith(options: {
  crm?: boolean;
  entitled?: boolean;
  page?: typeof SAMPLE_HUB | null;
  logo?: ReturnType<typeof logoRef> | null;
  stored?: Uint8Array;
  perMinute?: number;
  logoReads?: ConcurrencyLimiter;
} = {}) {
  const definerCalled = vi.fn();
  const fakeDb = {
    getExecutor: () => ({
      compileQuery: (node: Parameters<PostgresQueryCompiler['compileQuery']>[0], queryId: Parameters<PostgresQueryCompiler['compileQuery']>[1]) =>
        compiler.compileQuery(node, queryId),
      executeQuery: async (compiled: { sql: string }) => {
        if (compiled.sql.includes('public_page_org')) {
          const hasOrg = options.page !== null || options.logo !== null;
          return { rows: [{ org_id: hasOrg ? ORG_ID : null }] };
        }
        definerCalled();
        if (compiled.sql.includes('customer_portal_link_logo')) {
          return { rows: [{ logo: options.logo ?? null }] };
        }
        return { rows: [{ page: options.page ?? null }] };
      },
      transformQuery: (node: unknown) => node,
    }),
  };
  const runtime = {
    installed: (module: string) => (module === 'crm' ? (options.crm ?? true) : true),
    modules: () => (options.crm === false ? ['kernel'] : ['kernel', 'crm', 'finance']),
    appOn: async (_orgId: string, module: string) => (module === 'crm' ? (options.entitled ?? true) : true),
    appEntitled: async (_orgId: string, module: string) => (module === 'crm' ? (options.entitled ?? true) : true),
    orgless: async <O>(fn: (db: unknown) => Promise<O>) => fn(fakeDb),
  } as unknown as Runtime;
  const store = {
    put: async () => '',
    get: async () => options.stored ?? PNG,
    delete: async () => undefined,
  } as unknown as BlobStore;
  const http = createHttpApp({
    config,
    runtime,
    store,
    authenticate: async () => user,
    pool: {} as pg.Pool,
    aiEnabled: false,
    customerPortalLimit: new RateLimiter({ perMinute: options.perMinute ?? 100 }),
    customerPortalLogoLimit: new RateLimiter({ perMinute: options.perMinute ?? 100 }),
    ...(options.logoReads ? { customerPortalLogoReads: options.logoReads } : {}),
  });
  return Object.assign(http, { definerCalled });
}

describe('normalizePublicCustomerPortalUrl (#12389)', () => {
  it('accepts valid relative and absolute /-/customer#<token> URLs', () => {
    expect(normalizePublicCustomerPortalUrl(undefined)).toBeNull();
    expect(normalizePublicCustomerPortalUrl('')).toBeNull();
    expect(normalizePublicCustomerPortalUrl(`/-/customer#${TOKEN}`)).toBe(`/-/customer#${TOKEN}`);
    expect(normalizePublicCustomerPortalUrl(`https://app.ludy.vn/-/customer#${TOKEN}`)).toBe(`https://app.ludy.vn/-/customer#${TOKEN}`);
  });

  it('rejects arbitrary paths, query strings, credentials, javascript:, or malformed tokens', () => {
    for (const bad of [
      'https://evil.example/phish',
      `https://app.ludy.vn/-/customer?token=${TOKEN}`,
      `https://user:pass@app.ludy.vn/-/customer#${TOKEN}`,
      `javascript:alert(1)#${TOKEN}`,
      '/-/customer#short',
      `https://app.ludy.vn/-/order#${TOKEN}`,
    ]) {
      expect(() => normalizePublicCustomerPortalUrl(bad)).toThrow();
    }
  });
});

describe('detectCustomerPortalInquiryTopics (#12389)', () => {
  it('detects Vietnamese and English order, quote, invoice, retainer, and booking inquiries', () => {
    expect(detectCustomerPortalInquiryTopics(['Shop gửi lại giúp mình link đơn hàng và báo giá nhé'])).toEqual(['order', 'quote']);
    expect(detectCustomerPortalInquiryTopics(['Can you resend my invoice and upcoming appointment?'])).toEqual(['order', 'booking']);
    expect(detectCustomerPortalInquiryTopics(['Cho mình xem gói duy trì hàng tháng với'])).toEqual(['retainer']);
    expect(detectCustomerPortalInquiryTopics(['Xin hỏi phần chữ ký hợp đồng đặt ở đâu?'])).toEqual([]);
    expect(detectCustomerPortalInquiryTopics(['Chào shop, chúc shop ngày mới vui vẻ'])).toEqual([]);
  });
});

describe('POST /api/customer-portal/view and /logo (#12389)', () => {
  it('serves hub JSON and logo with strict no-store, no-referrer, noindex, and sandbox CSP headers', async () => {
    const app = appWith({ page: SAMPLE_HUB, logo: logoRef(PNG) });

    const viewRes = await app.request('/api/customer-portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    expect(viewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(viewRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(await viewRes.json()).toEqual(SAMPLE_HUB);

    const logoRes = await app.request('/api/customer-portal/logo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(logoRes.status).toBe(200);
    expect(logoRes.headers.get('content-type')).toBe('image/png');
    expect(logoRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(logoRes.headers.get('cache-control')).toBe('no-store');
    expect(logoRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(logoRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(logoRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  });

  it('returns uniform opaque 404 on invalid token, extra body keys, unentitled org, and missing link', async () => {
    const cases: Array<[string, ReturnType<typeof appWith>, string]> = [
      ['unknown token', appWith({ page: null, logo: null }), JSON.stringify({ token: TOKEN })],
      ['short token', appWith({ page: SAMPLE_HUB, logo: null }), JSON.stringify({ token: 'short' })],
      ['extra field', appWith({ page: SAMPLE_HUB, logo: null }), JSON.stringify({ token: TOKEN, orgId: ORG_ID })],
      ['unentitled org', appWith({ page: SAMPLE_HUB, logo: null, entitled: false }), JSON.stringify({ token: TOKEN })],
    ];
    for (const [label, app, body] of cases) {
      const res = await app.request('/api/customer-portal/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(res.status, label).toBe(404);
      expect(await res.json(), label).toEqual(INVALID);
      expect(res.headers.get('cache-control'), label).toBe('no-store');
      expect(res.headers.get('referrer-policy'), label).toBe('no-referrer');
    }
  });

  it('enforces 1 KB body cap, per-IP rate limit (429), and logo concurrency limit (503)', async () => {
    const app = appWith({ page: SAMPLE_HUB, logo: logoRef(PNG), perMinute: 1 });
    const bigRes = await app.request('/api/customer-portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN, pad: 'x'.repeat(2048) }),
    });
    expect(bigRes.status).toBe(413);

    const first = await app.request('/api/customer-portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(first.status).toBe(200);
    const second = await app.request('/api/customer-portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeTruthy();
    expect(second.headers.get('cache-control')).toBe('no-store');
    expect(second.headers.get('referrer-policy')).toBe('no-referrer');

    const busyLimiter = new ConcurrencyLimiter({ total: 1, perKey: 1 });
    const hold = busyLimiter.tryAcquire('customer-portal-logo');
    expect(hold).toBeTruthy();
    const busyApp = appWith({ page: SAMPLE_HUB, logo: logoRef(PNG), logoReads: busyLimiter });
    const busyRes = await busyApp.request('/api/customer-portal/logo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(busyRes.status).toBe(503);
    expect(await busyRes.json()).toMatchObject({ code: 'CUSTOMER_PORTAL_LOGO_BUSY' });
    hold?.();
  });

  it('does not mount /api/customer-portal/* when CRM module is absent', async () => {
    const app = appWith({ crm: false, page: SAMPLE_HUB, logo: logoRef(PNG) });
    const res = await app.request('/api/customer-portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    expect(res.status).toBe(404);
    expect(app.definerCalled).not.toHaveBeenCalled();
  });
});
