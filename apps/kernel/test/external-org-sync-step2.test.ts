// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for ADR-0068 Step 2 (#8037): EXTERNAL_ORG_SYNC_MODE=off|jwt, verified JWT organizations +
// active_org_id parsing in auth.ts, zero-query off-mode me.get, and optional signed webhook port.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { SignJWT } from 'jose';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type QueryResult } from 'kysely';
import type { Db } from '@ludy/db';
import { EXTERNAL_ORG_MAX_CLAIMS } from '@ludy/kernel';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { createAuthenticator, createTokenVerifier } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import {
  EXTERNAL_ORG_WEBHOOK_MAX_BYTES,
  EXTERNAL_ORG_WEBHOOK_PATH,
  ExternalOrgWebhookReplayCache,
  type ExternalOrgWebhookEvent,
  type ExternalOrgWebhookVerifier,
} from '../src/external-org-webhook.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';

const SECRET = 'unit-test-jwt-secret-0123456789abcdef';
const KEY = new TextEncoder().encode(SECRET);
const ISSUER = 'https://idp.example.test';
const SESSION = '2d0c6f1e-5b7a-4c3d-9e8f-1a2b3c4d5e6f';
const SUBJECT = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WEBHOOK_SECRET = 'webhook-signing-secret-0123456789abcdef';

async function signJwt(claims: Record<string, unknown> = {}, secret: Uint8Array = KEY): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    aud: 'authenticated',
    sub: SUBJECT,
    iat: now,
    exp: now + 900,
    role: 'authenticated',
    email: 'user@example.com',
    session_id: SESSION,
    aal: 'aal1',
    is_anonymous: false,
    ...claims,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(secret);
}

function fakeDbWithRows(rows: unknown[]): Db {
  const conn: DatabaseConnection = {
    async executeQuery<R>(_query: CompiledQuery): Promise<QueryResult<R>> {
      return { rows: rows as R[] };
    },
    streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      return (async function* () {
        yield { rows: [] as R[] };
      })();
    },
  };
  return new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => conn,
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }) as unknown as Db;
}

function fakeIdentityDb(userId: string): Db {
  return fakeDbWithRows([{ id: userId }]);
}

function hmacVerifier(secret: string): ExternalOrgWebhookVerifier {
  return {
    verify({ headers, rawBody }) {
      const sig = headers['x-webhook-signature'];
      if (!sig) return { ok: false, reason: 'invalid_signature' };
      const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
      const a = Buffer.from(sig, 'utf8');
      const b = Buffer.from(expected, 'utf8');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return { ok: false, reason: 'invalid_signature' };
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(Buffer.from(rawBody).toString('utf8')) as Record<string, unknown>;
      } catch {
        return { ok: false, reason: 'malformed_payload' };
      }
      if (payload.type === 'organization.ignored') {
        return { ok: false, reason: 'unsupported_event' };
      }
      const event: ExternalOrgWebhookEvent = {
        type: payload.type as ExternalOrgWebhookEvent['type'],
        eventId: String(payload.eventId ?? ''),
        occurredAt: new Date(String(payload.occurredAt ?? '')),
        externalIssuer: String(payload.externalIssuer ?? ''),
        externalOrgId: String(payload.externalOrgId ?? ''),
        ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
        ...(typeof payload.slug === 'string' ? { slug: payload.slug } : {}),
      };
      return { ok: true, event };
    },
  };
}

function signWebhookBody(body: Record<string, unknown>, secret = WEBHOOK_SECRET) {
  const raw = JSON.stringify(body);
  const signature = createHmac('sha256', secret).update(raw).digest('hex');
  return { raw, signature };
}

