// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, ADR-0068 Step 2, #8037, Refs #8026):
// End-to-end PostgreSQL 17 + HTTP tests verifying:
// - EXTERNAL_ORG_SYNC_MODE=off: ignores JWT organizations claims & unverified headers, zero extra sync, 404 on webhook.
// - EXTERNAL_ORG_SYNC_MODE=jwt: JIT sync on me.get, activeOrgId & externallySynced on me.get/org.get,
//   extension token exclusion, signed webhook update/delete, and out-of-order organization.updated NEVER reactivating
//   a suspended org_external_link.
// Keep this directory self-contained: no imports from outside test/invariant/ besides app/package source.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, lookupExternalOrg } from '@ludy/kernel';
import { Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { createAuthenticator, type AuthUser } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import {
  EXTERNAL_ORG_WEBHOOK_PATH,
  ExternalOrgWebhookReplayCache,
  type ExternalOrgWebhookEvent,
  type ExternalOrgWebhookVerifier,
} from '../../src/external-org-webhook.ts';
import { createHttpApp } from '../../src/http.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const JWT_SECRET = 'invariant-test-jwt-secret-0123456789abcdef';
const JWT_KEY = new TextEncoder().encode(JWT_SECRET);
const WEBHOOK_SECRET = 'invariant-test-webhook-secret-0123456789';
const ISSUER = 'https://idp-step2.example.test';

async function signUserJwt(params: {
  subject: string;
  email: string;
  sessionId: string;
  organizations?: Array<{ id: string; name: string; slug: string; role: string }>;
  activeOrgId?: string | null;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: ISSUER,
    aud: 'authenticated',
    sub: params.subject,
    iat: now,
    exp: now + 900,
    role: 'authenticated',
    email: params.email,
    session_id: params.sessionId,
    aal: 'aal1',
    is_anonymous: false,
  };
  if (params.organizations !== undefined) payload.organizations = params.organizations;
  if (params.activeOrgId !== undefined) payload.active_org_id = params.activeOrgId;
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).sign(JWT_KEY);
}

function hmacWebhookVerifier(secret: string): ExternalOrgWebhookVerifier {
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
      const parsed = JSON.parse(Buffer.from(rawBody).toString('utf8')) as Record<string, unknown>;
      const event: ExternalOrgWebhookEvent = {
        type: parsed.type as ExternalOrgWebhookEvent['type'],
        eventId: String(parsed.eventId ?? ''),
        occurredAt: new Date(String(parsed.occurredAt ?? '')),
        externalIssuer: String(parsed.externalIssuer ?? ''),
        externalOrgId: String(parsed.externalOrgId ?? ''),
        ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
        ...(typeof parsed.slug === 'string' ? { slug: parsed.slug } : {}),
      };
      return { ok: true, event };
    },
  };
}

