// SPDX-License-Identifier: AGPL-3.0-only
// The per-call AI ledger on PostgreSQL 17 (#7279, plan section 8 "ai_run and ai_step"): one ludy_kernel.ai_step row per metered call, whatever its outcome, ids, counts, money and
// fixed codes only; kept 180 days by the nightly retention job; deleted with the org.
//   - a succeeded call writes one row with its tokens, its cost as a decimal string and the model name and request id of the answer when they are safe labels;
//   - a call that failed writes a failed row at zero, a call the budget refused writes a refused row at zero, and the member's own calls are written as the member;
//   - nobody but the system (or a member, for the member command) writes a row, and a value that could hold text is refused by the command and by the table;
//   - the retention prune deletes only rows past the period, and only for the worker login role.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered, withAiScope } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { MEMBER_ROLES } from '@ludy/db';
import { Runtime, defineQuery } from '@ludy/kernel-runtime';
import { z } from 'zod';
import { memberMeter, systemMeter } from '../src/ai-meter.ts';
import { AI_STEP_RETENTION_DAYS, pruneAiSteps } from '../src/worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// A reader the table has none of (the ledger is written only): a tenant-context read of the org's own steps, to show that row level security keeps another org's out.
const stepCount = defineQuery({
  name: 'test.ai_step.count',
  input: z.strictObject({}),
  access: MEMBER_ROLES,
  handler: async (ctx): Promise<{ n: number }> => {
    const rows = await ctx.trx.selectFrom('ludy_kernel.ai_step').select('id').execute();
    return { n: rows.length };
  },
});

const PRICE = { inputPerMTok: '3', outputPerMTok: '15' };
const usage = { inputTokens: 1000, outputTokens: 100 };
const NO_PROJECTION = { inputTokens: 0, outputTokens: 0 };

