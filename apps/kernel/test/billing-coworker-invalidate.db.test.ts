// SPDX-License-Identifier: AGPL-3.0-only
// Unit + PG17 DB + HTTP + PG NOTIFY/LISTEN tests for Slice 1D of #12738
// (docs/plan/ludy-cloud-billing-entitlements.md Section 4.5):
//   1. org_coworker_entitlement.billing_entitled separation and default true for self-host.
//   2. Cloud manual coworker-enable gate (403 ENTITLEMENT_REQUIRED, 503 BILLING_UNAVAILABLE, 200 fresh-active).
//   3. kernel.coworker.entitlement.reconcile system command + worker sweep (respecting admin disabled override
//      and setting removal_pending = true on billing revocation when external_agent_id IS NOT NULL).
//   4. POST /api/internal/billing/invalidate (self-host 404, HMAC active/previous kid + +-300s replay rejection,
//      PG NOTIFY ludy_billing_invalidate clearing all 4 caches across processes).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, singleCell, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  buildKernelCommands,
  createEntitlementsReader,
  createOrg,
  kernelQueries,
  upsertIdentity,
  type CoworkerBillingSnapshotPort,
  type CoworkerBillingSnapshotResult,
  type CoworkerEntitlementView,
} from '@ludy/kernel';
import { Runtime, defineQuery, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../src/auth.ts';
import {
  BILLING_HEADER_KEY_ID,
  BILLING_HEADER_SIGNATURE,
  BILLING_HEADER_TIMESTAMP,
  buildBillingResponseCanonical,
  createHttpBillingAdapter,
  sha256Hex,
  signBillingCanonical,
  type BillingSnapshot,
} from '../src/billing-http.ts';
import {
  BILLING_INVALIDATE_PATH,
  signBillingInvalidateRequest,
  startBillingInvalidateListener,
  verifyBillingInvalidateRequest,
  type BillingInvalidateKeyConfig,
} from '../src/billing-invalidate.ts';
import {
  reconcileOrgCoworkers,
  sweepBillingCoworkerReconciliation,
} from '../src/billing-coworker-worker.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'test-only-jwt-secret-billing-slice-1d-0123456789';
const ISSUER = 'ludy-billing-slice-1d-test';
const KEY_ACTIVE = 'kid-active-1';
const SECRET_ACTIVE = 'a'.repeat(40);
const KEY_PREVIOUS = 'kid-prev-0';
const SECRET_PREVIOUS = 'b'.repeat(40);

const KEY_CONFIG: BillingInvalidateKeyConfig = {
  keyId: KEY_ACTIVE,
  secret: SECRET_ACTIVE,
  previousKeyId: KEY_PREVIOUS,
  previousSecret: SECRET_PREVIOUS,
};

function makeSignedInvalidateHeaders(
  rawBody: string,
  options: { keyId?: string; secret?: string; timestamp?: string } = {},
): Record<string, string> {
  const keyId = options.keyId ?? KEY_ACTIVE;
  const secret = options.secret ?? SECRET_ACTIVE;
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  return {
    'content-type': 'application/json',
    [BILLING_HEADER_KEY_ID]: keyId,
    [BILLING_HEADER_TIMESTAMP]: timestamp,
    [BILLING_HEADER_SIGNATURE]: signBillingInvalidateRequest(secret, timestamp, rawBody),
  };
}

describe('billing invalidate verifier & home-layout reader cache unit tests (#12738 Slice 1D)', () => {
  it('verifies active and previous kid HMAC signatures and rejects replay, tampering, and non-UUID orgId', () => {
    const orgId = randomUUID();
    const nowMs = 1_770_000_000_000;
    const nowSec = String(Math.floor(nowMs / 1000));
    const body = JSON.stringify({ orgId: orgId.toUpperCase() });

    const okActive = verifyBillingInvalidateRequest(
      KEY_CONFIG,
      {
        headers: makeSignedInvalidateHeaders(body, { keyId: KEY_ACTIVE, secret: SECRET_ACTIVE, timestamp: nowSec }),
        rawBody: Buffer.from(body, 'utf8'),
      },
      nowMs,
    );
    expect(okActive).toEqual({ ok: true, orgId: orgId.toLowerCase() });

    const okPrev = verifyBillingInvalidateRequest(
      KEY_CONFIG,
      {
        headers: makeSignedInvalidateHeaders(body, { keyId: KEY_PREVIOUS, secret: SECRET_PREVIOUS, timestamp: nowSec }),
        rawBody: Buffer.from(body, 'utf8'),
      },
      nowMs,
    );
    expect(okPrev).toEqual({ ok: true, orgId: orgId.toLowerCase() });

    const badKid = verifyBillingInvalidateRequest(
      KEY_CONFIG,
      {
        headers: makeSignedInvalidateHeaders(body, { keyId: 'unknown-kid', secret: SECRET_ACTIVE, timestamp: nowSec }),
        rawBody: Buffer.from(body, 'utf8'),
      },
      nowMs,
    );
    expect(badKid).toEqual({ ok: false, status: 401, code: 'UNAUTHORIZED' });

    const badSig = verifyBillingInvalidateRequest(
      KEY_CONFIG,
      {
        headers: {
          ...makeSignedInvalidateHeaders(body, { timestamp: nowSec }),
          [BILLING_HEADER_SIGNATURE]: `v1=${'0'.repeat(64)}`,
        },
        rawBody: Buffer.from(body, 'utf8'),
      },
      nowMs,
    );
    expect(badSig).toEqual({ ok: false, status: 401, code: 'UNAUTHORIZED' });

    const expiredTs = String(Math.floor(nowMs / 1000) - 301);
    const replay = verifyBillingInvalidateRequest(
      KEY_CONFIG,
      {
        headers: makeSignedInvalidateHeaders(body, { timestamp: expiredTs }),
        rawBody: Buffer.from(body, 'utf8'),
      },
      nowMs,
    );
    expect(replay).toEqual({ ok: false, status: 401, code: 'UNAUTHORIZED' });

    const badUuidBody = JSON.stringify({ orgId: 'not-a-uuid' });
    const badUuid = verifyBillingInvalidateRequest(
      KEY_CONFIG,
      {
        headers: makeSignedInvalidateHeaders(badUuidBody, { timestamp: nowSec }),
        rawBody: Buffer.from(badUuidBody, 'utf8'),
      },
      nowMs,
    );
    expect(badUuid).toEqual({ ok: false, status: 400, code: 'INVALID_PAYLOAD' });
  });

  it('evicts cached entitlements on homeLayoutEntitlementsReader.invalidate(orgId)', async () => {
    const orgId = randomUUID();
    let currentModules: readonly string[] = ['crm'];
    let calls = 0;
    const reader = createEntitlementsReader(async () => {
      calls += 1;
      return currentModules;
    });

    expect(await reader(orgId)).toEqual(['crm']);
    expect(calls).toBe(1);
    // Cached within 60s TTL.
    currentModules = ['crm', 'finance'];
    expect(await reader(orgId)).toEqual(['crm']);
    expect(calls).toBe(1);

    // After invalidation, next read fetches fresh modules immediately.
    reader.invalidate(orgId);
    expect(await reader(orgId)).toEqual(['crm', 'finance']);
    expect(calls).toBe(2);

    // Second invalidation while a fetch is inflight must discard the stale inflight response.
    let releaseStaleFetch: ((mods: readonly string[]) => void) | null = null;
    let fetchAttempt = 0;
    const inflightReader = createEntitlementsReader(async () => {
      fetchAttempt += 1;
      if (fetchAttempt === 1) return ['crm'];
      if (fetchAttempt === 2) {
        return new Promise<readonly string[]>((resolve) => {
          releaseStaleFetch = resolve;
        });
      }
      return ['crm', 'finance', 'social'];
    });
    expect(await inflightReader(orgId)).toEqual(['crm']);
    // 1st invalidation
    inflightReader.invalidate(orgId);
    // Start inflight fetch #2
    const stalePromise = inflightReader(orgId);
    // 2nd invalidation while fetch #2 is still inflight
    inflightReader.invalidate(orgId);
    (releaseStaleFetch as ((mods: readonly string[]) => void) | null)?.(['crm', 'stale']);
    await stalePromise;
    // Next read must NOT see stale cached value; it must trigger fetch #3.
    expect(await inflightReader(orgId)).toEqual(['crm', 'finance', 'social']);
    expect(fetchAttempt).toBe(3);
  });
});

const dbSuite = ADMIN ? describe : describe.skip;

dbSuite('billing coworker gate, reconciler sweep, and PG NOTIFY 4-cache invalidation (#12738 Slice 1D)', () => {
  const dbName = `ludy_test_billing_1d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let orgId = '';
  let ownerUserId = '';
  let memberUserId = '';
  const ownerSubject = randomUUID();
  const memberSubject = randomUUID();
  const ownerSession = randomUUID();
  const memberSession = randomUUID();

  let cloudSnapshotMode: CoworkerBillingSnapshotResult = { kind: 'self_host' };
  const dynamicCoworkerSnapshot: CoworkerBillingSnapshotPort = async () => cloudSnapshotMode;

  let selfHostApp: ReturnType<typeof createHttpApp>;
  let cloudApp: ReturnType<typeof createHttpApp>;
  let cloudRuntime: Runtime;
  let workerRuntime: Runtime;
  let selfHostRuntime: Runtime;

  async function sqlAdmin<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await client.query<T>(text, params);
    } finally {
      await client.end();
    }
  }

  const asUser = (userId: string, sessionId = randomUUID()): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId,
  });

  async function tokenFor(subject: string, email: string, session: string): Promise<string> {
    return new SignJWT({
      role: 'authenticated',
      email,
      session_id: session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appParsed = new URL(adminUrl);
    appParsed.username = 'ludy_app';
    appParsed.password = 'app_pw';
    appUrl = appParsed.toString();

    const workerParsed = new URL(adminUrl);
    workerParsed.username = 'ludy_worker';
    workerParsed.password = 'worker_pw';
    workerUrl = workerParsed.toString();

    appPool = createPool({ connectionString: appUrl, applicationName: 'test-billing-1d-app', max: 5 });
    workerPool = createPool({ connectionString: workerUrl, applicationName: 'test-billing-1d-worker', max: 5 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const sessions = createSessionStatusSource('off');

    selfHostRuntime = new Runtime(singleCell(appDb), {
      manifests: TEST_MANIFESTS,
      sessions,
      stepUp: 'off',
    }).register({
      commands: buildKernelCommands({ billingSnapshot: async () => ({ kind: 'self_host' }) }),
      queries: kernelQueries({ inboundDomain: null }),
    });

    cloudRuntime = new Runtime(singleCell(appDb), {
      manifests: TEST_MANIFESTS,
      sessions,
      stepUp: 'off',
    }).register({
      commands: buildKernelCommands({ billingSnapshot: dynamicCoworkerSnapshot }),
      queries: kernelQueries({ inboundDomain: null }),
    });

    workerRuntime = new Runtime(singleCell(workerDb), {
      manifests: TEST_MANIFESTS,
      sessions,
      stepUp: 'off',
    }).register({
      commands: buildKernelCommands({ billingSnapshot: dynamicCoworkerSnapshot }),
      queries: kernelQueries({ inboundDomain: null }),
    });

    ownerUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: ownerSubject,
      email: 'owner@billing-1d.test',
      name: 'Owner 1D',
    });

    memberUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: memberSubject,
      email: 'member@billing-1d.test',
      name: 'Member 1D',
    });

    const created = await createOrg(selfHostRuntime, asUser(ownerUserId, ownerSession), 'Billing Slice 1D Org');
    orgId = created.orgId;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, memberUserId],
    );

    const baseConfig = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      AUTH_STEP_UP: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    const authenticate = createAuthenticator(baseConfig, appDb);

    selfHostApp = createHttpApp({
      config: baseConfig,
      runtime: selfHostRuntime,
      store: {} as BlobStore,
      authenticate,
      pool: appPool,
      db: appDb,
      aiEnabled: false,
    });

    cloudApp = createHttpApp({
      config: baseConfig,
      runtime: cloudRuntime,
      store: {} as BlobStore,
      authenticate,
      pool: appPool,
      db: appDb,
      aiEnabled: false,
      billingSnapshot: dynamicCoworkerSnapshot,
      billingInvalidate: {
        keys: KEY_CONFIG,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('returns opaque 404 on POST /api/internal/billing/invalidate in self-host mode and keeps self-host coworker enable working', async () => {
    const body = JSON.stringify({ orgId });
    const res = await selfHostApp.request(BILLING_INVALIDATE_PATH, {
      method: 'POST',
      headers: makeSignedInvalidateHeaders(body),
      body,
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');

    // Self-host manual enable of paid coworker (marketing) succeeds with billing_entitled = true.
    const ownerToken = await tokenFor(ownerSubject, 'owner@billing-1d.test', ownerSession);
    const putRes = await selfHostApp.request(`/api/orgs/${orgId}/coworkers/marketing`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: `agent-selfhost-${randomUUID().slice(0, 8)}`,
        externalGrantId: `grant-selfhost-${randomUUID().slice(0, 8)}`,
      }),
    });
    expect(putRes.status).toBe(200);
    const json = (await putRes.json()) as { entitlement: CoworkerEntitlementView };
    expect(json.entitlement.status).toBe('active');
    expect(json.entitlement.billingEntitled).toBe(true);
    // Self-host disable-then-enable on a fresh paid coworker key ('sales') keeps billingEntitled = true.
    const disableFirst = await selfHostApp.request(`/api/orgs/${orgId}/coworkers/sales`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disableFirst.status).toBe(200);
    const enableAfter = await selfHostApp.request(`/api/orgs/${orgId}/coworkers/sales`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: `agent-selfhost-sales-${randomUUID().slice(0, 8)}`,
        externalGrantId: `grant-selfhost-sales-${randomUUID().slice(0, 8)}`,
      }),
    });
    expect(enableAfter.status).toBe(200);
    const enableAfterJson = (await enableAfter.json()) as { entitlement: CoworkerEntitlementView };
    expect(enableAfterJson.entitlement.status).toBe('active');
    expect(enableAfterJson.entitlement.billingEntitled).toBe(true);
    // Clean up 'sales' row so subsequent Cloud reconciliation tests start with no 'sales' row.
    await sqlAdmin(
      `DELETE FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'sales'`,
      [orgId],
    );
  });

  it('enforces Cloud manual-enable gate (403 unpaid, 503 outage for new activation, 200 fresh-active & existing-active)', async () => {
    const ownerToken = await tokenFor(ownerSubject, 'owner@billing-1d.test', ownerSession);
    const memberToken = await tokenFor(memberSubject, 'member@billing-1d.test', memberSession);

    // 1. Non-admin member gets 403 FORBIDDEN (never leaks org billing status).
    cloudSnapshotMode = { kind: 'unavailable', reason: 'outage' };
    const memberRes = await cloudApp.request(`/api/orgs/${orgId}/coworkers/finance`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${memberToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: 'agent-member',
        externalGrantId: 'grant-member',
      }),
    });
    expect(memberRes.status).toBe(403);
    const memberBody = (await memberRes.json()) as { code?: string };
    expect(memberBody.code).toBe('FORBIDDEN');

    // 2. Fresh snapshot with finance active === false -> 403 ENTITLEMENT_REQUIRED.
    cloudSnapshotMode = {
      kind: 'fresh',
      snapshot: {
        coworkers: [
          { key: 'gm', active: true },
          { key: 'finance', active: false },
          { key: 'sales', active: false },
        ],
      },
    };
    const unpaidRes = await cloudApp.request(`/api/orgs/${orgId}/coworkers/finance`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: 'agent-fin-1',
        externalGrantId: 'grant-fin-1',
      }),
    });
    expect(unpaidRes.status).toBe(403);
    const unpaidBody = (await unpaidRes.json()) as { code?: string; coworkerKey?: string };
    expect(unpaidBody.code).toBe('ENTITLEMENT_REQUIRED');

    // 3. Stale or unavailable snapshot for a NEW paid coworker activation -> 503 BILLING_UNAVAILABLE.
    cloudSnapshotMode = {
      kind: 'stale',
      snapshot: { coworkers: [{ key: 'finance', active: true }] },
    };
    const staleNewRes = await cloudApp.request(`/api/orgs/${orgId}/coworkers/finance`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: 'agent-fin-1',
        externalGrantId: 'grant-fin-1',
      }),
    });
    expect(staleNewRes.status).toBe(503);
    const staleBody = (await staleNewRes.json()) as { code?: string };
    expect(staleBody.code).toBe('BILLING_UNAVAILABLE');

    cloudSnapshotMode = { kind: 'unavailable', reason: 'timeout' };
    const unavailNewRes = await cloudApp.request(`/api/orgs/${orgId}/coworkers/finance`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: 'agent-fin-1',
        externalGrantId: 'grant-fin-1',
      }),
    });
    expect(unavailNewRes.status).toBe(503);

    // 4. Fresh snapshot with finance active === true -> 200 OK.
    cloudSnapshotMode = {
      kind: 'fresh',
      snapshot: { coworkers: [{ key: 'finance', active: true }] },
    };
    const okRes = await cloudApp.request(`/api/orgs/${orgId}/coworkers/finance`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: 'agent-fin-1',
        externalGrantId: 'grant-fin-1',
      }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { entitlement: CoworkerEntitlementView };
    expect(okJson.entitlement.status).toBe('active');
    expect(okJson.entitlement.billingEntitled).toBe(true);

    // 5. Existing active & billing-entitled coworker remains unaffected during billing outage.
    cloudSnapshotMode = { kind: 'unavailable', reason: 'outage' };
    const existingActiveRes = await cloudApp.request(`/api/orgs/${orgId}/coworkers/finance`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'active',
        externalAgentId: 'agent-fin-1',
        externalGrantId: 'grant-fin-1',
      }),
    });
    expect(existingActiveRes.status).toBe(200);
  });

  it('reconciles coworker entitlements strictly on fresh snapshots, respects admin disabled override, and marks removal_pending on revocation', async () => {
    // 1. Stale/unavailable snapshots never mutate rows.
    const skipped = await reconcileOrgCoworkers({
      orgId,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'stale',
        snapshot: { coworkers: [{ key: 'sales', active: true }] },
      }),
    });
    expect(skipped.status).toBe('skipped');

    // 2. Fresh activation of newly purchased coworker ('sales') creates active row with external_grant_mode = 'company'.
    const activated = await reconcileOrgCoworkers({
      orgId,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: {
          coworkers: [
            { key: 'finance', active: true },
            { key: 'marketing', active: true },
            { key: 'sales', active: true },
          ],
        },
      }),
    });
    expect(activated).toEqual({ status: 'reconciled', activated: 1, entitled: 0, revoked: 0, unchanged: 2 });

    const { rows: afterActivate } = await sqlAdmin<{
      status: string;
      billing_entitled: boolean;
      external_grant_mode: string;
      removal_pending: boolean;
    }>(
      `SELECT status, billing_entitled, external_grant_mode, removal_pending
       FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'sales'`,
      [orgId],
    );
    expect(afterActivate[0]).toEqual({
      status: 'active',
      billing_entitled: true,
      external_grant_mode: 'company',
      removal_pending: false,
    });

    // 3. Admin manually disables 'sales'. Subsequent fresh active:true reconciliation MUST respect admin's disabled choice.
    await cloudRuntime.execute(
      'kernel.coworker.entitlement.set',
      { coworkerKey: 'sales', status: 'disabled' },
      { actor: asUser(ownerUserId, ownerSession), orgId },
    );
    // Simulate billing temporarily revoking then re-activating while admin disabled it.
    await reconcileOrgCoworkers({
      orgId,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: {
          coworkers: [
            { key: 'finance', active: true },
            { key: 'marketing', active: true },
            { key: 'sales', active: false },
          ],
        },
      }),
    });
    const reEntitled = await reconcileOrgCoworkers({
      orgId,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: {
          coworkers: [
            { key: 'finance', active: true },
            { key: 'marketing', active: true },
            { key: 'sales', active: true },
          ],
        },
      }),
    });
    expect(reEntitled).toEqual({ status: 'reconciled', activated: 0, entitled: 1, revoked: 0, unchanged: 2 });

    const { rows: afterAdminOverride } = await sqlAdmin<{
      status: string;
      billing_entitled: boolean;
    }>(
      `SELECT status, billing_entitled FROM ludy_kernel.org_coworker_entitlement
       WHERE org_id = $1 AND coworker_key = 'sales'`,
      [orgId],
    );
    expect(afterAdminOverride[0]).toEqual({ status: 'disabled', billing_entitled: true });

    // 4. Billing revokes 'finance' (which has external_agent_id = 'agent-fin-1') -> billing_entitled = false,
    //    billing_disabled = true, status = 'disabled', and removal_pending = true so the #7289 sweep tears down the external agent cleanly.
    const revoked = await reconcileOrgCoworkers({
      orgId,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: { coworkers: [{ key: 'finance', active: false }] },
      }),
    });
    expect(revoked.revoked).toBeGreaterThanOrEqual(1);

    const { rows: afterRevoke } = await sqlAdmin<{
      status: string;
      billing_entitled: boolean;
      billing_disabled: boolean;
      external_agent_id: string | null;
      removal_pending: boolean;
    }>(
      `SELECT status, billing_entitled, billing_disabled, external_agent_id, removal_pending
       FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
      [orgId],
    );
    expect(afterRevoke[0]).toEqual({
      status: 'disabled',
      billing_entitled: false,
      billing_disabled: true,
      external_agent_id: 'agent-fin-1',
      removal_pending: true,
    });

    // 4b. Lapse -> renewal: when billing restores 'finance' (which was disabled by billing, not admin),
    //     reconciler automatically restores status = 'active' and clears billing_disabled.
    const restored = await reconcileOrgCoworkers({
      orgId,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: { coworkers: [{ key: 'finance', active: true }] },
      }),
    });
    expect(restored.activated).toBe(1);
    const { rows: afterRestore } = await sqlAdmin<{
      status: string;
      billing_entitled: boolean;
      billing_disabled: boolean;
      external_agent_id: string | null;
      external_grant_id: string | null;
      external_grant_mode: string;
      removal_pending: boolean;
    }>(
      `SELECT status, billing_entitled, billing_disabled, external_agent_id, external_grant_id, external_grant_mode, removal_pending
       FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
      [orgId],
    );
    expect(afterRestore[0]).toEqual({
      status: 'active',
      billing_entitled: true,
      billing_disabled: false,
      external_agent_id: null,
      external_grant_id: null,
      external_grant_mode: 'company',
      removal_pending: false,
    });

    // 4c. Revoking during an in-flight enable (status = 'active', external_agent_id IS NULL) marks removal_pending = true
    //     and lets post-gateway onlyIfStatus='active' record the newly created agent_id with removal_pending = true.
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement
       SET status = 'active', billing_entitled = true, billing_disabled = false,
           external_agent_id = NULL, external_grant_id = NULL, removal_pending = false
       WHERE org_id = $1 AND coworker_key = 'marketing'`,
      [orgId],
    );
    await reconcileOrgCoworkers({
      orgId,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: { coworkers: [{ key: 'marketing', active: false }] },
      }),
    });
    const { rows: afterInflightRevoke } = await sqlAdmin<{
      status: string;
      billing_entitled: boolean;
      removal_pending: boolean;
    }>(
      `SELECT status, billing_entitled, removal_pending FROM ludy_kernel.org_coworker_entitlement
       WHERE org_id = $1 AND coworker_key = 'marketing'`,
      [orgId],
    );
    expect(afterInflightRevoke[0]).toEqual({ status: 'disabled', billing_entitled: false, removal_pending: true });

    // Post-gateway reconciliation after concurrent revoke still records the created agent_id for sweep cleanup.
    cloudSnapshotMode = {
      kind: 'fresh',
      snapshot: { coworkers: [{ key: 'marketing', active: false }] },
    };
    await cloudRuntime.execute(
      'kernel.coworker.entitlement.set',
      {
        coworkerKey: 'marketing',
        status: 'active',
        externalAgentId: 'agent-orphaned-mkt',
        externalGrantId: 'grant-orphaned-mkt',
        onlyIfStatus: 'active',
      },
      { actor: asUser(ownerUserId, ownerSession), orgId },
    );
    const { rows: afterPostGatewayCleanup } = await sqlAdmin<{
      status: string;
      external_agent_id: string | null;
      removal_pending: boolean;
    }>(
      `SELECT status, external_agent_id, removal_pending FROM ludy_kernel.org_coworker_entitlement
       WHERE org_id = $1 AND coworker_key = 'marketing'`,
      [orgId],
    );
    expect(afterPostGatewayCleanup[0]).toEqual({
      status: 'disabled',
      external_agent_id: 'agent-orphaned-mkt',
      removal_pending: true,
    });

    // 5. Worker sweep paginates active orgs via worker-only definer; ludy_app is refused.
    await expect(
      appPool.query('SELECT org_id FROM ludy_kernel.billing_coworker_reconcile_orgs(NULL, 10)'),
    ).rejects.toThrow();

    const sweepRes = await sweepBillingCoworkerReconciliation({
      workerDb,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: { coworkers: [{ key: 'sales', active: true }] },
      }),
    });
    expect(sweepRes.orgsChecked).toBeGreaterThanOrEqual(1);
    expect(sweepRes.failed).toBe(0);

    // 6. Second identical reconciliation pass is a read-only noop writing ZERO new audit_event rows.
    const { rows: auditBefore } = await sqlAdmin<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'kernel.coworker.entitlement.reconcile'`,
      [orgId],
    );
    const noopRes = await reconcileOrgCoworkers({
      orgId,
      runtime: workerRuntime,
      billingSnapshot: async () => ({
        kind: 'fresh',
        snapshot: { coworkers: [{ key: 'sales', active: true }] },
      }),
    });
    expect(noopRes.status).toBe('noop');
    const { rows: auditAfter } = await sqlAdmin<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'kernel.coworker.entitlement.reconcile'`,
      [orgId],
    );
    expect(auditAfter[0]?.count).toBe(auditBefore[0]?.count);
  });

  it('clears all 4 in-process caches across processes via POST /api/internal/billing/invalidate + PG NOTIFY/LISTEN', async () => {
    let upstreamModules: readonly string[] = ['crm'];
    let upstreamCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      upstreamCalls += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const requestedOrgId = url.split('/').pop() ?? orgId;
      const nowSec = String(Math.floor(Date.now() / 1000));
      const payload: BillingSnapshot = {
        schemaVersion: 1,
        orgId: requestedOrgId,
        planKey: 'starter_sme',
        subscriptionStatus: 'active',
        modules: [...upstreamModules],
        quotas: {
          seats: { hard: 5 },
          esignEnvelopesPerMonth: { soft: 25, hard: 40 },
          outboundEmailsPerMonth: { soft: 2000, hard: 3000 },
          storageBytes: { soft: 10_000_000, hard: 20_000_000 },
        },
        aiBudget: {
          currency: 'VND',
          billingPeriod: new Intl.DateTimeFormat('en-US', {
            timeZone: 'Asia/Ho_Chi_Minh',
            year: 'numeric',
            month: '2-digit',
          })
            .formatToParts(new Date())
            .reduce(
              (acc, p) => (p.type === 'year' ? `${p.value}${acc}` : p.type === 'month' ? `${acc}-${p.value}` : acc),
              '',
            ),
          monthlyCap: '80000.000000',
          topUpBalance: '0.000000',
          topUpDeductedThisPeriod: '0.000000',
          topUpExpiresAt: null,
        },
        coworkers: [{ key: 'gm', active: true, source: 'included', trialEndsAt: null }],
        generatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      };
      const rawBody = JSON.stringify(payload);
      const sig = signBillingCanonical(
        SECRET_ACTIVE,
        buildBillingResponseCanonical(200, requestedOrgId, nowSec, sha256Hex(rawBody)),
      );
      return new Response(rawBody, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          [BILLING_HEADER_KEY_ID]: KEY_ACTIVE,
          [BILLING_HEADER_TIMESTAMP]: nowSec,
          [BILLING_HEADER_SIGNATURE]: sig,
        },
      });
    };

    // Cache #1: createHttpBillingAdapter
    const billingAdapter = createHttpBillingAdapter(
      {
        baseUrl: 'https://billing.example.test/v1/entitlements',
        keyId: KEY_ACTIVE,
        secret: SECRET_ACTIVE,
        aiCurrency: 'VND',
      },
      { fetch: mockFetch },
    );
    // Cache #4: homeLayoutEntitlementsReader
    const homeLayoutReader = createEntitlementsReader((id) => billingAdapter.entitlements(id));
    // Caches #2 & #3: Runtime.#entitlementCache and Runtime.#appsOnCache
    const sessions = createSessionStatusSource('off');
    const financePingQuery = defineQuery({
      name: 'finance.ping',
      input: z.object({}),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async () => ({ ok: true }),
    });
    const peerRuntime = new Runtime(singleCell(appDb), {
      manifests: TEST_MANIFESTS,
      sessions,
      stepUp: 'off',
      entitlements: (id) => billingAdapter.entitlements(id),
    }).register({
      commands: buildKernelCommands(),
      queries: [...kernelQueries({ inboundDomain: null }), financePingQuery],
    });

    // Prime all 4 caches with ['crm'].
    expect((await billingAdapter.snapshot(orgId)).kind).toBe('fresh');
    expect(await peerRuntime.appEntitled(orgId, 'finance')).toBe(false);
    expect(await peerRuntime.appOn(orgId, 'finance')).toBe(false);
    expect(await homeLayoutReader(orgId)).toEqual(['crm']);
    const callsAfterPrime = upstreamCalls;

    // Flip upstream billing to include 'finance'. All 4 caches still serve stale ['crm'] inside 60s TTL.
    upstreamModules = ['crm', 'finance'];
    expect(await peerRuntime.appEntitled(orgId, 'finance')).toBe(false);
    expect(await peerRuntime.appOn(orgId, 'finance')).toBe(false);
    expect(await homeLayoutReader(orgId)).toEqual(['crm']);
    expect(upstreamCalls).toBe(callsAfterPrime);

    // Start a real PG LISTEN client simulating a peer API/worker process.
    let notifiedResolve: ((id: string) => void) | null = null;
    const notifiedPromise = new Promise<string>((resolve) => {
      notifiedResolve = resolve;
    });
    const listener = await startBillingInvalidateListener({
      createClient: () =>
        new pg.Client({
          connectionString: appUrl,
          application_name: 'test-billing-invalidate-listen',
        }),
      onInvalidate: (notifiedOrgId) => {
        billingAdapter.invalidate(notifiedOrgId);
        peerRuntime.invalidateEntitlements(notifiedOrgId);
        homeLayoutReader.invalidate(notifiedOrgId);
        notifiedResolve?.(notifiedOrgId);
      },
    });

    try {
      // Send signed POST /api/internal/billing/invalidate -> emits PG NOTIFY ludy_billing_invalidate.
      const body = JSON.stringify({ orgId });
      const res = await cloudApp.request(BILLING_INVALIDATE_PATH, {
        method: 'POST',
        headers: makeSignedInvalidateHeaders(body),
        body,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, orgId });

      const receivedOrgId = await Promise.race([
        notifiedPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('PG NOTIFY timeout')), 5_000)),
      ]);
      expect(receivedOrgId).toBe(orgId);

      // Verify all 4 caches immediately see ['crm', 'finance']!
      const freshSnap = await billingAdapter.snapshot(orgId);
      expect(freshSnap.kind).toBe('fresh');
      if (freshSnap.kind === 'fresh') {
        expect(freshSnap.snapshot.modules).toEqual(['crm', 'finance']);
      }
      expect(await peerRuntime.appEntitled(orgId, 'finance')).toBe(true);
      expect(await peerRuntime.appOn(orgId, 'finance')).toBe(true);
      expect(await homeLayoutReader(orgId)).toEqual(['crm', 'finance']);
      expect(upstreamCalls).toBeGreaterThan(callsAfterPrime);

      // Invalidation followed by a billing outage MUST fall back to last-known restricted modules
      // (never widening to ['full']).
      const failingAdapter = createHttpBillingAdapter(
        {
          baseUrl: 'https://billing.example.test/v1/entitlements',
          keyId: KEY_ACTIVE,
          secret: SECRET_ACTIVE,
          aiCurrency: 'VND',
        },
        {
          fetch: async (input, init) => {
            if (upstreamCalls > 1000) return new Response('down', { status: 503 });
            return mockFetch(input, init);
          },
        },
      );
      upstreamModules = ['crm'];
      const restrictedRuntime = new Runtime(singleCell(appDb), {
        manifests: TEST_MANIFESTS,
        sessions,
        stepUp: 'off',
        entitlements: (id) => failingAdapter.entitlements(id),
      }).register({
        commands: buildKernelCommands(),
        queries: [...kernelQueries({ inboundDomain: null }), financePingQuery],
      });
      const restrictedReader = createEntitlementsReader((id) => failingAdapter.entitlements(id));
      expect(await restrictedRuntime.appEntitled(orgId, 'finance')).toBe(false);
      expect(await restrictedReader(orgId)).toEqual(['crm']);

      // Simulate outage right after invalidation.
      upstreamCalls = 1001;
      failingAdapter.invalidate(orgId);
      restrictedRuntime.invalidateEntitlements(orgId);
      restrictedReader.invalidate(orgId);
      // Restricted org stays restricted (never widened to ['full']), and snapshot retains stale commercial cap.
      expect(await restrictedRuntime.appEntitled(orgId, 'finance')).toBe(false);
      expect(await restrictedReader(orgId)).toEqual(['crm']);
      const staleAfterOutage = await failingAdapter.snapshot(orgId);
      expect(staleAfterOutage.kind).toBe('stale');
    } finally {
      await listener.close();
    }
  });
});
