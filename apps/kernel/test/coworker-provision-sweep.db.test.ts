// SPDX-License-Identifier: AGPL-3.0-only
// Org provisioning sweep (#7278) on a real database, with a fake provisioning port (no gateway):
//   - a new org with no `gm` row is provisioned: the port is asked once and the answer is recorded as an active row with the agent id and no grant id;
//   - a second pass does nothing for it, and an org older than the recent window with no row is not listed;
//   - an active row without an agent id gets one; an active row that holds one, and a row an owner disabled without an agent id, are left alone;
//   - a disabled row that still holds an agent id is ended through the port and its ids are cleared; a row an owner enabled again is not cleared;
//   - a failing org is counted and does not stop the others, but a gateway-wide answer (402) ends the pass;
//   - a failed org waits 5, then 10 minutes before its next try (kept in the database, #7659), and a gateway-wide answer makes the whole sweep wait, then clears on a clean pass;
//   - the worker-only definer rejects the app login and the system record command rejects a person;
//   - an offboarding org's `gm` row that holds an agent id is ended and cleared whatever its status, and keeps its status (#7291);
//   - an org that fails 6 tries gets one required notice for its owners (#7660), repeated failures add none, and a success takes it back;
//   - the purge of an org that holds an agent id succeeds at once, moves the id to the hand-off queue and never calls the gateway; the sweep ends the agent from the queue and empties it,
//     keeps the entry (with a later next try) while the gateway cannot confirm, logs a stuck entry once, and a second pass makes no call (#7291).
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAgentProvisioningHttpClient, ExternalAgentHttpError, NOOP_EXTERNAL_AGENT_CHAT_PORT, type AgentProvisioningPort } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, MCP_WAKE_PROVIDER, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, DomainError, generateVaultKey, parseVaultKey, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import type { AuthUser } from '../src/auth.ts';
import type { Config } from '../src/config.ts';
import { noCredentialBroker } from '../src/credentials.ts';
import { mountCoworkerChatRoutes } from '../src/coworker-chat.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import {
  COWORKER_PROVISION_CALL_GAP_MS,
  COWORKER_STUCK_AFTER,
  createCoworkerProvisionBackoff,
  markStuckLogged,
  sweepCoworkerProvisioning,
} from '../src/coworker-provision-worker.ts';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

// The purge holds no blobs for these orgs: a store that keeps nothing is enough.
const NO_BLOBS: BlobStore = {
  async put() {
    return 'content:none';
  },
  async get() {
    return new Uint8Array();
  },
  async delete() {},
};

type Calls = { provision: string[]; setEntitlement: Array<{ orgId: string; status: string }> };

