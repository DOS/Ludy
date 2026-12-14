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
import { EMPTY_TOOLSET_HASH, hashPrompt, hashToolset, metered, withAiScope } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { MEMBER_ROLES } from '@ludy/db';
import { Runtime, defineQuery } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { z } from 'zod';
import { DEFAULT_REFUSED_STEP_PER_MINUTE, memberMeter, systemMeter } from '../src/ai-meter.ts';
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
      (await c.query<{ feature: string; module: string; outcome: string; input_tokens: number; output_tokens: number; cost: string; model_id: string | null; gateway_request_id: string | null; agent_id: string | null; member_run_id: string | null; prompt_hash: string | null; toolset_hash: string | null }>(
        'SELECT feature, module, outcome, input_tokens, output_tokens, cost::text, model_id, gateway_request_id, agent_id, member_run_id, prompt_hash, toolset_hash FROM ludy_kernel.ai_step WHERE org_id = $1 ORDER BY created_at, id',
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
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...meetingsQueries, stepCount] };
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
      { feature: 'social.draft', module: 'social', outcome: 'succeeded', input_tokens: 1000, output_tokens: 100, cost: '0.004500', model_id: 'crove-fast', gateway_request_id: 'req_123-abc', agent_id: null, member_run_id: null, prompt_hash: null, toolset_hash: null },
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

  it('pseudonymises ai_step, ai_run and the member_vy agent together on member erasure while leaving other members untouched (#7317)', async () => {
    const o = await org();
    const identity = (n: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${n}-${randomUUID().slice(0, 8)}@step.test`, name: null });
    const alice = await identity('alice-erase');
    const bob = await identity('bob-stay');
    const noAi = await identity('no-ai');
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [o.orgId, alice, bob, noAi]),
    );
    const start = (who: string) =>
      rt.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'notes.todo_plan', subjectType: 'member', subjectId: randomUUID() }, { actor: asUser(who), orgId: o.orgId });
    const aliceRun = (await start(alice)).runId;
    const bobRun = (await start(bob)).runId;
    const agentOf = async (runId: string) =>
      (await admin((c) => c.query<{ agent_id: string }>('SELECT agent_id FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2', [o.orgId, runId]))).rows[0]?.agent_id;
    const aliceAgent = await agentOf(aliceRun);
    const bobAgent = await agentOf(bobRun);
    expect(aliceAgent).toBeTruthy();
    expect(bobAgent).toBeTruthy();

    await rt.execute('kernel.ai.step.record_member', { ...validStep, memberRunId: aliceRun, agentId: aliceAgent }, { actor: asUser(alice), orgId: o.orgId });
    await worker.execute('kernel.ai.step.record', { ...validStep, memberRunId: null, agentId: aliceAgent }, { actor: system, orgId: o.orgId });
    await rt.execute('kernel.ai.step.record_member', { ...validStep, memberRunId: bobRun, agentId: bobAgent }, { actor: asUser(bob), orgId: o.orgId });

    // Remove Alice and a member with zero AI data (AI-off path), then backdate the removals by 31 days and Alice's Vy rows by 40 days.
    await rt.execute('kernel.member.remove', { userId: alice }, { actor: asMfa(o.owner), orgId: o.orgId });
    await rt.execute('kernel.member.remove', { userId: noAi }, { actor: asMfa(o.owner), orgId: o.orgId });
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_kernel.audit_event SET occurred_at = occurred_at - interval '31 days' WHERE org_id = $1 AND command = 'kernel.member.remove' AND target_id = ANY ($2::uuid[])`,
        [o.orgId, [alice, noAi]],
      );
      await c.query(`UPDATE ludy_kernel.agent SET created_at = now() - interval '40 days' WHERE org_id = $1 AND id = $2`, [o.orgId, aliceAgent]);
      await c.query(
        `UPDATE ludy_kernel.ai_run SET started_at = now() - interval '40 days', expires_at = now() - interval '40 days' + interval '1 hour', finished_at = now() - interval '40 days' + interval '30 minutes' WHERE org_id = $1 AND id = $2`,
        [o.orgId, aliceRun],
      );
      // Delete Alice's member_vy_result first to verify member_vy_former_members_due still finds her via her member_vy agent row.
      await c.query(`DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND member_user_id = $2`, [o.orgId, alice]);
      await c.query('COMMIT');
    });

    const dueBefore = (await workerPool.query<{ org_id: string; user_id: string; recorded: boolean }>('SELECT * FROM ludy_kernel.member_vy_former_members_due(100)')).rows;
    expect(dueBefore.some((r) => r.org_id === o.orgId && r.user_id === alice && r.recorded === true)).toBe(true);

    // Core works with AI off: purging a former member with no Vy rows succeeds with removed = 0.
    const noAiPurge = await worker.execute<{ removed: number }>('kernel.vy_data.member_data.purge', { userId: noAi }, { actor: { type: 'system', component: 'kernel.member_vy' }, orgId: o.orgId });
    expect(noAiPurge.removed).toBe(0);

    // Direct writes outside member_vy_member_data_purge cannot clear agent.member_user_id, agent.created_by, or ai_run.agent_id, nor insert null agent_id / created_by.
    await expect(admin((c) => c.query(`UPDATE ludy_kernel.agent SET member_user_id = NULL, created_by = NULL, status = 'retired' WHERE org_id = $1 AND id = $2`, [o.orgId, aliceAgent]))).rejects.toMatchObject({ code: '42501' });
    await expect(admin((c) => c.query(`UPDATE ludy_kernel.ai_run SET agent_id = NULL WHERE org_id = $1 AND id = $2`, [o.orgId, aliceRun]))).rejects.toMatchObject({ code: '42501' });
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, agent_id, module, status, started_at, expires_at, finished_at) VALUES ($1, NULL, 'notes', 'succeeded', now() - interval '2 hours', now() - interval '1 hour', now() - interval '90 minutes')`,
          [o.orgId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Run member erasure through the existing member data purge command: 2 ai_step + 1 ai_run + 1 agent = 4 rows pseudonymised.
    const purged = await worker.execute<{ removed: number }>('kernel.vy_data.member_data.purge', { userId: alice }, { actor: { type: 'system', component: 'kernel.member_vy' }, orgId: o.orgId });
    expect(purged.removed).toBe(4);

    // No row in agent, ai_run, or ai_step points to Alice, Alice's agent, or Alice's run.
    const aliceAgentRow = (
      await admin((c) =>
        c.query<{ kind: string; status: string; member_user_id: string | null; created_by: string | null }>('SELECT kind, status, member_user_id, created_by FROM ludy_kernel.agent WHERE org_id = $1 AND id = $2', [o.orgId, aliceAgent]),
      )
    ).rows[0];
    expect(aliceAgentRow).toEqual({ kind: 'member_vy', status: 'retired', member_user_id: null, created_by: null });

    const aliceRunRow = (
      await admin((c) => c.query<{ agent_id: string | null; status: string }>('SELECT agent_id, status FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2', [o.orgId, aliceRun]))
    ).rows[0];
    expect(aliceRunRow?.agent_id).toBeNull();
    expect(aliceRunRow?.status).not.toBe('running');

    const stepRows = await steps(o.orgId);
    expect(stepRows).toHaveLength(3);
    expect(stepRows.filter((s) => s.agent_id === aliceAgent || s.member_run_id === aliceRun)).toEqual([]);
    expect(stepRows.filter((s) => s.agent_id === null && s.member_run_id === null)).toHaveLength(2);

    // Bob's rows across all three tables are untouched.
    const bobAgentRow = (
      await admin((c) =>
        c.query<{ status: string; member_user_id: string | null; created_by: string | null }>('SELECT status, member_user_id, created_by FROM ludy_kernel.agent WHERE org_id = $1 AND id = $2', [o.orgId, bobAgent]),
      )
    ).rows[0];
    expect(bobAgentRow).toEqual({ status: 'active', member_user_id: bob, created_by: bob });
    const bobRunRow = (
      await admin((c) => c.query<{ agent_id: string | null }>('SELECT agent_id FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2', [o.orgId, bobRun]))
    ).rows[0];
    expect(bobRunRow?.agent_id).toBe(bobAgent);
    expect(stepRows.filter((s) => s.agent_id === bobAgent && s.member_run_id === bobRun)).toHaveLength(1);

    // A retired, pseudonymised member_vy agent can never accept new ai_run rows (even with feature = NULL).
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, agent_id, module, status, started_at, expires_at, finished_at) VALUES ($1, $2, 'notes', 'succeeded', now() - interval '2 hours', now() - interval '1 hour', now() - interval '90 minutes')`,
          [o.orgId, aliceAgent],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Idempotent: Alice is no longer due and a second purge touches 0 rows.
    const dueAfter = (await workerPool.query<{ org_id: string; user_id: string }>('SELECT org_id, user_id FROM ludy_kernel.member_vy_former_members_due(100)')).rows;
    expect(dueAfter.some((r) => r.org_id === o.orgId && r.user_id === alice)).toBe(false);
    const secondPurge = await worker.execute<{ removed: number }>('kernel.vy_data.member_data.purge', { userId: alice }, { actor: { type: 'system', component: 'kernel.member_vy' }, orgId: o.orgId });
    expect(secondPurge.removed).toBe(0);
  });

  it('does not let a pre-removal member_vy run started while removal waits on the chart lock block erasure (#8686)', async () => {
    const o = await org();
    const identity = (n: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${n}-${randomUUID().slice(0, 8)}@step.test`, name: null });
    const alice = await identity('alice-race');
    const unrecorded = await identity('unrecorded-exit');
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [o.orgId, alice, unrecorded]),
    );

    // Hold the org chart advisory lock so kernel.member.remove opens its transaction (fixing its now()) and waits before locking tenant_member.
    const chartHolder = new pg.Client({ connectionString: adminUrl });
    await chartHolder.connect();
    let removal: Promise<unknown> | null = null;
    let briefRun: { agentId: string; runId: string; resultId: string } | null = null;
    try {
      await chartHolder.query('BEGIN');
      const holderPid = (await chartHolder.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
      expect(holderPid).toBeTruthy();
      await chartHolder.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))`, [`ludy_kernel.chart:${o.orgId}`]);

      removal = rt.execute('kernel.member.remove', { userId: alice }, { actor: asMfa(o.owner), orgId: o.orgId });

      // Wait until the removal transaction is visibly blocked on chartHolder's exact advisory lock.
      let waiting = false;
      for (let i = 0; i < 300; i++) {
        const res = await admin((c) =>
          c.query<{ n: string }>(
            `SELECT count(*)::text AS n
               FROM pg_catalog.pg_locks l
               JOIN pg_catalog.pg_locks h
                 ON h.locktype = 'advisory'
                AND h.classid = l.classid
                AND h.objid = l.objid
                AND h.objsubid = l.objsubid
              WHERE h.pid = $1 AND h.granted AND l.locktype = 'advisory' AND NOT l.granted`,
            [holderPid],
          ),
        );
        if (Number(res.rows[0]?.n ?? 0) > 0) {
          waiting = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(waiting).toBe(true);

      // Advance wall clock past the removal transaction's start time before starting the scheduled brief.
      await new Promise((r) => setTimeout(r, 25));

      // While removal is waiting on the chart lock, a scheduled brief takes tenant_member FOR SHARE and starts a member_vy run.
      briefRun = await worker.execute<{ agentId: string; runId: string; resultId: string }>(
        'kernel.member_vy.run.start_daily',
        { userId: alice, feature: 'meetings.brief_daily' },
        { actor: system, orgId: o.orgId },
      );
      await chartHolder.query('ROLLBACK');
    } finally {
      await chartHolder.query('ROLLBACK').catch(() => {});
      await chartHolder.end();
    }
    await removal;
    expect(briefRun).toBeTruthy();

    // The removal audit row must be stamped at or after the pre-removal run and agent timestamps.
    const stamps = (
      await admin((c) =>
        c.query<{ audit_at: Date; run_at: Date; agent_at: Date; run_status: string }>(
          `SELECT a.occurred_at AS audit_at, r.started_at AS run_at, ag.created_at AS agent_at, r.status AS run_status
             FROM ludy_kernel.audit_event a
             JOIN ludy_kernel.ai_run r ON r.org_id = a.org_id AND r.id = $3
             JOIN ludy_kernel.agent ag ON ag.org_id = a.org_id AND ag.id = $4
            WHERE a.org_id = $1 AND a.command = 'kernel.member.remove' AND a.outcome = 'ok' AND a.target_id = $2
            ORDER BY a.occurred_at DESC LIMIT 1`,
          [o.orgId, alice, briefRun!.runId, briefRun!.agentId],
        ),
      )
    ).rows[0];
    expect(stamps).toBeTruthy();
    expect(stamps!.run_status).toBe('cancelled');
    expect(stamps!.audit_at.getTime()).toBeGreaterThanOrEqual(stamps!.run_at.getTime());
    expect(stamps!.audit_at.getTime()).toBeGreaterThanOrEqual(stamps!.agent_at.getTime());

    // Start a run for a second member whose membership later ends with no kernel.member.remove audit row.
    const unrecordedRun = await worker.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: unrecorded, feature: 'meetings.brief_daily' },
      { actor: system, orgId: o.orgId },
    );

    // Shift Alice's removal and pre-removal run/agent together by 31 days (preserving exact relative order),
    // expire both results, and remove unrecorded directly without a kernel.member.remove audit row.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_kernel.audit_event SET occurred_at = occurred_at - interval '31 days' WHERE org_id = $1 AND command = 'kernel.member.remove' AND target_id = $2`,
        [o.orgId, alice],
      );
      await c.query(`UPDATE ludy_kernel.agent SET created_at = created_at - interval '31 days' WHERE org_id = $1 AND id = ANY ($2::uuid[])`, [o.orgId, [briefRun!.agentId, unrecordedRun.agentId]]);
      await c.query(
        `UPDATE ludy_kernel.ai_run
            SET started_at = started_at - interval '31 days',
                expires_at = expires_at - interval '31 days',
                finished_at = CASE WHEN finished_at IS NOT NULL THEN finished_at - interval '31 days' ELSE NULL END
          WHERE org_id = $1 AND id = ANY ($2::uuid[])`,
        [o.orgId, [briefRun!.runId, unrecordedRun.runId]],
      );
      await c.query(`DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND member_user_id = ANY ($2::uuid[])`, [o.orgId, [alice, unrecorded]]);
      await c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [o.orgId, unrecorded]);
      await c.query('COMMIT');
    });

    const due = (await workerPool.query<{ org_id: string; user_id: string; recorded: boolean }>('SELECT * FROM ludy_kernel.member_vy_former_members_due(1000)')).rows;
    expect(due.some((r) => r.org_id === o.orgId && r.user_id === alice && r.recorded === true)).toBe(true);
    expect(due.some((r) => r.org_id === o.orgId && r.user_id === unrecorded && r.recorded === false)).toBe(true);

    // Alice's pre-removal run and agent are pseudonymised; unrecorded's are refused and kept.
    const purgedAlice = await worker.execute<{ removed: number }>('kernel.vy_data.member_data.purge', { userId: alice }, { actor: { type: 'system', component: 'kernel.member_vy' }, orgId: o.orgId });
    expect(purgedAlice.removed).toBe(2);
    const purgedUnrecorded = await worker.execute<{ removed: number }>('kernel.vy_data.member_data.purge', { userId: unrecorded }, { actor: { type: 'system', component: 'kernel.member_vy' }, orgId: o.orgId });
    expect(purgedUnrecorded.removed).toBe(0);

    const aliceAfter = (
      await admin((c) =>
        c.query<{ agent_member: string | null; agent_status: string; run_agent: string | null }>(
          `SELECT ag.member_user_id AS agent_member, ag.status AS agent_status, r.agent_id AS run_agent
             FROM ludy_kernel.agent ag
             JOIN ludy_kernel.ai_run r ON r.org_id = ag.org_id AND r.id = $3
            WHERE ag.org_id = $1 AND ag.id = $2`,
          [o.orgId, briefRun!.agentId, briefRun!.runId],
        ),
      )
    ).rows[0];
    expect(aliceAfter).toEqual({ agent_member: null, agent_status: 'retired', run_agent: null });

    const unrecordedAfter = (
      await admin((c) =>
        c.query<{ agent_member: string | null; run_agent: string | null }>(
          `SELECT ag.member_user_id AS agent_member, r.agent_id AS run_agent
             FROM ludy_kernel.agent ag
             JOIN ludy_kernel.ai_run r ON r.org_id = ag.org_id AND r.id = $3
            WHERE ag.org_id = $1 AND ag.id = $2`,
          [o.orgId, unrecordedRun.agentId, unrecordedRun.runId],
        ),
      )
    ).rows[0];
    expect(unrecordedAfter).toEqual({ agent_member: unrecorded, run_agent: unrecordedRun.agentId });
  });

  it('stamps member_vy run and result timestamps from the post-lock live clock so a paused transaction cannot trigger early purge (#8725)', async () => {
    const o = await org();
    const bob = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `bob-live-clock-${randomUUID().slice(0, 8)}@step.test`, name: null });
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o.orgId, bob]));

    // Hold FOR UPDATE on bob's tenant_member row so memberVyRunStart opens its transaction (fixing pg_catalog.now() = T0)
    // and pauses right before acquiring tenant_member FOR SHARE.
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    let runPromise: Promise<{ runId: string; resultId: string; expiresAt: string }> | null = null;
    let midClock: Date;
    try {
      await holder.query('BEGIN');
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
      expect(holderPid).toBeTruthy();
      await holder.query(`SELECT 1 FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2 FOR UPDATE`, [o.orgId, bob]);

      runPromise = rt.execute<{ runId: string; resultId: string; expiresAt: string }>(
        'kernel.member_vy.run.start',
        { feature: 'meetings.quote_check', subjectType: 'meeting', subjectId: randomUUID() },
        { actor: asUser(bob), orgId: o.orgId },
      );

      let waiting = false;
      for (let i = 0; i < 300; i += 1) {
        const res = await admin((c) =>
          c.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_catalog.pg_stat_activity WHERE $1 = ANY(pg_catalog.pg_blocking_pids(pid))`,
            [holderPid],
          ),
        );
        if (Number(res.rows[0]?.n ?? 0) > 0) {
          waiting = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(waiting).toBe(true);

      // Advance wall clock past the paused transaction's start time T0, record midClock, then release the lock.
      await new Promise((r) => setTimeout(r, 30));
      midClock = (await admin((c) => c.query<{ ts: Date }>('SELECT pg_catalog.clock_timestamp() AS ts'))).rows[0]!.ts;
      await holder.query('ROLLBACK');
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await holder.end();
    }

    const started = await runPromise!;
    const rows = (
      await admin((c) =>
        c.query<{ run_started_at: Date; result_created_at: Date }>(
          `SELECT r.started_at AS run_started_at, v.created_at AS result_created_at
             FROM ludy_kernel.ai_run r
             JOIN ludy_kernel.member_vy_result v ON v.org_id = r.org_id AND v.id = $3
            WHERE r.org_id = $1 AND r.id = $2`,
          [o.orgId, started.runId, started.resultId],
        ),
      )
    ).rows[0];
    expect(rows).toBeTruthy();
    expect(rows!.run_started_at.getTime()).toBeGreaterThanOrEqual(midClock!.getTime());
    expect(rows!.result_created_at.getTime()).toBeGreaterThanOrEqual(midClock!.getTime());

    // Simulate an earlier audited removal at midClock - 1ms (between T0 and post-lock run_started_at), shifted 31 days
    // back with the run, followed by an unrecorded exit (direct DELETE from tenant_member): the erasure gate must see
    // recorded = false (newest run postdates the earlier removal) and refuse to purge.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, target_type, target_id, outcome, input_sha256, occurred_at)
         VALUES ($1, 'user', $2, 'kernel.member.remove', $3, 'kernel.tenant_member', $4, 'ok', 'deadbeef', $5::timestamptz - interval '31 days' - interval '1 millisecond')`,
        [o.orgId, o.owner, randomUUID(), bob, midClock!],
      );
      await c.query(
        `UPDATE ludy_kernel.ai_run SET started_at = started_at - interval '31 days', expires_at = expires_at - interval '31 days' WHERE org_id = $1 AND id = $2`,
        [o.orgId, started.runId],
      );
      await c.query(`UPDATE ludy_kernel.agent SET created_at = created_at - interval '31 days' WHERE org_id = $1 AND member_user_id = $2`, [o.orgId, bob]);
      await c.query(`DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND member_user_id = $2`, [o.orgId, bob]);
      await c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [o.orgId, bob]);
      await c.query('COMMIT');
    });

    const purged = await worker.execute<{ removed: number }>('kernel.vy_data.member_data.purge', { userId: bob }, { actor: { type: 'system', component: 'kernel.member_vy' }, orgId: o.orgId });
    expect(purged.removed).toBe(0);
  });

  it('caps refused ai_step and audit_event writes per org during a budget-refused loop (#7302)', async () => {
    const o = await org();
    const other = await org();
    await rt.execute('kernel.agent.budget.set', { scope: 'org', target: '*', monthlyLimit: '0' }, { actor: asMfa(o.owner), orgId: o.orgId });
    await rt.execute('kernel.agent.budget.set', { scope: 'org', target: '*', monthlyLimit: '0' }, { actor: asMfa(other.owner), orgId: other.orgId });

    const refusedAttempts = DEFAULT_REFUSED_STEP_PER_MINUTE + 3;
    for (let i = 0; i < refusedAttempts; i++) {
      await expect(
        withAiScope({ orgId: o.orgId, meter: memberMeter(rt, asUser(o.owner), { price: PRICE }) }, () =>
          metered('social.rewrite', async () => ({ usage }), undefined, NO_PROJECTION),
        ),
      ).rejects.toMatchObject({ name: 'AiBudgetExhaustedError' });
    }

    const oSteps = await steps(o.orgId);
    expect(oSteps).toHaveLength(DEFAULT_REFUSED_STEP_PER_MINUTE);
    expect(oSteps.every((s) => s.outcome === 'refused')).toBe(true);

    const stepAudits = await admin(async (c) =>
      (await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.ai.step.record_member'`,
        [o.orgId],
      )).rows[0]?.n,
    );
    expect(stepAudits).toBe(String(DEFAULT_REFUSED_STEP_PER_MINUTE));

    // Another org on the same Runtime still records its own refused step.
    await expect(
      withAiScope({ orgId: other.orgId, meter: memberMeter(rt, asUser(other.owner), { price: PRICE }) }, () =>
        metered('social.rewrite', async () => ({ usage }), undefined, NO_PROJECTION),
      ),
    ).rejects.toMatchObject({ name: 'AiBudgetExhaustedError' });
    expect((await steps(other.orgId)).map((s) => s.outcome)).toEqual(['refused']);
  });

  it('stores optional SHA-256 prompt and toolset hashes when supplied, keeps null for unconverted callers, and rejects non-hash values at command and table level (#7301)', async () => {
    const o = await org();
    const promptHash = hashPrompt({ system: 'sys', prompt: 'hello' });
    const toolsetHash = hashToolset(['tool_b', 'tool_a']);

    await withAiScope({ orgId: o.orgId, meter: systemMeter(worker, { price: PRICE }) }, () =>
      metered('meetings.title', async () => ({ usage }), undefined, NO_PROJECTION, undefined, { promptHash, toolsetHash: EMPTY_TOOLSET_HASH }),
    );
    await withAiScope({ orgId: o.orgId, meter: memberMeter(rt, asUser(o.owner), { price: PRICE }) }, () =>
      metered('social.draft', async () => ({ usage }), undefined, NO_PROJECTION, undefined, { promptHash, toolsetHash }),
    );
    // Unconverted caller omits hashes: both stay null.
    await withAiScope({ orgId: o.orgId, meter: systemMeter(worker, { price: PRICE }) }, () =>
      metered('social.rewrite', async () => ({ usage }), undefined, NO_PROJECTION),
    );

    expect((await steps(o.orgId)).map((s) => [s.feature, s.prompt_hash, s.toolset_hash])).toEqual([
      ['meetings.title', promptHash, EMPTY_TOOLSET_HASH],
      ['social.draft', promptHash, toolsetHash],
      ['social.rewrite', null, null],
    ]);

    // Command contract rejects non-SHA-256 values (free text, uppercase, wrong length).
    for (const bad of [
      { promptHash: 'not a hash' },
      { promptHash: 'A'.repeat(64) },
      { promptHash: 'a'.repeat(63) },
      { toolsetHash: 'secret prompt text' },
      { toolsetHash: '0'.repeat(65) },
    ]) {
      await expect(worker.execute('kernel.ai.step.record', { ...validStep, ...bad }, { actor: system, orgId: o.orgId })).rejects.toBeTruthy();
    }

    // Table CHECK constraints reject non-SHA-256 values even on direct SQL insert.
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.ai_step (org_id, feature, module, outcome, input_tokens, output_tokens, cost, prompt_hash) VALUES ($1, 'social.draft', 'social', 'succeeded', 1, 1, 0, 'raw prompt text')`,
          [o.orgId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.ai_step (org_id, feature, module, outcome, input_tokens, output_tokens, cost, toolset_hash) VALUES ($1, 'social.draft', 'social', 'succeeded', 1, 1, 0, $2)`,
          [o.orgId, 'F'.repeat(64)],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
