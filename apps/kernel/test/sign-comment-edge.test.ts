// SPDX-License-Identifier: AGPL-3.0-only
// HTTP edge guard & rate limit tests for POST /api/sign/comment (#6022, Slice 7c-2):
//   - Query token rejection (400 SIGN_QUERY_TOKEN_FORBIDDEN) + no-store/no-referrer/nosniff headers
//   - 429 per-token and per-IP rate limits with Retry-After
//   - 404 opaque not_found when token is invalid, unentitled, or session is in-person
//   - 403 SIGN_OTP_REQUIRED when email OTP is missing or unverified
//   - 409 SIGN_ALREADY_SUBMITTED when token is already consumed
//   - 200 ok calling ludy_sign.public_add_comment with tainted comment payload
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import type { SignBilling } from '../src/sign-link.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000010';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000000040';
const SIGNER_ID = '01900000-0000-7000-8000-000000000050';
const COMMENT_ID = '01900000-0000-7000-8000-000000000070';
const VALID_TOKEN = 'A'.repeat(43);

const WEB_DIST = mkdtempSync(join(tmpdir(), 'ludy-sign-comment-edge-'));
writeFileSync(join(WEB_DIST, 'index.html'), '<!doctype html><title>Ludy</title>');

afterAll(() => {
  rmSync(WEB_DIST, { recursive: true, force: true });
});

interface MockMode {
  entitled?: boolean;
  inPerson?: boolean;
  tokenUsed?: boolean;
  requireEmailOtp?: boolean;
  otpVerifiedAt?: string | null;
  resolveFound?: boolean;
}

function createCommentRuntime(mode: MockMode = {}): Runtime {
  const connection: DatabaseConnection = {
    executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
      if (query.sql.includes('ludy_sign.public_token_resolve')) {
        if (mode.resolveFound === false) {
          return { rows: [{ resolved: null }] as unknown as R[] };
        }
        return {
          rows: [
            {
              resolved: {
                orgId: ORG_ID,
                envelopeId: ENVELOPE_ID,
                signerId: SIGNER_ID,
                signerName: 'Nguyen Van A',
                signerEmail: 'a@example.com',
                roleLabel: 'Ben B',
                signerRole: 'signer',
                deliveryMode: 'link',
                tokenUsed: mode.tokenUsed ?? false,
                envelopeStatus: 'sent',
                requireEmailOtp: mode.requireEmailOtp ?? true,
                otpVerifiedAt: mode.otpVerifiedAt !== undefined ? mode.otpVerifiedAt : '2026-12-02T00:00:00.000Z',
                inPerson: mode.inPerson ?? false,
              },
            },
          ] as unknown as R[],
        };
      }
      if (query.sql.includes('ludy_sign.public_add_comment')) {
        return {
          rows: [
            {
              result: {
                status: 'ok',
                orgId: ORG_ID,
                comment: {
                  id: COMMENT_ID,
                  parentCommentId: null,
                  documentId: null,
                  docIndex: 1,
                  pageNumber: 2,
                  quoteExcerpt: 'Dieu 3',
                  authorType: 'signer',
                  authorLabel: 'Nguyen Van A',
                  body: 'Can lam ro thoi han thanh toan',
                  status: 'open',
                  tainted: true,
                  createdAt: '2026-12-02T00:00:00.000Z',
                  resolvedAt: null,
                },
              },
            },
          ] as unknown as R[],
        };
      }
      return { rows: [] };
    },
    streamQuery: async function* () {},
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return {
    orgless: async <T>(fn: (d: unknown) => Promise<T>) => fn(db),
    installed: (app: string) => app === 'sign',
  } as unknown as Runtime;
}

function buildTestHttpApp(opts: {
  mode?: MockMode;
  commentLimitPerMin?: number;
  tokenCommentLimitPerMin?: number;
} = {}) {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://localhost/test',
    AUTH_JWT_SECRET: 'x'.repeat(32),
    AUTH_ISSUER: 'ludy-auth',
    AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
    STATUS_FILE: join(WEB_DIST, 'status.json').replace(/\\/g, '/'),
    PUBLIC_ORIGIN: 'http://localhost:3000',
    WEB_ORIGIN: 'http://localhost:5173',
    WEB_DIST,
  });
  const billing: SignBilling = {
    entitlements: async () => (opts.mode?.entitled === false ? [] : ['full']),
  };
  const store = {} as BlobStore;
  return createHttpApp({
    config,
    pool: {} as pg.Pool,
    runtime: createCommentRuntime(opts.mode),
    store,
    billing,
    aiEnabled: false,
    authenticate: async () => {
      throw new Error('public comment route must not authenticate');
    },
    signLimits: {
      comment: new RateLimiter({ perMinute: opts.commentLimitPerMin ?? 15 }),
      tokenComment: new RateLimiter({ perMinute: opts.tokenCommentLimitPerMin ?? 10 }),
    },
  });
}