suite('per-call AI ledger (#7279)', () => {
  const dbName = `ludy_test_ai_step_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const system = { type: 'system' as const, component: 'test' };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function org(): Promise<{ orgId: string; owner: string }> {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@step.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  }

  const steps = (orgId: string) =>
    admin(async (c) =>
      (await c.query<{ feature: string; module: string; outcome: string; input_tokens: number; output_tokens: number; cost: string; model_id: string | null; gateway_request_id: string | null; agent_id: string | null; member_run_id: string | null }>(
        'SELECT feature, module, outcome, input_tokens, output_tokens, cost::text, model_id, gateway_request_id, agent_id, member_run_id FROM ludy_kernel.ai_step WHERE org_id = $1 ORDER BY created_at, id',
        [orgId],
      )).rows,
    );

  const validStep = { feature: 'social.draft', module: 'social', agentId: null, memberRunId: null, outcome: 'succeeded', inputTokens: 1, outputTokens: 1, audioSeconds: null, cost: '0', modelId: null, gatewayRequestId: null };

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
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    db = createDb(pool);
    workerDb = createDb(workerPool);
    const registry = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' }), stepCount] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('writes one succeeded step per call with its tokens, its cost and the safe labels of the answer', async () => {
    const o = await org();
    await withAiScope({ orgId: o.orgId, meter: systemMeter(worker, { price: PRICE }) }, () =>
      metered('social.draft', async () => ({ usage, response: { id: 'req_123-abc', modelId: 'crove-fast' } }), undefined, NO_PROJECTION),
    );
    expect(await steps(o.orgId)).toEqual([
      { feature: 'social.draft', module: 'social', outcome: 'succeeded', input_tokens: 1000, output_tokens: 100, cost: '0.004500', model_id: 'crove-fast', gateway_request_id: 'req_123-abc', agent_id: null, member_run_id: null },
    ]);
  });

  it('writes a failed step at zero for a call that failed, and a refused step at zero for a call the budget refused', async () => {
    const o = await org();
    await expect(
      withAiScope({ orgId: o.orgId, meter: systemMeter(worker, { price: PRICE }) }, () =>
        metered('social.draft', async () => { throw new Error('endpoint down'); }, undefined, NO_PROJECTION),
      ),
    ).rejects.toThrow('endpoint down');
    await rt.execute('kernel.agent.budget.set', { scope: 'org', target: '*', monthlyLimit: '0.0045' }, { actor: asMfa(o.owner), orgId: o.orgId });
    const asMember = () => withAiScope({ orgId: o.orgId, meter: memberMeter(rt, asUser(o.owner), { price: PRICE }) }, () => metered('social.rewrite', async () => ({ usage }), undefined, NO_PROJECTION));
    await asMember();
    await expect(asMember()).rejects.toMatchObject({ name: 'AiBudgetExhaustedError' });
    expect((await steps(o.orgId)).map((s) => [s.feature, s.outcome, s.input_tokens, s.cost])).toEqual([
      ['social.draft', 'failed', 0, '0.000000'],
      ['social.rewrite', 'succeeded', 1000, '0.004500'],
      ['social.rewrite', 'refused', 0, '0.000000'],
    ]);
  });

  it('is written only by the system or by a member, and refuses a value that could hold text', async () => {
    const o = await org();
    const other = await org();
    await expect(rt.execute('kernel.ai.step.record', validStep, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('kernel.ai.step.record_member', validStep, { actor: system, orgId: o.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(rt.execute('kernel.ai.step.record', validStep, { actor: asUser(other.owner), orgId: o.orgId })).rejects.toBeTruthy();
    for (const bad of [{ modelId: 'two words' }, { modelId: 'x'.repeat(81) }, { gatewayRequestId: 'line\nbreak' }, { outcome: 'ok' }, { cost: '-1' }, { inputTokens: -1 }, { prompt: 'secret text' }]) {
      await expect(worker.execute('kernel.ai.step.record', { ...validStep, ...bad }, { actor: system, orgId: o.orgId })).rejects.toBeTruthy();
    }
    // The column is numeric(12, 3): the contract stops at its largest value, so an audio length past it is refused instead of overflowing the insert.
    const tooLong = await worker.execute('kernel.ai.step.record', { ...validStep, audioSeconds: 1_000_000 }, { actor: system, orgId: o.orgId }).then(() => null, (error: unknown) => error as { code?: string; status?: number });
    expect(tooLong, 'refused').not.toBeNull();
    expect(tooLong?.code, 'refused by the contract, not by the column overflowing (22003)').not.toBe('22003');
    expect(tooLong?.status, 'a refusal, not a 500').not.toBe(500);
    expect(await steps(o.orgId)).toEqual([]);
    await worker.execute('kernel.ai.step.record', { ...validStep, audioSeconds: 999_999.999 }, { actor: system, orgId: o.orgId });
    expect((await steps(o.orgId)).length).toBe(1);
    await admin((c) => c.query('DELETE FROM ludy_kernel.ai_step WHERE org_id = $1', [o.orgId]));
    await worker.execute('kernel.ai.step.record', validStep, { actor: system, orgId: o.orgId });
    expect(await steps(o.orgId)).toHaveLength(1);
    // The table's own checks hold even for a writer that skips the command.
    await expect(admin((c) => c.query(`INSERT INTO ludy_kernel.ai_step (org_id, feature, module, outcome, input_tokens, output_tokens, cost, model_id) VALUES ($1, 'social.draft', 'social', 'succeeded', 1, 1, 0, 'free text with spaces')`, [o.orgId]))).rejects.toMatchObject({ code: '23514' });
  });

  it('lets a member write a step only for their own Vy run (the agent is the run\'s, read by the database), and refuses another member\'s run, an unknown run or a named agent', async () => {
    const o = await org();
    const identity = (n: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${n}-${randomUUID().slice(0, 8)}@step.test`, name: null });
    const alice = await identity('alice');
    const bob = await identity('bob');
    const viewer = await identity('viewer');
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`, [o.orgId, alice, bob, viewer]));
    const start = (who: string) => rt.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'notes.todo_plan', subjectType: 'member', subjectId: randomUUID() }, { actor: asUser(who), orgId: o.orgId });
    const aliceRun = (await start(alice)).runId;
    const bobRun = (await start(bob)).runId;
    const agentOf = async (runId: string) => (await admin((c) => c.query<{ agent_id: string }>('SELECT agent_id FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2', [o.orgId, runId]))).rows[0]?.agent_id;
    const aliceAgent = await agentOf(aliceRun);
    const bobAgent = await agentOf(bobRun);
    const record = (who: string, input: Record<string, unknown>) => rt.execute('kernel.ai.step.record_member', { ...validStep, ...input }, { actor: asUser(who), orgId: o.orgId });
    // Their own run: written, and the agent is the run's whether the input left it out or named it.
    await record(alice, { memberRunId: aliceRun });
    await record(alice, { memberRunId: aliceRun, agentId: aliceAgent });
    // Another member's run, with or without its agent, a viewer's call on it, a run that does not exist, an agent with no run: all refused.
    await expect(record(alice, { memberRunId: bobRun })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(record(alice, { memberRunId: bobRun, agentId: bobAgent })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(record(viewer, { memberRunId: aliceRun })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(record(alice, { memberRunId: randomUUID() })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(record(alice, { memberRunId: aliceRun, agentId: bobAgent })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(record(alice, { agentId: bobAgent })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A member's call with no run and no agent (a viewer's included) is written as before.
    await record(viewer, {});
    const rows = await steps(o.orgId);
    expect(rows.map((r) => [r.member_run_id, r.agent_id])).toEqual([[aliceRun, aliceAgent], [aliceRun, aliceAgent], [null, null]]);
  });

  it('is a tenant table: row level security is on, a tenant can read and insert but never update or delete, and another org\'s steps are not visible', async () => {
    const rls = await admin((c) =>
      c.query<{ relrowsecurity: boolean }>(`SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'ludy_kernel.ai_step'::regclass`),
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true });
    const grants = await admin((c) =>
      c.query<{ s: boolean; i: boolean; u: boolean; d: boolean }>(
        `SELECT has_table_privilege('ludy_tenant', 'ludy_kernel.ai_step', 'SELECT') AS s, has_table_privilege('ludy_tenant', 'ludy_kernel.ai_step', 'INSERT') AS i,
                has_table_privilege('ludy_tenant', 'ludy_kernel.ai_step', 'UPDATE') AS u, has_table_privilege('ludy_tenant', 'ludy_kernel.ai_step', 'DELETE') AS d`,
      ),
    );
    expect(grants.rows[0]).toEqual({ s: true, i: true, u: false, d: false });
    const a = await org();
    const b = await org();
    await worker.execute('kernel.ai.step.record', validStep, { actor: system, orgId: a.orgId });
    await worker.execute('kernel.ai.step.record', validStep, { actor: system, orgId: a.orgId });
    await worker.execute('kernel.ai.step.record', validStep, { actor: system, orgId: b.orgId });
    expect(await rt.query('test.ai_step.count', {}, { actor: asUser(a.owner), orgId: a.orgId })).toEqual({ n: 2 });
    expect(await rt.query('test.ai_step.count', {}, { actor: asUser(b.owner), orgId: b.orgId })).toEqual({ n: 1 });
  });

  it('prunes only the rows past the retention period, for the worker login role only', async () => {
    const o = await org();
    await worker.execute('kernel.ai.step.record', validStep, { actor: system, orgId: o.orgId });
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.ai_step (org_id, feature, module, outcome, input_tokens, output_tokens, cost, created_at)
         VALUES ($1, 'social.draft', 'social', 'succeeded', 1, 1, 0, now() - make_interval(days => $2)),
                ($1, 'social.draft', 'social', 'failed', 0, 0, 0, now() - make_interval(days => $3))`,
        [o.orgId, AI_STEP_RETENTION_DAYS + 5, AI_STEP_RETENTION_DAYS - 5],
      ),
    );
    expect(await steps(o.orgId)).toHaveLength(3);
    expect(await pruneAiSteps(workerDb)).toBeGreaterThanOrEqual(1);
    expect((await steps(o.orgId)).map((s) => s.outcome).sort()).toEqual(['failed', 'succeeded']);
    await expect(pool.query('SELECT ludy_kernel.ai_step_prune(180, 10)')).rejects.toBeTruthy();
    await expect(workerPool.query('SELECT ludy_kernel.ai_step_prune(7, 10)')).rejects.toMatchObject({ code: '22023' });
  });
});