describe('EXTERNAL_ORG_SYNC_MODE config and JWT claim parsing (ADR-0068 Step 2, #8037)', () => {
  it('defaults EXTERNAL_ORG_SYNC_MODE to off and accepts jwt', () => {
    const offCfg = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER });
    expect(offCfg.EXTERNAL_ORG_SYNC_MODE).toBe('off');

    const blankCfg = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, EXTERNAL_ORG_SYNC_MODE: '  ' });
    expect(blankCfg.EXTERNAL_ORG_SYNC_MODE).toBe('off');

    const jwtCfg = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, EXTERNAL_ORG_SYNC_MODE: 'jwt' });
    expect(jwtCfg.EXTERNAL_ORG_SYNC_MODE).toBe('jwt');

    expect(() =>
      loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, EXTERNAL_ORG_SYNC_MODE: 'invalid' }),
    ).toThrow();
  });

  it('ignores organizations and active_org_id claims completely when EXTERNAL_ORG_SYNC_MODE=off', async () => {
    const cfg = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, EXTERNAL_ORG_SYNC_MODE: 'off' });
    const verify = createTokenVerifier(cfg);
    const jwt = await signJwt({
      organizations: [{ id: 'ext-1', name: 'Acme', slug: 'acme', role: 'owner' }],
      active_org_id: 'ext-1',
    });

    const verified = await verify(jwt);
    expect('externalOrgs' in verified).toBe(false);
    expect('activeExternalOrgId' in verified).toBe(false);
  });

  it('parses bounded organizations and active_org_id when EXTERNAL_ORG_SYNC_MODE=jwt and ignores malformed entries', async () => {
    const cfg = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, EXTERNAL_ORG_SYNC_MODE: 'jwt' });
    const verify = createTokenVerifier(cfg);

    const manyOrgs = Array.from({ length: EXTERNAL_ORG_MAX_CLAIMS + 10 }, (_, i) => ({
      id: `ext-${i}`,
      name: `Org ${i}`,
      slug: `org-${i}`,
      role: i === 0 ? 'owner' : 'member',
    }));
    const jwt = await signJwt({
      organizations: [
        { id: '', name: 'Bad empty id', slug: 'bad', role: 'owner' },
        { id: 'ext-0', name: 'Org 0', slug: 'org-0', role: 'owner' },
        'not-an-object',
        ...manyOrgs,
      ],
      active_org_id: '  ext-0  ',
    });

    const verified = await verify(jwt);
    expect(verified.externalOrgs).toHaveLength(EXTERNAL_ORG_MAX_CLAIMS);
    expect(verified.externalOrgs?.[0]).toEqual({ id: 'ext-0', name: 'Org 0', slug: 'org-0', role: 'owner' });
    expect(verified.activeExternalOrgId).toBe('ext-0');

    // Empty organizations array is preserved for revocation reconciliation; absent claim stays undefined.
    const emptyVerified = await verify(await signJwt({ organizations: [] }));
    expect(emptyVerified.externalOrgs).toEqual([]);

    const absentVerified = await verify(await signJwt({}));
    expect('externalOrgs' in absentVerified).toBe(false);
  });

  it('refuses forged or third-party OAuth client JWTs before parsing organizations', async () => {
    const cfg = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, EXTERNAL_ORG_SYNC_MODE: 'jwt' });
    const verify = createTokenVerifier(cfg);

    const forged = await signJwt(
      { organizations: [{ id: 'ext-1', name: 'Acme', slug: 'acme', role: 'owner' }] },
      new TextEncoder().encode('wrong-secret-0123456789abcdef01234567'),
    );
    await expect(verify(forged)).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });

    const oauthToken = await signJwt({
      client_id: '5f1c2e3d-4b5a-4968-8776-655443322110',
      organizations: [{ id: 'ext-1', name: 'Acme', slug: 'acme', role: 'owner' }],
    });
    await expect(verify(oauthToken)).rejects.toMatchObject({ code: 'OAUTH_CLIENT_TOKEN_REFUSED', status: 401 });
  });

  it('reads fresh externalOrgs per token even when the 5-minute identity cache hits', async () => {
    const cfg = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, EXTERNAL_ORG_SYNC_MODE: 'jwt' });
    const auth = createAuthenticator(cfg, fakeIdentityDb(USER_ID));

    const first = await auth(
      `Bearer ${await signJwt({ organizations: [{ id: 'ext-1', name: 'Acme', slug: 'acme', role: 'owner' }], active_org_id: 'ext-1' })}`,
    );
    expect(first.externalOrgs).toHaveLength(1);
    expect(first.activeExternalOrgId).toBe('ext-1');

    const second = await auth(
      `Bearer ${await signJwt({ organizations: [{ id: 'ext-2', name: 'Beta', slug: 'beta', role: 'member' }], active_org_id: 'ext-2' })}`,
    );
    expect(second.userId).toBe(USER_ID);
    expect(second.externalOrgs).toEqual([{ id: 'ext-2', name: 'Beta', slug: 'beta', role: 'member' }]);
    expect(second.activeExternalOrgId).toBe('ext-2');
  });
});