suite('org provisioning sweep (#7278)', () => {
  const dbName = `ludy_test_coworker_provision_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appRuntime!: Runtime;
  let workerRuntime!: Runtime;
  let appDb!: Db;
  let workerDb!: Db;
  const orgs: string[] = [];
  const ownerOf: Record<string, string> = {};
  const calls: Calls = { provision: [], setEntitlement: [] };
  let failFor: Record<string, ExternalAgentHttpError> = {};
  let grantFor: Record<string, string | null> = {};

  const port: AgentProvisioningPort = {
    async provisionOrgDefault(input) {
      calls.provision.push(input.orgId);
      const failure = failFor[input.orgId];
      if (failure) throw failure;
      return { externalAgentId: `agent-${input.orgId.slice(0, 8)}`, externalGrantId: grantFor[input.orgId] ?? null, status: 'active' };
    },
    async setEntitlement(input) {
      calls.setEntitlement.push({ orgId: input.orgId, status: input.status });
      const failure = failFor[input.orgId];
      if (failure) throw failure;
      return { orgId: input.orgId, coworkerKey: input.coworkerKey, status: input.status, externalAgentId: null, externalGrantId: null };
    },
  };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  const row = async (org: string) =>
    (await sqlAdmin<{ status: string; external_agent_id: string | null; external_grant_id: string | null }>(
      `SELECT status, external_agent_id, external_grant_id FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'gm'`,
      [org],
    )).rows[0];

  const setRow = (org: string, status: string, agent: string | null, grant: string | null = null) =>
    sqlAdmin(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_agent_id, external_grant_id)
       VALUES ($1, 'gm', $2, $3, $4)
       ON CONFLICT (org_id, coworker_key) DO UPDATE SET status = $2, external_agent_id = $3, external_grant_id = $4`,
      [org, status, agent, grant],
    );

  const age = (org: string, days: number) =>
    admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET created_at = now() - make_interval(days => $2) WHERE org_id = $1`, [org, days]);
      await c.query('COMMIT');
    });

  const noSleep = async () => {};
  const pass = () => sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port, sleep: noSleep });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const registry = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    appRuntime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry).register({ commands: [orgPurgeCommand({ store: NO_BLOBS })] });
    for (let i = 0; i < 4; i += 1) {
      const user = await upsertIdentity(appDb, { issuer: 'cw-provision', subject: `u${i}`, email: `u${i}@cw-provision.test`, name: null });
      const { orgId } = await createOrg(appRuntime, { type: 'user', userId: user, aal: 'aal1' }, `Provision org ${i}`);
      orgs.push(orgId);
      ownerOf[orgId] = user;
    }
  }, 300_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  beforeEach(async () => {
    calls.provision = [];
    calls.setEntitlement = [];
    failFor = {};
    grantFor = {};
    await sqlAdmin(`DELETE FROM ludy_kernel.org_coworker_entitlement WHERE org_id = ANY($1::uuid[])`, [orgs]);
    await sqlAdmin(`DELETE FROM ludy_kernel.coworker_agent_end`);
    await sqlAdmin(`DELETE FROM ludy_kernel.coworker_provision_retry`);
    await sqlAdmin(`DELETE FROM ludy_kernel.notification WHERE org_id = ANY($1::uuid[]) AND kind = 'kernel.coworker_provision_stuck'`, [orgs]);
    // Only these orgs are young and active in a given test: the other orgs are put out of the window.
    for (const org of orgs) await age(org, 30);
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = ANY($1::uuid[])`, [orgs]);
  });

  it('provisions a new org without a row once, and records the agent id without a grant id', async () => {
    const [org] = orgs as [string];
    await age(org, 0);
    const first = await pass();
    expect(first).toMatchObject({ provisioned: 1, removed: 0, failed: 0, stopped: false });
    expect(calls.provision).toEqual([org]);
    expect(await row(org)).toEqual({ status: 'active', external_agent_id: `agent-${org.slice(0, 8)}`, external_grant_id: null });
    const second = await pass();
    expect(second).toMatchObject({ provisioned: 0, removed: 0, failed: 0 });
    expect(calls.provision).toEqual([org]);
  });

  it('does not list an older org without a row, and leaves a disabled row without an agent id alone', async () => {
    const [young, old] = orgs as [string, string];
    await age(young, 0);
    await setRow(young, 'disabled', null);
    const result = await pass();
    expect(result).toMatchObject({ provisioned: 0, removed: 0, failed: 0 });
    expect(calls.provision).toEqual([]);
    expect(await row(young)).toMatchObject({ status: 'disabled', external_agent_id: null });
    expect(await row(old)).toBeUndefined();
  });

  it('gives an active row without an agent id its agent, keeping its grant id, and leaves a complete row alone', async () => {
    const [a, b] = orgs as [string, string];
    await setRow(a, 'active', null, 'grant-a');
    await setRow(b, 'active', 'agent-b', 'grant-b');
    const result = await pass();
    expect(result).toMatchObject({ provisioned: 1, failed: 0 });
    expect(calls.provision).toEqual([a]);
    expect(await row(a)).toEqual({ status: 'active', external_agent_id: `agent-${a.slice(0, 8)}`, external_grant_id: 'grant-a' });
    expect(await row(b)).toEqual({ status: 'active', external_agent_id: 'agent-b', external_grant_id: 'grant-b' });
  });

  it('ends the agent of a disabled row and clears its ids, in an offboarding org too', async () => {
    const [a, b] = orgs as [string, string];
    await setRow(a, 'disabled', 'agent-a', 'grant-a');
    await setRow(b, 'disabled', 'agent-b', 'grant-b');
    // The way an owner does it (the database refuses a move to offboarding that has no audited, owner-made kernel.org.offboard): the command, with a fresh second factor.
    const slug = (await sqlAdmin<{ slug: string }>(`SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1`, [b])).rows[0]?.slug ?? '';
    await appRuntime.execute('kernel.org.offboard', { confirmSlug: slug }, { actor: { type: 'user', userId: ownerOf[b] as string, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) }, orgId: b });
    const result = await pass();
    expect(result).toMatchObject({ provisioned: 0, removed: 2, failed: 0 });
    expect(calls.setEntitlement).toEqual([
      { orgId: [a, b].sort()[0], status: 'disabled' },
      { orgId: [a, b].sort()[1], status: 'disabled' },
    ]);
    expect(await row(a)).toEqual({ status: 'disabled', external_agent_id: null, external_grant_id: null });
    expect(await row(b)).toEqual({ status: 'disabled', external_agent_id: null, external_grant_id: null });
  });

  it('keeps the ids of a disabled row while the gateway cannot confirm its agent is gone, and goes on to the next org', async () => {
    const [a, b] = [...orgs].sort() as [string, string, string, string];
    await setRow(a, 'disabled', 'agent-a', 'grant-a');
    await setRow(b, 'disabled', 'agent-b', 'grant-b');
    failFor[a] = new ExternalAgentHttpError(409, 'not listed as gone', { errorCode: 'agent_not_confirmed_gone', retryable: true });
    const result = await pass();
    // The first org's agent is not confirmed gone: its row keeps both ids (a missed agent is never forgotten), the pass is not stopped, and the next org is handled.
    expect(result).toMatchObject({ removed: 1, failed: 1, stopped: false });
    expect(await row(a)).toEqual({ status: 'disabled', external_agent_id: 'agent-a', external_grant_id: 'grant-a' });
    expect(await row(b)).toEqual({ status: 'disabled', external_agent_id: null, external_grant_id: null });
  });

  it('does not list a closed org', async () => {
    const [a] = orgs as [string];
    await age(a, 0);
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1`, [a]);
    expect(await pass()).toMatchObject({ provisioned: 0, removed: 0, failed: 0 });
    expect(calls.provision).toEqual([]);
  });

  it('counts an org-level failure and goes on, but stops the pass on a gateway-wide answer', async () => {
    const sorted = [...orgs].sort() as [string, string, string, string];
    for (const org of sorted) await age(org, 0);
    // The first org fails on its own (a 400), the second says the app cannot pay (402), so the rest are not asked.
    failFor[sorted[0]] = new ExternalAgentHttpError(400, 'bad request', { errorCode: 'invalid_request' });
    failFor[sorted[1]] = new ExternalAgentHttpError(402, 'payment required', { errorCode: 'payment_required' });
    const result = await pass();
    expect(result).toMatchObject({ provisioned: 0, failed: 2, stopped: true });
    expect(calls.provision).toEqual([sorted[0], sorted[1]]);
    expect(await row(sorted[0])).toBeUndefined();
    expect(await row(sorted[2])).toBeUndefined();
  });

  it('stops the pass on a network failure, which is about the gateway and not the org', async () => {
    const sorted = [...orgs].sort() as [string, string, string, string];
    for (const org of sorted) await age(org, 0);
    const down: AgentProvisioningPort = { ...port, async provisionOrgDefault(input) { calls.provision.push(input.orgId); throw new TypeError('fetch failed'); } };
    const result = await sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port: down, sleep: noSleep });
    expect(result).toMatchObject({ failed: 1, stopped: true });
    expect(calls.provision).toEqual([sorted[0]]);
  });

  it('does not stop the pass on a plain error of the record step, which is the org\'s own write and not the gateway\'s answer', async () => {
    const sorted = [...orgs].sort() as [string, string, string, string];
    for (const org of sorted) await age(org, 0);
    // The gateway answers every call; only the first org's record write fails with an error that is neither a DomainError nor a validation error.
    const flaky = {
      execute: async (name: string, input: unknown, ctx: { orgId: string }) => {
        if (ctx.orgId === sorted[0]) throw new Error('connection reset');
        return workerRuntime.execute(name, input, ctx as never);
      },
    } as unknown as Runtime;
    const result = await sweepCoworkerProvisioning({ runtime: flaky, workerDb, port, sleep: noSleep });
    expect(result.stopped).toBe(false);
    expect(result).toMatchObject({ provisioned: 3, failed: 1 });
    expect(calls.provision).toEqual(sorted);
  });

  const retry = async (org: string) =>
    (await sqlAdmin<{ failures: number; later: boolean }>(`SELECT failures, next_attempt_at > now() AS later FROM ludy_kernel.coworker_provision_retry WHERE org_id = $1`, [org])).rows[0];
  const retryDue = (org: string) => sqlAdmin(`UPDATE ludy_kernel.coworker_provision_retry SET next_attempt_at = now() - interval '1 minute' WHERE org_id = $1`, [org]);

  it('keeps the wait of a failing org in the database (5 then 10 minutes), across a worker restart, and clears it on a success (#7659)', async () => {
    const [a] = orgs as [string];
    await age(a, 0);
    failFor[a] = new ExternalAgentHttpError(400, 'bad request', { errorCode: 'invalid_request' });
    expect(await pass()).toMatchObject({ failed: 1, stopped: false });
    expect(calls.provision).toEqual([a]);
    expect(await retry(a)).toEqual({ failures: 1, later: true });
    // A fresh worker (a restart: no memory of the failure) still waits: the org is not listed.
    expect(await sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port, backoff: createCoworkerProvisionBackoff(), sleep: noSleep })).toMatchObject({ failed: 0 });
    expect(calls.provision).toEqual([a]);
    await retryDue(a);
    expect(await pass()).toMatchObject({ failed: 1 });
    expect(calls.provision).toEqual([a, a]);
    expect(await retry(a)).toEqual({ failures: 2, later: true });
    const minutes = Number((await sqlAdmin<{ m: string }>(`SELECT extract(epoch FROM next_attempt_at - now()) / 60 AS m FROM ludy_kernel.coworker_provision_retry WHERE org_id = $1`, [a])).rows[0]?.m);
    expect(Math.round(minutes)).toBe(10);
    failFor = {};
    await retryDue(a);
    expect(await pass()).toMatchObject({ provisioned: 1, failed: 0 });
    expect(await retry(a)).toBeUndefined();
  });

  it('does not blame an org for a gateway-wide answer: the whole sweep waits, the org moves back in line without a counted failure, and a clean pass forgets the wait', async () => {
    const [a] = orgs as [string];
    await age(a, 0);
    const backoff = createCoworkerProvisionBackoff();
    let clock = 1_000_000;
    const run = () => sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port, backoff, now: () => clock, sleep: noSleep });
    failFor[a] = new ExternalAgentHttpError(503, 'unavailable', { errorCode: 'unavailable' });
    expect(await run()).toMatchObject({ failed: 1, stopped: true });
    expect(await retry(a)).toEqual({ failures: 0, later: true });
    expect(await run()).toMatchObject({ waiting: true, failed: 0 });
    expect(calls.provision).toEqual([a]);
    clock += 5 * 60_000 + 1;
    failFor = {};
    await retryDue(a);
    expect(await run()).toMatchObject({ provisioned: 1, stopped: false });
    expect(backoff.gateway).toEqual({ failures: 0, retryAt: 0 });
    expect(await retry(a)).toBeUndefined();
  });

  it('never lets a stuck org starve a ready one: the due list leaves the waiting org out, so a short list still reaches the ready org', async () => {
    const [a, b] = [...orgs].sort() as [string, string, string, string];
    await age(a, 0);
    await age(b, 0);
    await sql`SELECT ludy_kernel.coworker_provision_retry_fail(${a}::uuid, true)`.execute(workerDb);
    const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_kernel.coworker_provision_due(7, 1)`.execute(workerDb);
    expect(rows.map((r) => r.org_id)).toEqual([b]);
  });

  it('logs a live org that keeps failing as stuck once, after the sixth failed try, with no agent id', async () => {
    const [a] = orgs as [string];
    await age(a, 0);
    failFor[a] = new ExternalAgentHttpError(400, 'bad request', { errorCode: 'invalid_request' });
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    // One worker's marker of what it already logged (a fresh backoff per pass would log again).
    const backoff = createCoworkerProvisionBackoff();
    const worker = () => sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port, backoff, sleep: noSleep });
    try {
      for (let i = 0; i < COWORKER_STUCK_AFTER + 2; i += 1) {
        await worker();
        await retryDue(a);
      }
    } finally {
      console.error = original;
    }
    expect(lines.filter((l) => l.includes('STUCK provision'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain(a);
    expect((await retry(a))?.failures).toBe(COWORKER_STUCK_AFTER + 2);
  });

  const notices = async (org: string) =>
    (await sqlAdmin<{ user_id: string; kind: string; detail: Record<string, string>; dedupe_key: string }>(
      `SELECT user_id, kind, detail, dedupe_key FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.coworker_provision_stuck' ORDER BY user_id`,
      [org],
    )).rows;

  it('tells an org its Vy is stuck once after the sixth failed try, however many fail after, and takes the notice back on a success (#7660)', async () => {
    const [a] = orgs as [string];
    await age(a, 0);
    failFor[a] = new ExternalAgentHttpError(400, 'bad request', { errorCode: 'invalid_request' });
    for (let i = 0; i < COWORKER_STUCK_AFTER - 1; i += 1) {
      await pass();
      await retryDue(a);
    }
    expect(await notices(a)).toEqual([]);
    // The sixth failure tells the owner, naming only what failed.
    await pass();
    await retryDue(a);
    expect(await notices(a)).toEqual([{ user_id: ownerOf[a], kind: 'kernel.coworker_provision_stuck', detail: { action: 'provision' }, dedupe_key: 'coworker_provision_stuck:provision' }]);
    // More failures add nothing.
    await pass();
    await retryDue(a);
    expect(await notices(a)).toHaveLength(1);
    // A success takes it back and clears the retry row.
    failFor = {};
    expect(await pass()).toMatchObject({ provisioned: 1, failed: 0 });
    expect(await notices(a)).toEqual([]);
    expect(await retry(a)).toBeUndefined();
  });

  it('tells the owner about a stuck removal as a removal, and refuses the notice command to a person or without an action', async () => {
    const [a] = orgs as [string];
    const system = { type: 'system' as const, component: 'kernel.coworker_provision' };
    await expect(workerRuntime.execute('kernel.coworker.provision.notify', { state: 'stuck' }, { actor: system, orgId: a })).rejects.toThrow();
    await expect(workerRuntime.execute('kernel.coworker.provision.notify', { state: 'recovered', action: 'remove' }, { actor: system, orgId: a })).rejects.toThrow();
    await expect(
      appRuntime.execute('kernel.coworker.provision.notify', { state: 'stuck', action: 'remove' }, { actor: { type: 'user', userId: ownerOf[a] as string, aal: 'aal1' }, orgId: a }),
    ).rejects.toThrow();
    const told = await workerRuntime.execute<{ told: number }>('kernel.coworker.provision.notify', { state: 'stuck', action: 'remove' }, { actor: system, orgId: a });
    expect(told.told).toBe(1);
    expect((await notices(a))[0]?.detail).toEqual({ action: 'remove' });
    const again = await workerRuntime.execute<{ told: number }>('kernel.coworker.provision.notify', { state: 'stuck', action: 'remove' }, { actor: system, orgId: a });
    expect(again.told).toBe(0);
    const recovered = await workerRuntime.execute<{ cleared: number }>('kernel.coworker.provision.notify', { state: 'recovered' }, { actor: system, orgId: a });
    expect(recovered.cleared).toBe(1);
    expect(await notices(a)).toEqual([]);
  });

  it('refuses the definer to the app login and the record command to a person', async () => {
    const [a] = orgs as [string];
    await expect(sql`SELECT * FROM ludy_kernel.coworker_provision_due(7, 10)`.execute(appDb)).rejects.toThrow();
    await expect(sql`SELECT * FROM ludy_kernel.coworker_agent_end_due(10)`.execute(appDb)).rejects.toThrow();
    await expect(sql`SELECT ludy_kernel.coworker_agent_end_clear(${a}::uuid, ${randomUUID()}::uuid)`.execute(appDb)).rejects.toThrow();
    await expect(sql`SELECT ludy_kernel.coworker_agent_end_fail(${a}::uuid, ${randomUUID()}::uuid)`.execute(appDb)).rejects.toThrow();
    await expect(sql`SELECT ludy_kernel.coworker_agent_end_defer(${a}::uuid, ${randomUUID()}::uuid)`.execute(appDb)).rejects.toThrow();
    await expect(sql`SELECT ludy_kernel.coworker_provision_retry_fail(${a}::uuid, true)`.execute(appDb)).rejects.toThrow();
    await expect(sql`SELECT ludy_kernel.coworker_provision_retry_clear(${a}::uuid)`.execute(appDb)).rejects.toThrow();
    await expect(
      appRuntime.execute('kernel.coworker.provision.record', { outcome: 'provisioned', externalAgentId: 'x' }, { actor: { type: 'user', userId: ownerOf[a] as string, aal: 'aal1' }, orgId: a }),
    ).rejects.toThrow();
    expect(await row(a)).toBeUndefined();
  });

  it('never overrides an owner: a row enabled again or given another id is not cleared, an owner-set agent id is not replaced', async () => {
    const [a, b, c] = orgs as [string, string, string];
    const system = { type: 'system' as const, component: 'kernel.coworker_provision' };
    await setRow(a, 'disabled', 'agent-a');
    await sqlAdmin(`UPDATE ludy_kernel.org_coworker_entitlement SET status = 'active' WHERE org_id = $1`, [a]);
    const enabled = await workerRuntime.execute<{ recorded: boolean }>('kernel.coworker.provision.record', { outcome: 'removed', externalAgentId: 'agent-a' }, { actor: system, orgId: a });
    expect(enabled.recorded).toBe(false);
    expect(await row(a)).toMatchObject({ status: 'active', external_agent_id: 'agent-a' });
    await setRow(c, 'disabled', 'agent-changed');
    const changed = await workerRuntime.execute<{ recorded: boolean }>('kernel.coworker.provision.record', { outcome: 'removed', externalAgentId: 'agent-listed' }, { actor: system, orgId: c });
    expect(changed.recorded).toBe(false);
    expect(await row(c)).toMatchObject({ status: 'disabled', external_agent_id: 'agent-changed' });
    await setRow(b, 'active', 'agent-owner');
    const replaced = await workerRuntime.execute<{ recorded: boolean }>('kernel.coworker.provision.record', { outcome: 'provisioned', externalAgentId: 'agent-late' }, { actor: system, orgId: b });
    expect(replaced.recorded).toBe(false);
    expect(await row(b)).toMatchObject({ external_agent_id: 'agent-owner' });
  });

  it('keeps the id of an agent made for an org an owner disabled meanwhile, so the next pass ends it', async () => {
    const [a] = orgs as [string];
    await setRow(a, 'disabled', null);
    const made = await workerRuntime.execute<{ recorded: boolean }>('kernel.coworker.provision.record', { outcome: 'provisioned', externalAgentId: 'agent-orphan' }, { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId: a });
    expect(made.recorded).toBe(true);
    expect(await row(a)).toMatchObject({ status: 'disabled', external_agent_id: 'agent-orphan' });
    expect(await pass()).toMatchObject({ removed: 1 });
    expect(await row(a)).toEqual({ status: 'disabled', external_agent_id: null, external_grant_id: null });
  });

  it('records external_grant_id from the gateway for a new org, preserves an owner-set grant, and backfills a missing grant only for the same agent (#7289)', async () => {
    const [fresh, preset, backfill, ownerOwned] = orgs as [string, string, string, string];
    const system = { type: 'system' as const, component: 'kernel.coworker_provision' };

    // New org: sweep records both external_agent_id and external_grant_id so Vy is chat-ready with zero manual setup.
    await age(fresh, 0);
    grantFor[fresh] = `grant-${fresh.slice(0, 8)}`;

    // Existing active row with admin-set grant id and no agent id: sweep fills agent id and preserves the admin's grant id.
    await setRow(preset, 'active', null, 'grant-admin');
    grantFor[preset] = 'grant-from-gateway';

    const result = await pass();
    expect(result).toMatchObject({ provisioned: 2, removed: 0, failed: 0, stopped: false });
    expect(await row(fresh)).toEqual({
      status: 'active',
      external_agent_id: `agent-${fresh.slice(0, 8)}`,
      external_grant_id: `grant-${fresh.slice(0, 8)}`,
    });
    expect(await row(preset)).toEqual({
      status: 'active',
      external_agent_id: `agent-${preset.slice(0, 8)}`,
      external_grant_id: 'grant-admin',
    });

    // Existing active row with matching agent id and missing grant id: record backfills grant id, but never overwrites an existing grant id or mismatched agent id.
    await setRow(backfill, 'active', 'agent-bf', null);
    const filled = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      { outcome: 'provisioned', externalAgentId: 'agent-bf', externalGrantId: 'grant-bf' },
      { actor: system, orgId: backfill },
    );
    expect(filled.recorded).toBe(true);
    expect(await row(backfill)).toEqual({ status: 'active', external_agent_id: 'agent-bf', external_grant_id: 'grant-bf' });

    const secondFill = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      { outcome: 'provisioned', externalAgentId: 'agent-bf', externalGrantId: 'grant-other' },
      { actor: system, orgId: backfill },
    );
    expect(secondFill.recorded).toBe(false);
    expect(await row(backfill)).toEqual({ status: 'active', external_agent_id: 'agent-bf', external_grant_id: 'grant-bf' });

    await setRow(ownerOwned, 'active', 'agent-owner', null);
    const mismatch = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      { outcome: 'provisioned', externalAgentId: 'agent-late', externalGrantId: 'grant-late' },
      { actor: system, orgId: ownerOwned },
    );
    expect(mismatch.recorded).toBe(false);
    expect(await row(ownerOwned)).toEqual({ status: 'active', external_agent_id: 'agent-owner', external_grant_id: null });
  });

  // An org of its own that is offboarding for long enough to be purged (the request and the export are backdated, as the purge's own tests do).
  async function purgeableOrg(label: string, agent: string | null): Promise<string> {
    const user = await upsertIdentity(appDb, { issuer: 'cw-provision', subject: `purge-${label}-${randomUUID()}`, email: `${label}-${randomUUID()}@cw-provision.test`, name: null });
    const { orgId } = await createOrg(appRuntime, { type: 'user', userId: user, aal: 'aal1' }, `Purge org ${label}`);
    await age(orgId, 30);
    if (agent !== null) await setRow(orgId, 'active', agent);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');
      const audit = (command: string, actorType: string, when: Date, detail: Record<string, unknown>) =>
        c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail) VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [orgId, when, actorType, actorType === 'user' ? user : null, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      await audit('kernel.org.offboard', 'user', new Date(Date.now() - 40 * DAY), {});
      await audit('kernel.org.export.record', 'system', new Date(Date.now() - 31 * DAY), { format: 'crove.org-export.v2', file_count: 2 });
    });
    return orgId;
  }

  const purge = async (orgId: string) => runOrgPurge({ runtime: workerRuntime, minDays: 30, log: () => {}, error: () => {} }, [orgId, '--reason', 'Owner left, export downloaded']);
  const queue = async () =>
    (await sqlAdmin<{ org_id: string; external_agent_id: string; failures: number; later: boolean }>(
      `SELECT org_id, external_agent_id, failures, next_attempt_at > now() AS later FROM ludy_kernel.coworker_agent_end ORDER BY org_id`,
    )).rows;
  const makeDue = () => sqlAdmin(`UPDATE ludy_kernel.coworker_agent_end SET next_attempt_at = now() - interval '1 minute'`);

  it('ends and clears the agent id of an offboarding org whatever its row status, keeping the status', async () => {
    const [a] = orgs as [string];
    await setRow(a, 'active', 'agent-a', 'grant-a');
    const slug = (await sqlAdmin<{ slug: string }>(`SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1`, [a])).rows[0]?.slug ?? '';
    await appRuntime.execute('kernel.org.offboard', { confirmSlug: slug }, { actor: { type: 'user', userId: ownerOf[a] as string, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) }, orgId: a });
    expect(await pass()).toMatchObject({ removed: 1, failed: 0 });
    expect(calls.setEntitlement).toEqual([{ orgId: a, status: 'disabled' }]);
    expect(await row(a)).toEqual({ status: 'active', external_agent_id: null, external_grant_id: null });
    expect(await pass()).toMatchObject({ removed: 0 });
    expect(calls.setEntitlement).toHaveLength(1);
  });

  it('purges an org that holds an agent id at once, leaves one queue entry, and the sweep ends the agent from it once', async () => {
    const org = await purgeableOrg('held', 'agent-held');
    expect(await purge(org)).toBe(0);
    // The purge deleted the row and never called the gateway; the id went to the queue and outlives the purge.
    expect(await row(org)).toBeUndefined();
    expect(calls.setEntitlement).toEqual([]);
    expect(await queue()).toEqual([{ org_id: org, external_agent_id: 'agent-held', failures: 0, later: false }]);
    expect((await sqlAdmin<{ status: string }>(`SELECT status FROM ludy_kernel.tenant WHERE org_id = $1`, [org])).rows[0]?.status).toBe('closed');
    expect(await pass()).toMatchObject({ ended: 1, failed: 0 });
    expect(calls.setEntitlement).toEqual([{ orgId: org, status: 'disabled' }]);
    expect(await queue()).toEqual([]);
    expect(await pass()).toMatchObject({ ended: 0, failed: 0 });
    expect(calls.setEntitlement).toHaveLength(1);
  });

  it('queues nothing for an org whose row holds no agent id', async () => {
    const org = await purgeableOrg('none', null);
    await setRow(org, 'disabled', null);
    expect(await purge(org)).toBe(0);
    expect(await queue()).toEqual([]);
  });

  it('keeps a queue entry while the gateway cannot confirm the agent is gone, moves its next try out, and ends it once the gateway can', async () => {
    const org = await purgeableOrg('retry', 'agent-retry');
    expect(await purge(org)).toBe(0);
    failFor[org] = new ExternalAgentHttpError(409, 'not listed as gone', { errorCode: 'agent_not_confirmed_gone', retryable: true });
    const first = await pass();
    expect(first).toMatchObject({ ended: 0, failed: 1, stopped: false });
    expect(await queue()).toEqual([{ org_id: org, external_agent_id: 'agent-retry', failures: 1, later: true }]);
    // Waiting out its backoff: no call at all.
    const callsBefore = calls.setEntitlement.length;
    expect(await pass()).toMatchObject({ ended: 0, failed: 0 });
    expect(calls.setEntitlement).toHaveLength(callsBefore);
    failFor = {};
    await makeDue();
    expect(await pass()).toMatchObject({ ended: 1, failed: 0 });
    expect(await queue()).toEqual([]);
  });

  it('logs a stuck queue entry once, after the sixth failed try, with no agent id in the line', async () => {
    const org = await purgeableOrg('stuck', 'agent-stuck-secret');
    expect(await purge(org)).toBe(0);
    failFor[org] = new ExternalAgentHttpError(409, 'not listed as gone', { errorCode: 'agent_not_confirmed_gone', retryable: true });
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    // One worker's marker of what it already logged (a fresh backoff per pass would log again).
    const backoff = createCoworkerProvisionBackoff();
    const worker = () => sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port, backoff, sleep: noSleep });
    try {
      for (let i = 0; i < COWORKER_STUCK_AFTER + 2; i += 1) {
        await makeDue();
        await worker();
      }
    } finally {
      console.error = original;
    }
    expect(lines.filter((l) => l.includes('STUCK agent-end'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('agent-stuck-secret');
    expect((await queue())[0]?.failures).toBe(COWORKER_STUCK_AFTER + 2);
  });

  it('does not blame a queue entry for a gateway-wide answer: the pass stops and the entry is tried again later', async () => {
    const org = await purgeableOrg('gateway', 'agent-gateway');
    expect(await purge(org)).toBe(0);
    failFor[org] = new ExternalAgentHttpError(402, 'no payment', { errorCode: 'payment_required' });
    expect(await pass()).toMatchObject({ ended: 0, failed: 1, stopped: true });
    // Not blamed (no failure counted), but moved back in line so it does not stop every pass.
    expect(await queue()).toEqual([{ org_id: org, external_agent_id: 'agent-gateway', failures: 0, later: true }]);
  });

  it('queues all 4 provisionable coworker roles (gm, finance, sales, marketing) on org_purge and never queues system (#7289)', async () => {
    const org = await purgeableOrg('keys', 'agent-gm');
    await sqlAdmin(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_agent_id)
       VALUES ($1, 'finance', 'active', 'agent-finance'), ($1, 'system', 'active', 'agent-system')`,
      [org],
    );
    expect(await purge(org)).toBe(0);
    const queued = (
      await sqlAdmin<{ coworker_key: string; external_agent_id: string }>(
        `SELECT coworker_key, external_agent_id FROM ludy_kernel.coworker_agent_end WHERE org_id = $1 ORDER BY coworker_key`,
        [org],
      )
    ).rows;
    expect(queued).toEqual([
      { coworker_key: 'finance', external_agent_id: 'agent-finance' },
      { coworker_key: 'gm', external_agent_id: 'agent-gm' },
    ]);
    await expect(sql`SELECT * FROM ludy_kernel.coworker_agent_end_due_roles(10)`.execute(appDb)).rejects.toThrow();
  });

  it('doubles the wait of a queue entry from 5 minutes up to an hour', async () => {
    const org = await purgeableOrg('steps', 'agent-steps');
    expect(await purge(org)).toBe(0);
    failFor[org] = new ExternalAgentHttpError(409, 'not listed as gone', { errorCode: 'agent_not_confirmed_gone', retryable: true });
    const minutes: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      await makeDue();
      await pass();
      minutes.push(Math.round(Number((await sqlAdmin<{ m: string }>(`SELECT extract(epoch FROM next_attempt_at - now()) / 60 AS m FROM ludy_kernel.coworker_agent_end`)).rows[0]?.m)));
    }
    expect(minutes).toEqual([5, 10, 20, 40, 60, 60]);
  });

  it('deletes a retry row during org_purge and ignores a closed org when recording a retry (#7659)', async () => {
    const org = await purgeableOrg('retry-purge', null);
    await sql`SELECT ludy_kernel.coworker_provision_retry_fail(${org}::uuid, true)`.execute(workerDb);
    expect(await retry(org)).toEqual({ failures: 1, later: true });
    expect(await purge(org)).toBe(0);
    expect(await retry(org)).toBeUndefined();
    const { rows } = await sql<{ failures: number }>`SELECT ludy_kernel.coworker_provision_retry_fail(${org}::uuid, true) AS failures`.execute(workerDb);
    expect(rows[0]?.failures).toBe(0);
    expect(await retry(org)).toBeUndefined();
  });

  it('re-reads the gm row just before DELETE so a concurrent re-enable with the same agent id never deletes the live agent (L1, #7295)', async () => {
    const [a, b] = [...orgs].sort() as [string, string, string, string];
    await setRow(a, 'disabled', 'agent-a', 'grant-a');
    await setRow(b, 'disabled', 'agent-b', 'grant-b');
    const backoff = createCoworkerProvisionBackoff();
    backoff.stuckLogged.add(b);
    const deleted: string[] = [];
    const racePort: AgentProvisioningPort = {
      ...port,
      async setEntitlement(input) {
        deleted.push(input.orgId);
        // Simulate an admin re-enabling org b with the same agent id between coworker_provision_due and b's DELETE.
        if (input.orgId === a) {
          await appRuntime.execute(
            'kernel.coworker.entitlement.set',
            { coworkerKey: 'gm', status: 'active', externalAgentId: 'agent-b', externalGrantId: 'grant-b' },
            { actor: { type: 'user', userId: ownerOf[b] as string, aal: 'aal1' }, orgId: b },
          );
        }
        return { orgId: input.orgId, coworkerKey: input.coworkerKey, status: input.status, externalAgentId: null, externalGrantId: null };
      },
    };
    const result = await sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port: racePort, backoff, sleep: noSleep });
    expect(result).toMatchObject({ removed: 1, failed: 0, stopped: false });
    expect(deleted).toEqual([a]);
    expect(await row(a)).toEqual({ status: 'disabled', external_agent_id: null, external_grant_id: null });
    expect(await row(b)).toEqual({ status: 'active', external_agent_id: 'agent-b', external_grant_id: 'grant-b' });
    expect(backoff.stuckLogged.has(b)).toBe(false);
    // System-only query refuses a human user.
    await expect(
      appRuntime.query('kernel.coworker.provision.removal_due', { externalAgentId: 'agent-b' }, { actor: { type: 'user', userId: ownerOf[b] as string, aal: 'aal1' }, orgId: b }),
    ).rejects.toThrow();
  });

  it('bounds the in-memory stuckLogged set so stale entries never grow without limit (L3, #7295)', () => {
    const backoff = createCoworkerProvisionBackoff();
    expect(markStuckLogged(backoff, 'org-1', 2)).toBe(true);
    expect(markStuckLogged(backoff, 'org-1', 2)).toBe(false);
    expect(markStuckLogged(backoff, 'org-2', 2)).toBe(true);
    expect(markStuckLogged(backoff, 'org-3', 2)).toBe(true);
    expect([...backoff.stuckLogged]).toEqual(['org-2', 'org-3']);
  });

  it('keeps a removal open when the fake gateway reports a pending agent (N7) and continues to the next org (L5, #7295)', async () => {
    const [a, b] = [...orgs].sort() as [string, string, string, string];
    await setRow(a, 'disabled', 'agent-a', 'grant-a');
    await setRow(b, 'disabled', 'agent-b', 'grant-b');
    const { privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const requests: Array<{ method: string; url: string }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ method, url });
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (url.endsWith('/oauth/token')) return json({ access_token: 'tok', expires_in: 300 });
      if (method === 'GET' && url.includes(`/orgs/${a}/agents`)) return json({ data: [{ role: 'vy', name: 'Vy', status: 'pending' }] });
      if (method === 'GET' && url.includes(`/orgs/${b}/agents`)) return json({ data: [{ agent_id: 'agent-b', role: 'vy', status: 'running' }] });
      if (method === 'DELETE' && url.includes(`/orgs/${b}/agents/agent-b`)) return json({ agent_id: 'agent-b', removed: true });
      return json({ error: { code: 'unexpected' } }, 500);
    }) as typeof fetch;
    const httpPort = createAgentProvisioningHttpClient(
      { gatewayUrl: 'https://gateway.example.test', clientId: 'c1', keyId: 'k1', privateKeyPem: privateKey },
      { fetch: fetchImpl },
    );
    try {
      const result = await sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port: httpPort, sleep: noSleep });
      expect(result).toMatchObject({ removed: 1, failed: 1, stopped: false });
      expect(requests.some((r) => r.method === 'DELETE' && r.url.includes(a))).toBe(false);
      expect(await row(a)).toEqual({ status: 'disabled', external_agent_id: 'agent-a', external_grant_id: 'grant-a' });
      expect(await retry(a)).toEqual({ failures: 1, later: true });
      expect(await row(b)).toEqual({ status: 'disabled', external_agent_id: null, external_grant_id: null });
    } finally {
      httpPort.close();
    }
  });

  it('does not stop the pass on a plain record-step error during removal (N9, L5, #7295)', async () => {
    const [a, b] = [...orgs].sort() as [string, string, string, string];
    await setRow(a, 'disabled', 'agent-a', 'grant-a');
    await setRow(b, 'disabled', 'agent-b', 'grant-b');
    const flaky = {
      query: (name: string, input: unknown, ctx: unknown) => workerRuntime.query(name, input, ctx as never),
      execute: async (name: string, input: unknown, ctx: { orgId: string }) => {
        if (name === 'kernel.coworker.provision.record' && ctx.orgId === a) throw new Error('connection reset');
        return workerRuntime.execute(name, input, ctx as never);
      },
    } as unknown as Runtime;
    const result = await sweepCoworkerProvisioning({ runtime: flaky, workerDb, port, sleep: noSleep });
    expect(result).toMatchObject({ removed: 1, failed: 1, stopped: false });
    expect(await row(a)).toEqual({ status: 'disabled', external_agent_id: 'agent-a', external_grant_id: 'grant-a' });
    expect(await row(b)).toEqual({ status: 'disabled', external_agent_id: null, external_grant_id: null });
  });

  it('paces gateway calls across provisions, removals, and hand-off queue entries to stay under 30 calls/min (L6, #7295)', async () => {
    const [a, b, c] = [...orgs].sort() as [string, string, string, string];
    await age(a, 0);
    await age(b, 0);
    await setRow(c, 'disabled', 'agent-c', 'grant-c');
    const purged = await purgeableOrg('paced', 'agent-paced');
    expect(await purge(purged)).toBe(0);

    let clock = 1_000_000;
    const sleeps: number[] = [];
    const callTimes: number[] = [];
    const timedPort: AgentProvisioningPort = {
      async provisionOrgDefault(input) {
        callTimes.push(clock);
        return { externalAgentId: `agent-${input.orgId.slice(0, 8)}`, externalGrantId: null, status: 'active' };
      },
      async setEntitlement(input) {
        // Removal / agent-end makes 2 HTTP calls (GET + DELETE).
        callTimes.push(clock, clock);
        return { orgId: input.orgId, coworkerKey: input.coworkerKey, status: input.status, externalAgentId: null, externalGrantId: null };
      },
    };
    const result = await sweepCoworkerProvisioning({
      runtime: workerRuntime,
      workerDb,
      port: timedPort,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(result).toMatchObject({ provisioned: 2, removed: 1, ended: 1, failed: 0, stopped: false });
    // Order: provision(a, w=1) -> sleep 2200 -> provision(b, w=1) -> sleep 2200 -> remove(c, w=2) -> sleep 4400 -> agent-end(purged, w=2).
    expect(sleeps).toEqual([COWORKER_PROVISION_CALL_GAP_MS, COWORKER_PROVISION_CALL_GAP_MS, 2 * COWORKER_PROVISION_CALL_GAP_MS]);
    // At COWORKER_PROVISION_CALL_GAP_MS = 2200ms per call weight, any 60-second window holds at most 28 calls (< 30/min limit).
    expect(Math.floor(60_000 / (2 * COWORKER_PROVISION_CALL_GAP_MS)) * 2 + 2).toBeLessThanOrEqual(30);
    expect(callTimes).toHaveLength(6);
  });

  it('sweeps add-on coworker roles (finance, sales, marketing), reconciles pending grant_id, and enforces worker-only access on coworker_provision_due_roles (#7289)', async () => {
    const [org] = orgs as [string];
    await expect(sql`SELECT * FROM ludy_kernel.coworker_provision_due_roles(7, 10)`.execute(appDb)).rejects.toThrow();

    // Seed active finance (missing agent_id), active sales (booting with agent_id, missing grant_id, updated 2m ago), and disabled marketing (needs removal).
    await sqlAdmin(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_agent_id, external_grant_id, updated_at)
       VALUES
         ($1, 'finance', 'active', NULL, NULL, now()),
         ($1, 'sales', 'active', 'agent-dy-1', NULL, now() - interval '2 minutes'),
         ($1, 'marketing', 'disabled', 'agent-uy-1', 'grant-uy-1', now())`,
      [org],
    );

    const roleCalls: Array<{ op: 'provision' | 'disable'; coworkerKey: string; displayName?: string | undefined }> = [];
    const multiRolePort: AgentProvisioningPort = {
      async provisionOrgDefault(input) {
        roleCalls.push({ op: 'provision', coworkerKey: input.coworkerKey, displayName: input.displayName });
        if (input.coworkerKey === 'finance') {
          return { externalAgentId: 'agent-ly-1', externalGrantId: 'grant-ly-1', status: 'active' };
        }
        return { externalAgentId: 'agent-dy-1', externalGrantId: 'grant-dy-1', status: 'active' };
      },
      async setEntitlement(input) {
        roleCalls.push({ op: 'disable', coworkerKey: input.coworkerKey });
        return { orgId: input.orgId, coworkerKey: input.coworkerKey, status: input.status, externalAgentId: null, externalGrantId: null };
      },
    };

    const result = await sweepCoworkerProvisioning({ runtime: workerRuntime, workerDb, port: multiRolePort, sleep: noSleep });
    expect(result).toMatchObject({ provisioned: 2, removed: 1, failed: 0, stopped: false });
    expect(roleCalls).toEqual([
      { op: 'provision', coworkerKey: 'finance', displayName: 'Ly' },
      { op: 'disable', coworkerKey: 'marketing' },
      { op: 'provision', coworkerKey: 'sales', displayName: 'Dy' },
    ]);

    const rows = (
      await sqlAdmin<{ coworker_key: string; status: string; external_agent_id: string | null; external_grant_id: string | null }>(
        `SELECT coworker_key, status, external_agent_id, external_grant_id FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 ORDER BY coworker_key`,
        [org],
      )
    ).rows;
    expect(rows).toEqual([
      { coworker_key: 'finance', status: 'active', external_agent_id: 'agent-ly-1', external_grant_id: 'grant-ly-1' },
      { coworker_key: 'marketing', status: 'disabled', external_agent_id: null, external_grant_id: null },
      { coworker_key: 'sales', status: 'active', external_agent_id: 'agent-dy-1', external_grant_id: 'grant-dy-1' },
    ]);
  });

  it('supports 1-click self-serve enable/disable via PUT /api/orgs/:orgId/coworkers/:key for all 4 roles and refuses non-admins before calling the gateway (#7289)', async () => {
    const [org, otherOrg] = orgs as [string, string];
    const ownerUserId = ownerOf[org] as string;
    const outsiderUserId = ownerOf[otherOrg] as string;
    const gatewayCalls: Array<{ coworkerKey: string; status: string; displayName?: string | undefined; externalAgentId?: string | undefined }> = [];
    let nextFailure: Error | null = null;
    let nextGrantId: string | null = 'grant-auto-1';

    const fakeProvisioning: AgentProvisioningPort = {
      async provisionOrgDefault(input) {
        return { externalAgentId: `agent-${input.coworkerKey}`, externalGrantId: nextGrantId, status: 'active' };
      },
      async setEntitlement(input) {
        gatewayCalls.push({
          coworkerKey: input.coworkerKey,
          status: input.status,
          displayName: input.displayName,
          externalAgentId: input.externalAgentId,
        });
        if (nextFailure) throw nextFailure;
        if (input.status === 'active') {
          return {
            orgId: input.orgId,
            coworkerKey: input.coworkerKey,
            status: 'active',
            externalAgentId: `agent-${input.coworkerKey}-1`,
            externalGrantId: nextGrantId,
          };
        }
        return { orgId: input.orgId, coworkerKey: input.coworkerKey, status: 'disabled', externalAgentId: null, externalGrantId: null };
      },
    };

    const app = new Hono<{ Variables: { user: AuthUser } }>();
    app.use('*', async (c, next) => {
      const uid = c.req.header('x-test-user') ?? ownerUserId;
      c.set('user', { userId: uid, issuer: 'cw-provision', subject: uid, aal: 'aal1' } as AuthUser);
      await next();
    });
    mountCoworkerChatRoutes(app, {
      config: { AUTH_ISSUER: 'cw-provision', PUBLIC_URL: 'http://localhost', APP_URL: 'http://localhost' } as unknown as Config,
      runtime: appRuntime,
      externalAgentChat: NOOP_EXTERNAL_AGENT_CHAT_PORT,
      agentProvisioning: fakeProvisioning,
      provisionOrgLimiter: new RateLimiter({ perMinute: 20, maxKeys: 100 }),
      provisionAppLimiter: new RateLimiter({ perMinute: 40, maxKeys: 1 }),
      problem: (c, error) => {
        if (error instanceof DomainError) return c.json({ code: error.code, message: error.message }, error.status as 400);
        return c.json({ code: 'INTERNAL' }, 500);
      },
    });

    // Non-member / non-admin is rejected with zero gateway calls.
    const denied = await app.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': outsiderUserId },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(denied.status).toBe(403);
    expect(gatewayCalls).toEqual([]);

    // Owner 1-click enables finance (Ly) -> active with auto-minted grant_id.
    const enableLy = await app.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(enableLy.status).toBe(200);
    expect(await enableLy.json()).toMatchObject({
      entitlement: { coworkerKey: 'finance', status: 'active', externalAgentId: 'agent-finance-1', externalGrantId: 'grant-auto-1' },
    });
    expect(gatewayCalls).toEqual([{ coworkerKey: 'finance', status: 'active', displayName: 'Ly', externalAgentId: undefined }]);

    // Owner 1-click enables sales (Dy) while gateway is still booting (grant_id null) -> stored active without grant_id (UI shows preparing).
    nextGrantId = null;
    const enableDy = await app.request(`/api/orgs/${org}/coworkers/sales`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(enableDy.status).toBe(200);
    expect(await enableDy.json()).toMatchObject({
      entitlement: { coworkerKey: 'sales', status: 'active', externalAgentId: 'agent-sales-1', externalGrantId: null },
    });

    // GET /api/orgs/:orgId/coworkers reports provisioningEnabled: true.
    const listRes = await app.request(`/api/orgs/${org}/coworkers`, { method: 'GET' });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({ provisioningEnabled: true });

    // Owner 1-click disables finance (Ly) -> gateway removes agent and IDs are cleared.
    const disableLy = await app.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disableLy.status).toBe(200);
    expect(await disableLy.json()).toMatchObject({
      entitlement: { coworkerKey: 'finance', status: 'disabled', externalAgentId: null, externalGrantId: null },
    });

    // Owner 1-click enables marketing (Uy) after a previous manual/stale agent+grant existed and gateway provisions a NEW agent without grant_id yet -> must NOT reuse stale grant_id.
    await sqlAdmin(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_agent_id, external_grant_id)
       VALUES ($1, 'marketing', 'disabled', 'agent-old-uy', 'grant-stale-uy')`,
      [org],
    );
    nextGrantId = null;
    const enableUy = await app.request(`/api/orgs/${org}/coworkers/marketing`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(enableUy.status).toBe(200);
    expect(await enableUy.json()).toMatchObject({
      entitlement: { coworkerKey: 'marketing', status: 'active', externalAgentId: 'agent-marketing-1', externalGrantId: null },
    });

    // Owner 1-click disables sales (Dy) when gateway returns 401/409 -> disabled immediately with removal_pending=true so chat stops and background sweep retries DELETE.
    nextFailure = new ExternalAgentHttpError(401, 'auth failed', { errorCode: 'authentication_error', retryable: false });
    const disableDy = await app.request(`/api/orgs/${org}/coworkers/sales`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disableDy.status).toBe(200);
    expect(await disableDy.json()).toMatchObject({
      entitlement: { coworkerKey: 'sales', status: 'disabled', externalAgentId: 'agent-sales-1', externalGrantId: null },
    });

    // Disabling a pending coworker with external_agent_id=null sets removal_pending=true so coworker_provision_due_roles still lists it for removal.
    await sqlAdmin(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_agent_id, external_grant_id)
       VALUES ($1, 'gm', 'active', NULL, NULL)
       ON CONFLICT (org_id, coworker_key) DO UPDATE SET status = 'active', external_agent_id = NULL, external_grant_id = NULL`,
      [org],
    );
    nextFailure = new ExternalAgentHttpError(409, 'still pending', { errorCode: 'agent_pending', retryable: true });
    const disablePendingGm = await app.request(`/api/orgs/${org}/coworkers/gm`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disablePendingGm.status).toBe(200);
    const pendingDue = (
      await sql<{ coworker_key: string; action: string; external_agent_id: string | null }>`
        SELECT coworker_key, action, external_agent_id FROM ludy_kernel.coworker_provision_due_roles(7, 20) WHERE org_id = ${org}::uuid AND coworker_key = 'gm'`.execute(workerDb)
    ).rows;
    expect(pendingDue).toEqual([{ coworker_key: 'gm', action: 'remove', external_agent_id: null }]);

    // Re-enabling a disabled row that still holds old ids followed by a POST timeout clears old ids to null (preparing, never "active" on a dead agent).
    await sqlAdmin(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_agent_id, external_grant_id)
       VALUES ($1, 'finance', 'disabled', 'agent-dead-ly', 'grant-dead-ly')
       ON CONFLICT (org_id, coworker_key) DO UPDATE SET status = 'disabled', external_agent_id = 'agent-dead-ly', external_grant_id = 'grant-dead-ly'`,
      [org],
    );
    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';
    nextFailure = timeoutErr;
    const timeoutEnable = await app.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(timeoutEnable.status).toBe(200);
    expect(await timeoutEnable.json()).toMatchObject({
      entitlement: { coworkerKey: 'finance', status: 'active', externalAgentId: null, externalGrantId: null },
    });

    // Definitive refusals (402 payment_required -> 402 EXTERNAL_AGENT_BILLING_REQUIRED and 409 provision_limit_reached -> 422 EXTERNAL_AGENT_REJECTED)
    // compensate the intent row back to disabled (preserving removal_pending!) and return the mapped error (#13485).
    for (const { refusal, expectedStatus, expectedCode } of [
      {
        refusal: new ExternalAgentHttpError(402, 'no payment', { errorCode: 'payment_required', retryable: false }),
        expectedStatus: 402,
        expectedCode: 'EXTERNAL_AGENT_BILLING_REQUIRED',
      },
      {
        refusal: new ExternalAgentHttpError(409, 'limit reached', { errorCode: 'provision_limit_reached', retryable: false }),
        expectedStatus: 422,
        expectedCode: 'EXTERNAL_AGENT_REJECTED',
      },
    ]) {
      await sqlAdmin(
        `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'disabled', external_agent_id = NULL, external_grant_id = NULL, removal_pending = true WHERE org_id = $1 AND coworker_key = 'finance'`,
        [org],
      );
      nextFailure = refusal;
      const refusedRes = await app.request(`/api/orgs/${org}/coworkers/finance`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'active' }),
      });
      expect(refusedRes.status).toBe(expectedStatus);
      expect(await refusedRes.json()).toMatchObject({ code: expectedCode });
      const afterRefusal = (
        await sqlAdmin<{ status: string; removal_pending: boolean }>(
          `SELECT status, removal_pending FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
          [org],
        )
      ).rows[0];
      expect(afterRefusal).toEqual({ status: 'disabled', removal_pending: true });
    }

    // Final disable write with deletedAgentId=null must not wipe a new external_agent_id recorded by a concurrent enable.
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'disabled', external_agent_id = 'agent-race-new', external_grant_id = NULL, removal_pending = true WHERE org_id = $1 AND coworker_key = 'finance'`,
      [org],
    );
    const raceCleared = await appRuntime.execute<{ externalAgentId: string | null }>(
      'kernel.coworker.entitlement.set',
      { coworkerKey: 'finance', status: 'disabled', externalAgentId: null, externalGrantId: null, removalPending: false, onlyIfStatus: 'disabled', deletedAgentId: null },
      { actor: { type: 'user', userId: ownerUserId, aal: 'aal1' }, orgId: org },
    );
    expect(raceCleared.externalAgentId).toBe('agent-race-new');

    // Refusal compensation with expectedAgentId=null must not overwrite a concurrent enable that already recorded a live agent id.
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'active', external_agent_id = 'agent-live-b', external_grant_id = 'grant-live-b', removal_pending = false WHERE org_id = $1 AND coworker_key = 'finance'`,
      [org],
    );
    const guardedComp = await appRuntime.execute<{ status: string; externalAgentId: string | null }>(
      'kernel.coworker.entitlement.set',
      { coworkerKey: 'finance', status: 'disabled', externalAgentId: null, externalGrantId: null, removalPending: false, onlyIfStatus: 'active', expectedAgentId: null },
      { actor: { type: 'user', userId: ownerUserId, aal: 'aal1' }, orgId: org },
    );
    expect(guardedComp).toMatchObject({ status: 'active', externalAgentId: 'agent-live-b' });

    // Null-id removal returning removedAgentId resets a concurrently re-enabled active row pointing at that deleted agent so the sweep re-provisions it.
    const resetRes = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      { coworkerKey: 'finance', outcome: 'removed', externalAgentId: null, removedAgentId: 'agent-live-b', resetActiveIfDeleted: true },
      { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId: org },
    );
    expect(resetRes.recorded).toBe(true);
    const afterReset = (
      await sqlAdmin<{ status: string; external_agent_id: string | null }>(
        `SELECT status, external_agent_id FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
        [org],
      )
    ).rows[0];
    expect(afterReset).toEqual({ status: 'active', external_agent_id: null });

    // Ambiguous provision failure after a concurrent disable marks removal_pending=true and returns the disabled row.
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'disabled', external_agent_id = NULL, external_grant_id = NULL, removal_pending = false WHERE org_id = $1 AND coworker_key = 'finance'`,
      [org],
    );
    const markedDisabled = await appRuntime.execute<{ status: string }>(
      'kernel.coworker.entitlement.set',
      { coworkerKey: 'finance', status: 'active', allowPendingProvision: true, markRemovalIfDisabled: true },
      { actor: { type: 'user', userId: ownerUserId, aal: 'aal1' }, orgId: org },
    );
    expect(markedDisabled.status).toBe('disabled');
    const markedRow = (
      await sqlAdmin<{ removal_pending: boolean }>(
        `SELECT removal_pending FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
        [org],
      )
    ).rows[0];
    expect(markedRow).toEqual({ removal_pending: true });

    // Overlapping disable that started with expectedAgentId=null but deleted agent-overlap-1 clears the disabled row holding agent-overlap-1 (both HTTP entitlement.set and worker provision.record).
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'disabled', external_agent_id = 'agent-overlap-1', external_grant_id = NULL, removal_pending = true WHERE org_id = $1 AND coworker_key = 'finance'`,
      [org],
    );
    const clearedOverlap = await appRuntime.execute<{ externalAgentId: string | null }>(
      'kernel.coworker.entitlement.set',
      { coworkerKey: 'finance', status: 'disabled', externalAgentId: null, externalGrantId: null, removalPending: false, onlyIfStatus: 'disabled', expectedAgentId: null, deletedAgentId: 'agent-overlap-1' },
      { actor: { type: 'user', userId: ownerUserId, aal: 'aal1' }, orgId: org },
    );
    expect(clearedOverlap.externalAgentId).toBeNull();

    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'disabled', external_agent_id = 'agent-overlap-2', external_grant_id = NULL, removal_pending = true WHERE org_id = $1 AND coworker_key = 'finance'`,
      [org],
    );
    const workerClearedOverlap = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      { coworkerKey: 'finance', outcome: 'removed', externalAgentId: null, removedAgentId: 'agent-overlap-2', resetActiveIfDeleted: true },
      { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId: org },
    );
    expect(workerClearedOverlap.recorded).toBe(true);
    const afterWorkerOverlap = (
      await sqlAdmin<{ external_agent_id: string | null; removal_pending: boolean }>(
        `SELECT external_agent_id, removal_pending FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
        [org],
      )
    ).rows[0];
    expect(afterWorkerOverlap).toEqual({ external_agent_id: null, removal_pending: false });

    // Per-org interactive toggle rate limiter returns 429 for a noisy org without starving another org.
    const limitedApp = new Hono<{ Variables: { user: AuthUser } }>();
    limitedApp.use('*', async (c, next) => {
      const uid = c.req.header('x-test-user') ?? ownerUserId;
      c.set('user', { userId: uid, issuer: 'cw-provision', subject: uid, aal: 'aal1' } as AuthUser);
      await next();
    });
    nextFailure = null;
    nextGrantId = 'grant-rate-ok';
    mountCoworkerChatRoutes(limitedApp, {
      config: { AUTH_ISSUER: 'cw-provision', PUBLIC_URL: 'http://localhost', APP_URL: 'http://localhost' } as unknown as Config,
      runtime: appRuntime,
      externalAgentChat: NOOP_EXTERNAL_AGENT_CHAT_PORT,
      agentProvisioning: fakeProvisioning,
      provisionOrgLimiter: new RateLimiter({ perMinute: 1, maxKeys: 10 }),
      provisionAppLimiter: new RateLimiter({ perMinute: 5, maxKeys: 1 }),
      problem: (c, error) => {
        if (error instanceof DomainError) return c.json({ code: error.code, message: error.message }, error.status as 400);
        return c.json({ code: 'INTERNAL' }, 500);
      },
    });
    const orgAFirst = await limitedApp.request(`/api/orgs/${org}/coworkers/marketing`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': ownerUserId },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(orgAFirst.status).toBe(200);
    // Second enable in the same org hits 429 RATE_LIMITED without starving another org.
    const orgASecondEnable = await limitedApp.request(`/api/orgs/${org}/coworkers/sales`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': ownerUserId },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(orgASecondEnable.status).toBe(429);
    // Disable while rate-limited STILL commits disabled + removal_pending=true immediately and skips the gateway call for the sweep.
    const callsBeforeRateLimitedDisable = gatewayCalls.length;
    const orgADisableUnderLimit = await limitedApp.request(`/api/orgs/${org}/coworkers/marketing`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': ownerUserId },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(orgADisableUnderLimit.status).toBe(200);
    expect(gatewayCalls.length).toBe(callsBeforeRateLimitedDisable);
    const afterRateLimitedDisable = (
      await sqlAdmin<{ status: string; removal_pending: boolean }>(
        `SELECT status, removal_pending FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'marketing'`,
        [org],
      )
    ).rows[0];
    expect(afterRateLimitedDisable).toEqual({ status: 'disabled', removal_pending: true });
    const orgBFirst = await limitedApp.request(`/api/orgs/${otherOrg}/coworkers/marketing`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-test-user': outsiderUserId },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(orgBFirst.status).toBe(200);

    // Disable charges weight 2 (GET + DELETE): with app bucket=2, a single disable exhausts the bucket so an immediate follow-up enable returns 429.
    const weightedApp = new Hono<{ Variables: { user: AuthUser } }>();
    weightedApp.use('*', async (c, next) => {
      c.set('user', { userId: ownerUserId, issuer: 'cw-provision', subject: ownerUserId, aal: 'aal1' } as AuthUser);
      await next();
    });
    mountCoworkerChatRoutes(weightedApp, {
      config: { AUTH_ISSUER: 'cw-provision', PUBLIC_URL: 'http://localhost', APP_URL: 'http://localhost' } as unknown as Config,
      runtime: appRuntime,
      externalAgentChat: NOOP_EXTERNAL_AGENT_CHAT_PORT,
      agentProvisioning: fakeProvisioning,
      provisionOrgLimiter: new RateLimiter({ perMinute: 10, maxKeys: 10 }),
      provisionAppLimiter: new RateLimiter({ perMinute: 2, maxKeys: 1 }),
      problem: (c, error) => {
        if (error instanceof DomainError) return c.json({ code: error.code, message: error.message }, error.status as 400);
        return c.json({ code: 'INTERNAL' }, 500);
      },
    });
    const weightedDisable = await weightedApp.request(`/api/orgs/${org}/coworkers/marketing`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(weightedDisable.status).toBe(200);
    const weightedFollowupEnable = await weightedApp.request(`/api/orgs/${org}/coworkers/sales`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(weightedFollowupEnable.status).toBe(429);

    // reconcile_due returns false if the role was disabled after the due list was read, and rejects non-system actors.
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'disabled', external_agent_id = NULL, external_grant_id = NULL WHERE org_id = $1 AND coworker_key = 'sales'`,
      [org],
    );
    const reconcileCheck = await workerRuntime.query<{ due: boolean }>(
      'kernel.coworker.provision.reconcile_due',
      { coworkerKey: 'sales', externalAgentId: 'agent-sales-1' },
      { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId: org },
    );
    expect(reconcileCheck.due).toBe(false);
    await expect(
      appRuntime.query('kernel.coworker.provision.reconcile_due', { coworkerKey: 'sales', externalAgentId: 'agent-sales-1' }, { actor: { type: 'user', userId: ownerUserId, aal: 'aal1' }, orgId: org }),
    ).rejects.toThrow();

    // reconcile_grant CAS replaces a dead/replaced booting agent A with replacement agent B (both without a grant and with a grant).
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'active', external_agent_id = 'agent-boot-a', external_grant_id = NULL WHERE org_id = $1 AND coworker_key = 'sales'`,
      [org],
    );
    const replaceNoGrant = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      { coworkerKey: 'sales', outcome: 'provisioned', externalAgentId: 'agent-boot-b', expectedAgentId: 'agent-boot-a' },
      { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId: org },
    );
    expect(replaceNoGrant.recorded).toBe(true);
    const replaceWithGrant = await workerRuntime.execute<{ recorded: boolean }>(
      'kernel.coworker.provision.record',
      { coworkerKey: 'sales', outcome: 'provisioned', externalAgentId: 'agent-boot-c', externalGrantId: 'grant-boot-c', expectedAgentId: 'agent-boot-b' },
      { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId: org },
    );
    expect(replaceWithGrant.recorded).toBe(true);
    const afterReplace = (
      await sqlAdmin<{ external_agent_id: string | null; external_grant_id: string | null }>(
        `SELECT external_agent_id, external_grant_id FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'sales'`,
        [org],
      )
    ).rows[0];
    expect(afterReplace).toEqual({ external_agent_id: 'agent-boot-c', external_grant_id: 'grant-boot-c' });
  });

  it('guards 1-click enable success write with expectedAgentId against concurrent disable and re-enable race (#7289)', async () => {
    const [org] = orgs as [string, string];
    const ownerUserId = ownerOf[org] as string;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_agent_id, external_grant_id, removal_pending)
       VALUES ($1, 'finance', 'disabled', NULL, NULL, false)
       ON CONFLICT (org_id, coworker_key) DO UPDATE SET status = 'disabled', external_agent_id = NULL, external_grant_id = NULL, removal_pending = false`,
      [org],
    );

    let activeCallCount = 0;
    let resolveFirstEnable!: () => void;
    let notifyFirstEnableStarted!: () => void;
    const firstEnableStarted = new Promise<void>((resolve) => {
      notifyFirstEnableStarted = resolve;
    });
    const firstEnableGate = new Promise<void>((resolve) => {
      resolveFirstEnable = resolve;
    });

    const raceProvisioning: AgentProvisioningPort = {
      async provisionOrgDefault(input) {
        return { externalAgentId: `agent-${input.coworkerKey}`, externalGrantId: null, status: 'active' };
      },
      async setEntitlement(input) {
        if (input.status === 'active') {
          activeCallCount += 1;
          if (activeCallCount === 1) {
            notifyFirstEnableStarted();
            await firstEnableGate;
            return {
              orgId: input.orgId,
              coworkerKey: input.coworkerKey,
              status: 'active',
              externalAgentId: 'agent-stale-1',
              externalGrantId: 'grant-stale-1',
            };
          }
          return {
            orgId: input.orgId,
            coworkerKey: input.coworkerKey,
            status: 'active',
            externalAgentId: 'agent-fresh-2',
            externalGrantId: 'grant-fresh-2',
          };
        }
        return {
          orgId: input.orgId,
          coworkerKey: input.coworkerKey,
          status: 'disabled',
          externalAgentId: null,
          externalGrantId: null,
          removedAgentId: input.externalAgentId ?? null,
        };
      },
    };

    const app = new Hono<{ Variables: { user: AuthUser } }>();
    app.use('*', async (c, next) => {
      c.set('user', { userId: ownerUserId, issuer: 'cw-provision', subject: ownerUserId, aal: 'aal1' } as AuthUser);
      await next();
    });
    mountCoworkerChatRoutes(app, {
      config: { AUTH_ISSUER: 'cw-provision', PUBLIC_URL: 'http://localhost', APP_URL: 'http://localhost' } as unknown as Config,
      runtime: appRuntime,
      externalAgentChat: NOOP_EXTERNAL_AGENT_CHAT_PORT,
      agentProvisioning: raceProvisioning,
      provisionOrgLimiter: new RateLimiter({ perMinute: 20, maxKeys: 100 }),
      provisionAppLimiter: new RateLimiter({ perMinute: 40, maxKeys: 1 }),
      problem: (c, error) => {
        if (error instanceof DomainError) return c.json({ code: error.code, message: error.message }, error.status as 400);
        return c.json({ code: 'INTERNAL' }, 500);
      },
    });

    // 1. Start slow Enable #1 and wait until its gateway call is in flight.
    const slowEnablePromise = app.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    await firstEnableStarted;

    // 2. User disables and immediately re-enables while Enable #1 is still in flight.
    const disableRes = await app.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disableRes.status).toBe(200);

    const fastReEnableRes = await app.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(fastReEnableRes.status).toBe(200);
    expect(await fastReEnableRes.json()).toMatchObject({
      entitlement: {
        coworkerKey: 'finance',
        status: 'active',
        externalAgentId: 'agent-fresh-2',
        externalGrantId: 'grant-fresh-2',
      },
    });

    // 3. Slow Enable #1 completes with stale/revoked ids: CAS rejects the stale write and returns the live row.
    resolveFirstEnable();
    const slowEnableRes = await slowEnablePromise;
    expect(slowEnableRes.status).toBe(200);
    expect(await slowEnableRes.json()).toMatchObject({
      entitlement: {
        coworkerKey: 'finance',
        status: 'active',
        externalAgentId: 'agent-fresh-2',
        externalGrantId: 'grant-fresh-2',
      },
    });

    const persisted = (
      await sqlAdmin<{ status: string; external_agent_id: string | null; external_grant_id: string | null; removal_pending: boolean }>(
        `SELECT status, external_agent_id, external_grant_id, removal_pending FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
        [org],
      )
    ).rows[0];
    expect(persisted).toEqual({
      status: 'active',
      external_agent_id: 'agent-fresh-2',
      external_grant_id: 'grant-fresh-2',
      removal_pending: false,
    });

    // 4. Same-agent grant fill: if a sweep recorded agent-fresh-2 with null grant while enable was in flight, enable still fills the missing grant.
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET external_grant_id = NULL WHERE org_id = $1 AND coworker_key = 'finance'`,
      [org],
    );
    const filledGrant = await appRuntime.execute<{ externalAgentId: string | null; externalGrantId: string | null }>(
      'kernel.coworker.entitlement.set',
      {
        coworkerKey: 'finance',
        status: 'active',
        externalAgentId: 'agent-fresh-2',
        externalGrantId: 'grant-filled-2',
        externalGrantMode: 'company',
        removalPending: false,
        onlyIfStatus: 'active',
        expectedAgentId: null,
      },
      { actor: { type: 'user', userId: ownerUserId, aal: 'aal1' }, orgId: org },
    );
    expect(filledGrant).toMatchObject({ externalAgentId: 'agent-fresh-2', externalGrantId: 'grant-filled-2' });

    // 5. Reverse-order ABA race: both Enable #1 and Enable #2 start from null id, Enable #1 finishes BEFORE Enable #2.
    // The monotonic updatedAt CAS rejects stale Enable #1 while Enable #2 is still in flight, so Enable #2 writes agent-fresh-aba-2 cleanly.
    await sqlAdmin(
      `UPDATE ludy_kernel.org_coworker_entitlement SET status = 'disabled', external_agent_id = NULL, external_grant_id = NULL, removal_pending = false WHERE org_id = $1 AND coworker_key = 'finance'`,
      [org],
    );

    let abaActiveCallCount = 0;
    let notifyAbaFirstStarted!: () => void;
    let notifyAbaSecondStarted!: () => void;
    let resolveAbaFirst!: () => void;
    let resolveAbaSecond!: () => void;
    const abaFirstStarted = new Promise<void>((resolve) => {
      notifyAbaFirstStarted = resolve;
    });
    const abaSecondStarted = new Promise<void>((resolve) => {
      notifyAbaSecondStarted = resolve;
    });
    const abaFirstGate = new Promise<void>((resolve) => {
      resolveAbaFirst = resolve;
    });
    const abaSecondGate = new Promise<void>((resolve) => {
      resolveAbaSecond = resolve;
    });

    const abaProvisioning: AgentProvisioningPort = {
      async provisionOrgDefault(input) {
        return { externalAgentId: `agent-${input.coworkerKey}`, externalGrantId: null, status: 'active' };
      },
      async setEntitlement(input) {
        if (input.status === 'active') {
          abaActiveCallCount += 1;
          if (abaActiveCallCount === 1) {
            notifyAbaFirstStarted();
            await abaFirstGate;
            return {
              orgId: input.orgId,
              coworkerKey: input.coworkerKey,
              status: 'active',
              externalAgentId: 'agent-stale-aba-1',
              externalGrantId: 'grant-stale-aba-1',
            };
          }
          notifyAbaSecondStarted();
          await abaSecondGate;
          return {
            orgId: input.orgId,
            coworkerKey: input.coworkerKey,
            status: 'active',
            externalAgentId: 'agent-fresh-aba-2',
            externalGrantId: 'grant-fresh-aba-2',
          };
        }
        return {
          orgId: input.orgId,
          coworkerKey: input.coworkerKey,
          status: 'disabled',
          externalAgentId: null,
          externalGrantId: null,
          removedAgentId: input.externalAgentId ?? null,
        };
      },
    };

    const abaApp = new Hono<{ Variables: { user: AuthUser } }>();
    abaApp.use('*', async (c, next) => {
      c.set('user', { userId: ownerUserId, issuer: 'cw-provision', subject: ownerUserId, aal: 'aal1' } as AuthUser);
      await next();
    });
    mountCoworkerChatRoutes(abaApp, {
      config: { AUTH_ISSUER: 'cw-provision', PUBLIC_URL: 'http://localhost', APP_URL: 'http://localhost' } as unknown as Config,
      runtime: appRuntime,
      externalAgentChat: NOOP_EXTERNAL_AGENT_CHAT_PORT,
      agentProvisioning: abaProvisioning,
      provisionOrgLimiter: new RateLimiter({ perMinute: 20, maxKeys: 100 }),
      provisionAppLimiter: new RateLimiter({ perMinute: 40, maxKeys: 1 }),
      problem: (c, error) => {
        if (error instanceof DomainError) return c.json({ code: error.code, message: error.message }, error.status as 400);
        return c.json({ code: 'INTERNAL' }, 500);
      },
    });

    const abaFirstPromise = abaApp.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    await abaFirstStarted;

    const abaDisableRes = await abaApp.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(abaDisableRes.status).toBe(200);

    const abaSecondPromise = abaApp.request(`/api/orgs/${org}/coworkers/finance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    await abaSecondStarted;

    // Release stale Enable #1 BEFORE fresh Enable #2.
    resolveAbaFirst();
    const abaFirstRes = await abaFirstPromise;
    expect(abaFirstRes.status).toBe(200);
    expect(await abaFirstRes.json()).toMatchObject({
      entitlement: {
        coworkerKey: 'finance',
        status: 'active',
        externalAgentId: null,
        externalGrantId: null,
      },
    });

    // Now release fresh Enable #2 and verify it records the live agent cleanly.
    resolveAbaSecond();
    const abaSecondRes = await abaSecondPromise;
    expect(abaSecondRes.status).toBe(200);
    expect(await abaSecondRes.json()).toMatchObject({
      entitlement: {
        coworkerKey: 'finance',
        status: 'active',
        externalAgentId: 'agent-fresh-aba-2',
        externalGrantId: 'grant-fresh-aba-2',
      },
    });

    const persistedAba = (
      await sqlAdmin<{ status: string; external_agent_id: string | null; external_grant_id: string | null; removal_pending: boolean }>(
        `SELECT status, external_agent_id, external_grant_id, removal_pending FROM ludy_kernel.org_coworker_entitlement WHERE org_id = $1 AND coworker_key = 'finance'`,
        [org],
      )
    ).rows[0];
    expect(persistedAba).toEqual({
      status: 'active',
      external_agent_id: 'agent-fresh-aba-2',
      external_grant_id: 'grant-fresh-aba-2',
      removal_pending: false,
    });
  });

  it('auto-binds sealed wake credentials on provisioning, preserves manual owner wake targets, skips unsafe wake metadata, and enforces worker-only bind_wake (#13531)', async () => {
    const [orgA, orgB, orgC, orgD] = orgs as [string, string, string, string];
    const vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const publicResolve = async () => [{ address: '93.184.216.34' }];
    const privateResolve = async () => [{ address: '127.0.0.1' }];

    async function insertCompanyGrant(orgId: string, userId: string): Promise<string> {
      const id = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Test Provisioning MCP', 'client.example.test', ARRAY['ludy.read']::text[], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, id, userId, `client-${id}`, `oauth-${id}`],
      );
      return id;
    }

    const grantA = await insertCompanyGrant(orgA, ownerOf[orgA] as string);
    const grantB = await insertCompanyGrant(orgB, ownerOf[orgB] as string);
    const grantC = await insertCompanyGrant(orgC, ownerOf[orgC] as string);
    const grantD = await insertCompanyGrant(orgD, ownerOf[orgD] as string);

    // 1. Happy path: gateway returns valid wakeUrl + wakeSecret (with uppercase grantId to verify lowercase normalization before sealing) -> sealed in agent_grant_wake, visible in readiness, audit has zero URL/secret.
    await setRow(orgA, 'active', null, null);
    const secretA = 'test-gateway-wake-value-0001';
    const wakeUrlA = 'https://wake.dosclaw.example/hooks/vy-secret-path-token';
    const wakePortA: AgentProvisioningPort = {
      async provisionOrgDefault() {
        return {
          externalAgentId: 'agent-wake-a',
          externalGrantId: grantA.toUpperCase(),
          status: 'active',
          wakeUrl: wakeUrlA,
          wakeSecret: secretA,
        };
      },
      async setEntitlement(input) {
        return { orgId: input.orgId, coworkerKey: input.coworkerKey, status: input.status, externalAgentId: null, externalGrantId: null };
      },
    };
    const resA = await sweepCoworkerProvisioning({
      runtime: workerRuntime,
      workerDb,
      port: wakePortA,
      broker: vault,
      wakeResolve: publicResolve,
      sleep: noSleep,
    });
    expect(resA).toMatchObject({ provisioned: 1, failed: 0 });

    const wakeRowA = (
      await sqlAdmin<{ url: string; enabled: boolean; secret_sealed: { keyId: string; envelope: string }; secret_hint: string }>(
        `SELECT url, enabled, secret_sealed, secret_hint FROM ludy_kernel.agent_grant_wake WHERE org_id = $1 AND grant_id = $2`,
        [orgA, grantA],
      )
    ).rows[0];
    expect(wakeRowA).toBeTruthy();
    expect(wakeRowA!.url).toBe(wakeUrlA);
    expect(wakeRowA!.enabled).toBe(true);
    expect(wakeRowA!.secret_hint).toMatch(/^whk_[0-9a-f]{8}$/);
    const opened = vault.open(
      { keyId: wakeRowA!.secret_sealed.keyId, envelope: Buffer.from(wakeRowA!.secret_sealed.envelope, 'base64') },
      { orgId: orgA, provider: MCP_WAKE_PROVIDER, externalAccountId: grantA },
    );
    expect(opened).toBe(secretA);

    const readinessA = await appRuntime.query<{
      coworkers: Array<{
        coworkerKey: string;
        state: string;
        externalAgentProvisioned: boolean;
        externalGrantReady: boolean;
        wakeBound: boolean;
      }>;
    }>(
      'kernel.coworker.readiness.list',
      {},
      { actor: { type: 'user', userId: ownerOf[orgA] as string, aal: 'aal1' }, orgId: orgA },
    );
    const gmA = readinessA.coworkers.find((c) => c.coworkerKey === 'gm');
    expect(gmA).toMatchObject({
      coworkerKey: 'gm',
      state: 'active_ready',
      externalAgentProvisioned: true,
      externalGrantReady: true,
      wakeBound: true,
    });

    const bindAuditA = (
      await sqlAdmin<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.coworker.provision.bind_wake' ORDER BY occurred_at DESC LIMIT 1`,
        [orgA],
      )
    ).rows[0];
    expect(bindAuditA?.detail).toMatchObject({
      grantId: grantA,
      host: 'wake.dosclaw.example',
      bound: true,
    });
    expect(JSON.stringify(bindAuditA?.detail ?? {})).not.toContain('vy-secret-path-token');
    expect(JSON.stringify(bindAuditA?.detail ?? {})).not.toContain(secretA);

    // 2. Manual owner wake config is NEVER overwritten by gateway auto-bind.
    const dummyWakeVal = 'x'.repeat(24);
    const manualSealed = vault.seal(dummyWakeVal, {
      orgId: orgB,
      provider: MCP_WAKE_PROVIDER,
      externalAccountId: grantB,
    });
    await appRuntime.execute(
      'kernel.mcp.wake.set',
      {
        grantId: grantB,
        url: 'https://owner.manual.example/hook',
        schedule: 'off',
        enabled: true,
        credential: {
          keyId: manualSealed.keyId,
          envelope: manualSealed.envelope.toString('base64'),
          hint: 'whk_1234abcd',
        },
      },
      { actor: { type: 'user', userId: ownerOf[orgB] as string, aal: 'aal1' }, orgId: orgB },
    );
    await setRow(orgB, 'active', null, null);
    const wakePortB: AgentProvisioningPort = {
      ...wakePortA,
      async provisionOrgDefault() {
        return {
          externalAgentId: 'agent-wake-b',
          externalGrantId: grantB,
          status: 'active',
          wakeUrl: 'https://gateway.should.not.overwrite.example/hook',
          wakeSecret: dummyWakeVal,
        };
      },
    };
    const resB = await sweepCoworkerProvisioning({
      runtime: workerRuntime,
      workerDb,
      port: wakePortB,
      broker: vault,
      wakeResolve: publicResolve,
      sleep: noSleep,
    });
    expect(resB).toMatchObject({ provisioned: 1, failed: 0 });
    const wakeRowB = (
      await sqlAdmin<{ url: string; secret_hint: string }>(
        `SELECT url, secret_hint FROM ludy_kernel.agent_grant_wake WHERE org_id = $1 AND grant_id = $2`,
        [orgB, grantB],
      )
    ).rows[0];
    expect(wakeRowB).toEqual({ url: 'https://owner.manual.example/hook', secret_hint: 'whk_1234abcd' });

    // 3. Unsafe wake metadata (private IP DNS) is skipped safely without failing agent provisioning.
    await setRow(orgC, 'active', null, null);
    const wakePortC: AgentProvisioningPort = {
      ...wakePortA,
      async provisionOrgDefault() {
        return {
          externalAgentId: 'agent-wake-c',
          externalGrantId: grantC,
          status: 'active',
          wakeUrl: 'https://internal.ssrf.example/hook',
          wakeSecret: dummyWakeVal,
        };
      },
    };
    const resC = await sweepCoworkerProvisioning({
      runtime: workerRuntime,
      workerDb,
      port: wakePortC,
      broker: vault,
      wakeResolve: privateResolve,
      sleep: noSleep,
    });
    expect(resC).toMatchObject({ provisioned: 1, failed: 0 });
    expect((await row(orgC))?.external_agent_id).toBe('agent-wake-c');
    const wakeRowC = (
      await sqlAdmin<{ url: string }>(
        `SELECT url FROM ludy_kernel.agent_grant_wake WHERE org_id = $1 AND grant_id = $2`,
        [orgC, grantC],
      )
    ).rows[0];
    expect(wakeRowC).toBeUndefined();

    // 4. Safe no-op when broker is unconfigured (noCredentialBroker).
    await setRow(orgD, 'active', null, null);
    const wakePortD: AgentProvisioningPort = {
      ...wakePortA,
      async provisionOrgDefault() {
        return {
          externalAgentId: 'agent-wake-d',
          externalGrantId: grantD,
          status: 'active',
          wakeUrl: 'https://wake.dosclaw.example/hooks/no-broker',
          wakeSecret: dummyWakeVal,
        };
      },
    };
    const resD = await sweepCoworkerProvisioning({
      runtime: workerRuntime,
      workerDb,
      port: wakePortD,
      broker: noCredentialBroker,
      wakeResolve: publicResolve,
      sleep: noSleep,
    });
    expect(resD).toMatchObject({ provisioned: 1, failed: 0 });
    const wakeRowD = (
      await sqlAdmin<{ url: string }>(
        `SELECT url FROM ludy_kernel.agent_grant_wake WHERE org_id = $1 AND grant_id = $2`,
        [orgD, grantD],
      )
    ).rows[0];
    expect(wakeRowD).toBeUndefined();

    // 5. Security boundary: ludy_app cannot call coworker_provision_bind_wake, human users cannot call kernel.coworker.provision.bind_wake,
    //    and a disabled coworker cannot bind a wake target even with a standing company grant.
    await expect(
      sql`SELECT ludy_kernel.coworker_provision_bind_wake('gm', ${grantD}::uuid, 'https://wake.dosclaw.example/h', '{"keyId":"k1","envelope":"AAAAAAAAAAAAAAAAAAAA"}'::jsonb, 'whk_00112233')`.execute(
        appDb,
      ),
    ).rejects.toThrow();
    await expect(
      appRuntime.execute(
        'kernel.coworker.provision.bind_wake',
        {
          coworkerKey: 'gm',
          grantId: grantD,
          url: 'https://wake.dosclaw.example/h',
          credential: { keyId: 'k1', envelope: 'AAAAAAAAAAAAAAAAAAAA', hint: 'whk_00112233' },
        },
        { actor: { type: 'user', userId: ownerOf[orgD] as string, aal: 'aal1' }, orgId: orgD },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await setRow(orgD, 'disabled', 'agent-wake-d', grantD);
    await expect(
      workerRuntime.execute(
        'kernel.coworker.provision.bind_wake',
        {
          coworkerKey: 'gm',
          grantId: grantD,
          url: 'https://wake.dosclaw.example/h',
          credential: { keyId: 'k1', envelope: 'AAAAAAAAAAAAAAAAAAAA', hint: 'whk_00112233' },
        },
        { actor: { type: 'system', component: 'kernel.coworker_provision' }, orgId: orgD },
      ),
    ).rejects.toMatchObject({ code: 'MCP_WAKE_GRANT_NOT_FOUND' });
  });
});