describe('POST /api/sign/comment edge gates (#6022)', () => {
  it('rejects query tokens with 400 and sets security headers', async () => {
    const app = buildTestHttpApp();
    const res = await app.request(`/api/sign/comment?token=${VALID_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN, docIndex: 1, pageNumber: 1, body: 'Hello' }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toMatchObject({ code: 'SIGN_QUERY_TOKEN_FORBIDDEN' });
  });

  it('enforces per-token and per-IP rate limits with 429', async () => {
    const appToken = buildTestHttpApp({
      mode: { requireEmailOtp: true, otpVerifiedAt: '2026-12-02T00:00:00.000Z' },
      commentLimitPerMin: 20,
      tokenCommentLimitPerMin: 1,
    });
    const reqInit: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN, docIndex: 1, pageNumber: 1, body: 'First question' }),
    };
    const first = await appToken.request('/api/sign/comment', reqInit);
    expect(first.status).toBe(200);
    const second = await appToken.request('/api/sign/comment', reqInit);
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeTruthy();

    const appIp = buildTestHttpApp({
      mode: { requireEmailOtp: true, otpVerifiedAt: '2026-12-02T00:00:00.000Z' },
      commentLimitPerMin: 1,
      tokenCommentLimitPerMin: 20,
    });
    const ipFirst = await appIp.request('/api/sign/comment', reqInit);
    expect(ipFirst.status).toBe(200);
    const ipSecond = await appIp.request('/api/sign/comment', reqInit);
    expect(ipSecond.status).toBe(429);
    expect(ipSecond.headers.get('retry-after')).toBeTruthy();
  });

  it('returns opaque 404 when unentitled or in-person, 403 on unverified or missing OTP, and 409 when already used', async () => {
    const unentitled = buildTestHttpApp({ mode: { entitled: false } });
    const r404 = await unentitled.request('/api/sign/comment', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN, docIndex: 1, pageNumber: 1, body: 'Question' }),
    });
    expect(r404.status).toBe(404);

    const inPerson = buildTestHttpApp({ mode: { inPerson: true } });
    const rInPerson = await inPerson.request('/api/sign/comment', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN, docIndex: 1, pageNumber: 1, body: 'Question' }),
    });
    expect(rInPerson.status).toBe(404);

    const otpReq = buildTestHttpApp({ mode: { requireEmailOtp: true, otpVerifiedAt: null } });
    const rOtp = await otpReq.request('/api/sign/comment', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN, docIndex: 1, pageNumber: 1, body: 'Question' }),
    });
    expect(rOtp.status).toBe(403);
    expect(await rOtp.json()).toMatchObject({ code: 'SIGN_OTP_REQUIRED' });

    const noOtpLink = buildTestHttpApp({ mode: { requireEmailOtp: false, otpVerifiedAt: null } });
    const rNoOtp = await noOtpLink.request('/api/sign/comment', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN, docIndex: 1, pageNumber: 1, body: 'Question' }),
    });
    expect(rNoOtp.status).toBe(403);
    expect(await rNoOtp.json()).toMatchObject({ code: 'SIGN_OTP_REQUIRED' });

    const used = buildTestHttpApp({ mode: { tokenUsed: true } });
    const rUsed = await used.request('/api/sign/comment', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: VALID_TOKEN, docIndex: 1, pageNumber: 1, body: 'Question' }),
    });
    expect(rUsed.status).toBe(409);
  });

  it('returns tainted comment on valid verified request', async () => {
    const app = buildTestHttpApp({ mode: { requireEmailOtp: true, otpVerifiedAt: '2026-12-02T00:00:00.000Z' } });
    const res = await app.request('/api/sign/comment', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: VALID_TOKEN,
        docIndex: 1,
        pageNumber: 2,
        quoteExcerpt: 'Dieu 3',
        body: 'Can lam ro thoi han thanh toan',
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      comment: {
        id: COMMENT_ID,
        tainted: true,
        status: 'open',
      },
    });
  });
});