describe('optional signed webhook port POST /api/internal/external-org/webhook (ADR-0068 Step 2, #8037)', () => {
  function buildApp(options: {
    mode: 'off' | 'jwt';
    withVerifier: boolean;
    limit?: RateLimiter;
    now?: () => number;
    workerRuntime?: Runtime;
    db?: Db;
  }) {
    const config = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      EXTERNAL_ORG_SYNC_MODE: options.mode,
    });
    const runtime = {
      installed: () => true,
      modules: () => ['kernel'],
      execute: vi.fn(),
      executeOrgless: vi.fn(),
      forUser: vi.fn(),
    } as unknown as Runtime;
    return {
      runtime,
      app: createHttpApp({
        config,
        runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('webhook must not call authenticate');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
        ...(options.withVerifier
          ? {
              externalOrgWebhook: {
                verifier: hmacVerifier(WEBHOOK_SECRET),
                workerRuntime: options.workerRuntime ?? runtime,
                db: options.db ?? fakeIdentityDb(USER_ID),
                replays: new ExternalOrgWebhookReplayCache(),
                ...(options.limit ? { limit: options.limit } : {}),
                ...(options.now ? { now: options.now } : {}),
              },
            }
          : {}),
      }),
    };
  }

  it('returns 404 when EXTERNAL_ORG_SYNC_MODE=off or when no verifier is injected', async () => {
    const { app: offNoVerifier } = buildApp({ mode: 'off', withVerifier: false });
    const res1 = await offNoVerifier.request(EXTERNAL_ORG_WEBHOOK_PATH, { method: 'POST', body: '{}' });
    expect(res1.status).toBe(404);

    const { app: offWithVerifier } = buildApp({ mode: 'off', withVerifier: true });
    const res2 = await offWithVerifier.request(EXTERNAL_ORG_WEBHOOK_PATH, { method: 'POST', body: '{}' });
    expect(res2.status).toBe(404);

    const { app: jwtNoVerifier } = buildApp({ mode: 'jwt', withVerifier: false });
    const res3 = await jwtNoVerifier.request(EXTERNAL_ORG_WEBHOOK_PATH, { method: 'POST', body: '{}' });
    expect(res3.status).toBe(404);
  });

  it('rejects tampered signatures, expired timestamps, oversized bodies, and enforces rate limit + replay dedup', async () => {
    const nowMs = Date.parse('2026-12-11T08:00:00Z');
    const db = fakeDbWithRows([]);

    const { app } = buildApp({
      mode: 'jwt',
      withVerifier: true,
      now: () => nowMs,
      db,
      limit: new RateLimiter({ perMinute: 10 }),
    });

    // 1. Tampered signature -> 401
    const validPayload = {
      type: 'organization.updated',
      eventId: 'evt-1',
      occurredAt: new Date(nowMs - 10_000).toISOString(),
      externalIssuer: ISSUER,
      externalOrgId: 'ext-org-1',
      name: 'Acme',
      slug: 'acme',
    };
    const { raw, signature } = signWebhookBody(validPayload);
    const tampered = await app.request(EXTERNAL_ORG_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': '0'.repeat(64) },
      body: raw,
    });
    expect(tampered.status).toBe(401);

    // 2. Stale timestamp beyond 5-minute replay window -> 401
    const stalePayload = { ...validPayload, eventId: 'evt-stale', occurredAt: new Date(nowMs - 10 * 60_000).toISOString() };
    const staleSigned = signWebhookBody(stalePayload);
    const staleRes = await app.request(EXTERNAL_ORG_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': staleSigned.signature },
      body: staleSigned.raw,
    });
    expect(staleRes.status).toBe(401);

    // 3. Oversized body (> 64 KB) -> 413
    const oversized = await app.request(EXTERNAL_ORG_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: 'x'.repeat(EXTERNAL_ORG_WEBHOOK_MAX_BYTES + 128),
    });
    expect(oversized.status).toBe(413);

    // 4. Valid event succeeds and second delivery with same eventId is deduplicated
    const first = await app.request(EXTERNAL_ORG_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: raw,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, action: 'ignored' });

    const duplicate = await app.request(EXTERNAL_ORG_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: raw,
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ ok: true, duplicate: true });

    // 5. Per-IP rate limit -> 429
    const { app: tightApp } = buildApp({
      mode: 'jwt',
      withVerifier: true,
      now: () => nowMs,
      db,
      limit: new RateLimiter({ perMinute: 1 }),
    });
    const r1 = await tightApp.request(EXTERNAL_ORG_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: raw,
    });
    expect(r1.status).toBe(200);
    const r2 = await tightApp.request(EXTERNAL_ORG_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: raw,
    });
    expect(r2.status).toBe(429);
  });
});