async function rpcCall<T>(
  app: ReturnType<typeof createHttpApp>,
  path: string,
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; json: T }> {
  const res = await app.request(`/api/rpc/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify({ json: {} }),
  });
  const body = (await res.json()) as { json: T };
  return { status: res.status, json: body.json };
}

suite('external OIDC org sync HTTP + DB invariants (ADR-0068 Step 2, #8037)', () => {
  const dbName = `ludy_test_extorghttp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let worker: Runtime;

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const loginUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(username) : username;
      u.password = password;
      return u.toString();
    };
    pool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 5 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 5 }, dbIds);
    const registry = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('ignores organizations claims and returns 404 on webhook when EXTERNAL_ORG_SYNC_MODE=off', async () => {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      EXTERNAL_ORG_SYNC_MODE: 'off',
    });
    const authenticate = createAuthenticator(config, createDb(pool));
    const app = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate,
      pool,
      db: createDb(pool),
      aiEnabled: false,
      rateLimiter: null,
    });

    const jwt = await signUserJwt({
      subject: `off-user-${randomUUID().slice(0, 8)}`,
      email: `off-${randomUUID().slice(0, 8)}@extorg.test`,
      sessionId: randomUUID(),
      organizations: [{ id: 'ext-off-1', name: 'Ignored Org', slug: 'ignored-org', role: 'owner' }],
      activeOrgId: 'ext-off-1',
    });

    const me = await rpcCall<{ userId: string; orgs: unknown[]; activeOrgId?: string | null }>(app, 'me/get', jwt, {
      'x-org-id': 'ext-off-1',
      'x-org-role': 'owner',
    });
    expect(me.status).toBe(200);
    expect(me.json.orgs).toEqual([]);
    expect(me.json.activeOrgId).toBeUndefined();

    const link = await lookupExternalOrg(createDb(pool), ISSUER, 'ext-off-1');
    expect(link).toBeNull();

    const webhookRes = await app.request(EXTERNAL_ORG_WEBHOOK_PATH, { method: 'POST', body: '{}' });
    expect(webhookRes.status).toBe(404);
  });

  it('JIT syncs orgs on me.get, exposes activeOrgId and externallySynced, skips extension tokens, and prevents suspended link reactivation via out-of-order webhook', async () => {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      EXTERNAL_ORG_SYNC_MODE: 'jwt',
    });
    const authenticate = createAuthenticator(config, createDb(pool));
    const app = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate,
      pool,
      db: createDb(pool),
      aiEnabled: false,
      rateLimiter: null,
      externalOrgWebhook: {
        verifier: hmacWebhookVerifier(WEBHOOK_SECRET),
        workerRuntime: worker,
        db: createDb(pool),
        replays: new ExternalOrgWebhookReplayCache(),
      },
    });

    const sub = `jwt-user-${randomUUID().slice(0, 8)}`;
    const email = `jwt-${randomUUID().slice(0, 8)}@extorg.test`;
    const sessionId = randomUUID();
    const extOrgA = `ext-a-${randomUUID().slice(0, 8)}`;
    const extOrgB = `ext-b-${randomUUID().slice(0, 8)}`;

    // 1. First me.get JIT-provisions two external orgs and resolves activeOrgId.
    const jwt1 = await signUserJwt({
      subject: sub,
      email,
      sessionId,
      organizations: [
        { id: extOrgA, name: 'Alpha External', slug: 'alpha-ext', role: 'owner' },
        { id: extOrgB, name: 'Beta External', slug: 'beta-ext', role: 'unknown-custom-role' },
      ],
      activeOrgId: extOrgB,
    });

    const me1 = await rpcCall<{
      userId: string;
      orgs: Array<{ orgId: string; slug: string; name: string; role: string; externallySynced?: boolean }>;
      activeOrgId?: string | null;
    }>(app, 'me/get', jwt1, {
      // Unverified headers must be ignored.
      'x-org-id': 'spoofed-org',
      'x-org-role': 'owner',
    });
    expect(me1.status).toBe(200);
    expect(me1.json.orgs).toHaveLength(2);
    const orgA = me1.json.orgs.find((o) => o.name === 'Alpha External');
    const orgB = me1.json.orgs.find((o) => o.name === 'Beta External');
    expect(orgA).toMatchObject({ role: 'owner', externallySynced: true });
    expect(orgB).toMatchObject({ role: 'viewer', externallySynced: true });
    expect(me1.json.activeOrgId).toBe(orgB?.orgId);

    // 2. Also create a local self-host org for the same user and verify externallySynced is false on me.get & org.get.
    const actor: UserActor = { type: 'user', userId: me1.json.userId, aal: 'aal1' };
    const localOrg = await createOrg(runtime, actor, 'Local Self Host Org');

    const me2 = await rpcCall<{
      orgs: Array<{ orgId: string; name: string; externallySynced?: boolean }>;
      activeOrgId?: string | null;
    }>(app, 'me/get', jwt1);
    expect(me2.status).toBe(200);
    expect(me2.json.orgs.find((o) => o.orgId === localOrg.orgId)?.externallySynced).toBe(false);
    expect(me2.json.orgs.find((o) => o.orgId === orgA?.orgId)?.externallySynced).toBe(true);

    const extOrgDetail = await rpcCall<{ orgId: string; externallySynced?: boolean }>(app, 'org/get', jwt1, {
      'x-ludy-org': orgA!.slug,
    });
    expect(extOrgDetail.status).toBe(200);
    expect(extOrgDetail.json.externallySynced).toBe(true);

    const localOrgDetail = await rpcCall<{ orgId: string; externallySynced?: boolean }>(app, 'org/get', jwt1, {
      'x-ludy-org': localOrg.slug,
    });
    expect(localOrgDetail.status).toBe(200);
    expect(localOrgDetail.json.externallySynced).toBe(false);

    // 3. Extension token must NEVER trigger external org sync even if externalOrgs were somehow attached.
    const extApp = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: async (): Promise<AuthUser> => ({
        userId: me1.json.userId,
        email: '',
        name: null,
        aal: 'aal1',
        sessionId: '',
        mfaAt: null,
        issuer: ISSUER,
        externalOrgs: [{ id: 'ext-from-extension', name: 'Should Not Sync', slug: 'should-not-sync', role: 'owner' }],
        extension: {
          tokenId: randomUUID(),
          orgId: orgA!.orgId,
          userId: me1.json.userId,
          scopes: ['meetings'],
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      }),
      pool,
      aiEnabled: false,
      rateLimiter: null,
    });
    const extMe = await rpcCall<{ orgs?: unknown[]; activeOrgId?: string | null }>(extApp, 'me/get', 'ext-token');
    expect(extMe.status).toBe(403);
    expect(await lookupExternalOrg(createDb(pool), ISSUER, 'ext-from-extension')).toBeNull();

    // 4. Signed webhook organization.updated renames active synced org.
    const postWebhook = async (payload: Record<string, unknown>, sigOverride?: string) => {
      const raw = JSON.stringify(payload);
      const sig = sigOverride ?? createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
      return app.request(EXTERNAL_ORG_WEBHOOK_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-signature': sig },
        body: raw,
      });
    };

    const updatedRes = await postWebhook({
      type: 'organization.updated',
      eventId: `evt-upd-${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      externalIssuer: ISSUER,
      externalOrgId: extOrgA,
      name: 'Alpha Renamed By Webhook',
      slug: 'alpha-ext',
    });
    expect(updatedRes.status).toBe(200);
    expect(await updatedRes.json()).toMatchObject({ ok: true, action: 'upserted', orgId: orgA!.orgId });
    const afterUpdate = await lookupExternalOrg(createDb(pool), ISSUER, extOrgA);
    expect(afterUpdate?.tenantName).toBe('Alpha Renamed By Webhook');
    expect(afterUpdate?.status).toBe('active');

    // 5. Signed webhook organization.deleted suspends org_external_link without deleting tenant or audit_event.
    const deletedRes = await postWebhook({
      type: 'organization.deleted',
      eventId: `evt-del-${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      externalIssuer: ISSUER,
      externalOrgId: extOrgA,
    });
    expect(deletedRes.status).toBe(200);
    expect(await deletedRes.json()).toMatchObject({ ok: true, action: 'suspended', orgId: orgA!.orgId });
    const afterDelete = await lookupExternalOrg(createDb(pool), ISSUER, extOrgA);
    expect(afterDelete?.status).toBe('suspended');

    // 6. Out-of-order organization.updated webhook MUST NEVER reactivate the suspended org_external_link.
    const outOfOrderRes = await postWebhook({
      type: 'organization.updated',
      eventId: `evt-ooo-${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      externalIssuer: ISSUER,
      externalOrgId: extOrgA,
      name: 'Should Never Reactivate',
      slug: 'alpha-ext',
    });
    expect(outOfOrderRes.status).toBe(200);
    expect(await outOfOrderRes.json()).toEqual({ ok: true, action: 'skipped', reason: 'link_suspended' });

    const afterOutOfOrder = await lookupExternalOrg(createDb(pool), ISSUER, extOrgA);
    expect(afterOutOfOrder?.status).toBe('suspended');
    expect(afterOutOfOrder?.tenantName).toBe('Alpha Renamed By Webhook');

    // Verify audit_event rows are preserved (10-year statutory retention).
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      const { rows } = await adminClient.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1`,
        [orgA!.orgId],
      );
      expect(Number(rows[0]?.n ?? 0)).toBeGreaterThanOrEqual(2);
    } finally {
      await adminClient.end();
    }
  });
});
