// SPDX-License-Identifier: AGPL-3.0-only
// AI budget reservation authorization, cross-tenant isolation, same-org member ownership boundaries, and ID canonicalization
// invariants (#3979, #4858, #4897). Relocated from apps/kernel/test/ai-budget.db.test.ts and
// apps/kernel/test/member-vy-commands.db.test.ts into the invariant suite: CI runs this file from the base branch on
// protected-path PRs (AGENTS.md). Self-contained inside test/invariant/ (imports only packages under test and local
// fixtures). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, lockAiBudgetOrg, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('AI budget reservation authorization and isolation invariants (#4897)', () => {
  const dbName = `ludy_test_ai_budget_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const system = { type: 'system' as const, component: 'test' };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function createTestOrg(): Promise<{ orgId: string; owner: string }> {
    const owner = await upsertIdentity(db, {
      issuer: 'ai-budget-inv',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@budget-inv.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  }

  const setBudget = (o: { orgId: string; owner: string }, monthlyLimit: string, scope = 'org', target = '*') =>
    rt.execute('kernel.agent.budget.set', { scope, target, monthlyLimit }, { actor: asMfa(o.owner), orgId: o.orgId });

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

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };

    const appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds, { canonicalizeCatalog: false });
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds, { canonicalizeCatalog: false });
    pools.push(appPool, workerPool);

    db = createDb(appPool);
    const registry = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...financeQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  }, 120_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses system-only reservation commands for user actors, enforces strict member reserve schema, and rejects non-finite amounts', async () => {
    const o = await createTestOrg();
    await setBudget(o, '5');

    // System reservation commands refuse user actors.
    await expect(
      rt.execute(
        'kernel.ai.budget.reserve',
        { feature: 'social.draft', module: 'social', agentId: null, projectedCost: '0' },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute('kernel.ai.budget.release', { reservationId: randomUUID() }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Viewer role is outside AI_MEMBER_ROLES for reserve_member.
    const viewerEmail = `viewer-${randomUUID().slice(0, 8)}@budget-inv.test`;
    const viewer = await upsertIdentity(db, {
      issuer: 'ai-budget-inv',
      subject: randomUUID(),
      email: viewerEmail,
      name: 'Budget Viewer',
    });
    const invite = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: viewerEmail, role: 'viewer' },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: invite.acceptPath.split('#')[1] ?? '' },
      { actor: asUser(viewer) },
    );
    await expect(
      rt.execute(
        'kernel.ai.budget.reserve_member',
        { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '0' },
        { actor: asUser(viewer), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // reserve_member refuses defaultMonthlyBudget and refuses non-null agentId via strict input schema.
    await expect(
      rt.execute(
        'kernel.ai.budget.reserve_member',
        { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '0', defaultMonthlyBudget: '99' },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      rt.execute(
        'kernel.ai.budget.reserve_member',
        { module: 'social', agentId: randomUUID(), feature: 'social.draft', projectedCost: '0' },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // PostgreSQL CHECK rejects NaN and Infinity numeric reservation amounts.
    for (const badAmount of ['NaN', 'Infinity']) {
      await expect(
        admin((c) =>
          c.query(
            `INSERT INTO ludy_kernel.ai_budget_reservation (org_id, id, module, agent_id, feature, amount, expires_at)
             VALUES ($1, $2, 'social', NULL, 'social.draft', $3::numeric, pg_catalog.now() + pg_catalog.make_interval(mins => 1))`,
            [o.orgId, randomUUID(), badAmount],
          ),
        ),
      ).rejects.toThrow(/check constraint|ai_budget_reservation_amount_check|numeric field overflow/);
    }
  });

  it('enforces cross-org and cross-authority isolation on ai.budget reservations', async () => {
    const openOrg = await createTestOrg();
    const otherOrg = await createTestOrg();
    await setBudget(openOrg, '5');
    await setBudget(otherOrg, '5');

    // Cross-org isolation: one org cannot release another org's active system reservation.
    const held = await worker.execute<{ allowed: true; reservationId: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '0.001000' },
      { actor: system, orgId: openOrg.orgId },
    );
    expect(held.allowed).toBe(true);
    expect(
      await worker.execute('kernel.ai.budget.release', { reservationId: held.reservationId }, { actor: system, orgId: otherOrg.orgId }),
    ).toEqual({ released: false });

    // Same-org user cannot release or settle a system hold via release_member / record_member.
    expect(
      await rt.execute('kernel.ai.budget.release_member', { reservationId: held.reservationId }, { actor: asUser(openOrg.owner), orgId: openOrg.orgId }),
    ).toEqual({ released: false });
    await rt.execute(
      'kernel.ai.usage.record_member',
      { feature: 'social.draft', module: 'social', agentId: null, inputTokens: 1, outputTokens: 1, cost: '0', reservationId: held.reservationId },
      { actor: asUser(openOrg.owner), orgId: openOrg.orgId },
    );
    expect(
      await admin((c) =>
        c
          .query('SELECT 1 FROM ludy_kernel.ai_budget_reservation WHERE org_id = $1 AND id = $2', [openOrg.orgId, held.reservationId])
          .then((r) => r.rowCount),
      ),
    ).toBe(1);
    expect(
      await worker.execute('kernel.ai.budget.release', { reservationId: held.reservationId }, { actor: system, orgId: openOrg.orgId }),
    ).toEqual({ released: true });

    // Cross-org isolation for member holds via release_member, with same-org owner positive control.
    const memberHeld = await rt.execute<{ allowed: true; reservationId: string }>(
      'kernel.ai.budget.reserve_member',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '0.001000' },
      { actor: asUser(openOrg.owner), orgId: openOrg.orgId },
    );
    expect(memberHeld.allowed).toBe(true);
    expect(
      await rt.execute('kernel.ai.budget.release_member', { reservationId: memberHeld.reservationId }, { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId }),
    ).toEqual({ released: false });
    expect(
      await rt.execute('kernel.ai.budget.release_member', { reservationId: memberHeld.reservationId }, { actor: asUser(openOrg.owner), orgId: openOrg.orgId }),
    ).toEqual({ released: true });
  });

  it('canonicalizes orgId and agentId case across advisory locks, reserve, release, and check', async () => {
    const o = await createTestOrg();
    await setBudget(o, '5');

    const lockIdsFor = (candidateOrgId: string) =>
      db.transaction().execute(async (trx) => {
        const canonical = await lockAiBudgetOrg(trx, candidateOrgId);
        const locks = await sql<{ classid: number; objid: number }>`
          SELECT classid, objid FROM pg_catalog.pg_locks
          WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid()`.execute(trx);
        return { canonical, locks: locks.rows };
      });
    const upperLock = await lockIdsFor(o.orgId.toUpperCase());
    const lowerLock = await lockIdsFor(o.orgId.toLowerCase());
    expect(upperLock.canonical).toBe(o.orgId.toLowerCase());
    expect(upperLock.locks).toHaveLength(1);
    expect(upperLock.locks).toEqual(lowerLock.locks);

    const { agentId } = await rt.execute<{ agentId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant' },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    await setBudget(o, '0.005000', 'agent', agentId);
    const upperAgentBlocked = await worker.execute<{ allowed: boolean; scope?: string }>(
      'kernel.ai.budget.reserve',
      { module: 'finance', agentId: agentId.toUpperCase(), feature: 'finance.invoice_extract', projectedCost: '0.005000' },
      { actor: system, orgId: o.orgId.toUpperCase() },
    );
    expect(upperAgentBlocked).toMatchObject({ allowed: false, scope: 'agent' });

    const upperAgentHold = await worker.execute<{ allowed: true; reservationId: string }>(
      'kernel.ai.budget.reserve',
      { module: 'finance', agentId: agentId.toUpperCase(), feature: 'finance.invoice_extract', projectedCost: '0.004500' },
      { actor: system, orgId: o.orgId.toUpperCase() },
    );
    expect(upperAgentHold).toMatchObject({ allowed: true, reservationId: expect.any(String) });
    expect(
      await worker.execute(
        'kernel.ai.budget.release',
        { reservationId: upperAgentHold.reservationId.toUpperCase() },
        { actor: system, orgId: o.orgId.toUpperCase() },
      ),
    ).toEqual({ released: true });

    await worker.execute(
      'kernel.ai.usage.record',
      { feature: 'finance.invoice_extract', module: 'finance', agentId, inputTokens: 1000, outputTokens: 100, cost: '0.005000' },
      { actor: system, orgId: o.orgId },
    );
    expect(
      await worker.query('kernel.ai.budget.check', { module: 'finance', agentId: agentId.toUpperCase() }, { actor: system, orgId: o.orgId.toUpperCase() }),
    ).toMatchObject({ allowed: false, scope: 'agent' });
  });

  it('enforces same-org member reservation ownership boundaries, positive controls, active member_vy agent, and mid-flight vy.use revocation', async () => {
    const owner = await upsertIdentity(db, { issuer: 'member-vy-inv', subject: 'owner', email: 'owner@member-vy-inv.test', name: null });
    const alice = await upsertIdentity(db, { issuer: 'member-vy-inv', subject: 'alice', email: 'alice@member-vy-inv.test', name: null });
    const bob = await upsertIdentity(db, { issuer: 'member-vy-inv', subject: 'bob', email: 'bob@member-vy-inv.test', name: null });
    const orgId = (await createOrg(rt, asUser(owner), 'Vy isolation')).orgId;

    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [orgId, alice, bob]),
    );

    const exec = <T>(who: string, name: string, input: unknown) => rt.execute<T>(name, input, { actor: asUser(who), orgId });

    // Ensure Alice has an active member_vy agent, while owner has no member_vy agent row.
    await exec(alice, 'kernel.member_vy.run.start', { feature: 'notes.todo_plan', subjectType: 'member', subjectId: randomUUID() });
    const aliceAgent = await admin((c) =>
      c
        .query<{ id: string }>(`SELECT id FROM ludy_kernel.agent WHERE org_id = $1 AND kind = 'member_vy' AND member_user_id = $2`, [orgId, alice])
        .then((r) => r.rows[0]?.id),
    );
    expect(aliceAgent).toBeTruthy();

    // Same-org member reservation ownership boundary and positive control.
    const ownedHold = await exec<{ allowed: true; reservationId: string }>(alice, 'kernel.member_vy.meter.reserve', {
      feature: 'notes.summary',
      projectedCost: '0.004500',
    });
    expect(ownedHold.allowed).toBe(true);
    expect(await exec(owner, 'kernel.member_vy.meter.release', { reservationId: ownedHold.reservationId })).toEqual({ released: false });
    expect(await exec(bob, 'kernel.member_vy.meter.release', { reservationId: ownedHold.reservationId })).toEqual({ released: false });
    expect(await exec(alice, 'kernel.member_vy.meter.release', { reservationId: ownedHold.reservationId })).toEqual({ released: true });

    // Users without a member_vy agent cannot reserve via member_vy.meter.reserve.
    await expect(exec(owner, 'kernel.member_vy.meter.reserve', { feature: 'notes.summary', projectedCost: '0.001000' })).rejects.toMatchObject({
      code: 'VY_NOT_ALLOWED',
    });

    // Create three distinct holds: Alice's member_vy hold, Alice's non-Vy member hold (agent_id NULL), and a system hold (actor_user_id NULL).
    const aliceVyHold = await exec<{ allowed: true; reservationId: string }>(alice, 'kernel.member_vy.meter.reserve', {
      feature: 'notes.summary',
      projectedCost: '0.001000',
    });
    const aliceMemberHold = await exec<{ allowed: true; reservationId: string }>(alice, 'kernel.ai.budget.reserve_member', {
      module: 'social',
      agentId: null,
      feature: 'social.draft',
      projectedCost: '0.001000',
    });
    const viewerEmail = `viewer-no-agent-${randomUUID().slice(0, 8)}@vy-inv.test`;
    const viewerNoAgent = await upsertIdentity(db, {
      issuer: 'member-vy-inv',
      subject: randomUUID(),
      email: viewerEmail,
      name: 'Viewer Without Vy',
    });
    const viewerInvite = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: viewerEmail, role: 'viewer' },
      { actor: asMfa(owner), orgId },
    );
    await rt.executeOrgless('kernel.member.invite.accept', { token: viewerInvite.acceptPath.split('#')[1] ?? '' }, { actor: asUser(viewerNoAgent) });

    const systemHold = await worker.execute<{ allowed: true; reservationId: string }>(
      'kernel.ai.budget.reserve',
      { module: 'social', agentId: null, feature: 'social.draft', projectedCost: '0.001000' },
      { actor: system, orgId },
    );
    expect(aliceVyHold.allowed && aliceMemberHold.allowed && systemHold.allowed).toBe(true);

    // 1) A viewer (no vy.use, no member_vy agent) cannot reserve via member_vy.meter.reserve and cannot release any foreign/agent_id-IS-NULL hold via member_vy.meter.release.
    await expect(exec(viewerNoAgent, 'kernel.member_vy.meter.reserve', { feature: 'notes.summary', projectedCost: '0.001000' })).rejects.toMatchObject({
      code: 'VY_NOT_ALLOWED',
    });
    expect(await exec(viewerNoAgent, 'kernel.member_vy.meter.release', { reservationId: aliceMemberHold.reservationId })).toEqual({ released: false });
    expect(await exec(viewerNoAgent, 'kernel.member_vy.meter.release', { reservationId: systemHold.reservationId })).toEqual({ released: false });
    expect(await exec(viewerNoAgent, 'kernel.member_vy.meter.release', { reservationId: aliceVyHold.reservationId })).toEqual({ released: false });

    // 2) An owner with vy.use but no member_vy agent returns { released: false } without touching agent_id IS NULL holds.
    expect(await exec(owner, 'kernel.member_vy.meter.release', { reservationId: aliceMemberHold.reservationId })).toEqual({ released: false });
    expect(await exec(owner, 'kernel.member_vy.meter.release', { reservationId: systemHold.reservationId })).toEqual({ released: false });
    expect(await exec(owner, 'kernel.member_vy.meter.release', { reservationId: aliceVyHold.reservationId })).toEqual({ released: false });

    // 3) Another member cannot release or settle Alice's member_vy hold, Alice's non-Vy hold, or a system hold via *_member.
    for (const id of [aliceVyHold.reservationId, aliceMemberHold.reservationId, systemHold.reservationId]) {
      expect(await exec(owner, 'kernel.ai.budget.release_member', { reservationId: id })).toEqual({ released: false });
      await exec(owner, 'kernel.ai.usage.record_member', {
        feature: 'social.draft',
        module: 'social',
        agentId: null,
        inputTokens: 1,
        outputTokens: 1,
        cost: '0',
        reservationId: id,
      });
    }

    // 4) Even Alice herself cannot cross-release her member_vy hold via release_member (requires agent_id IS NULL) or vice versa.
    expect(await exec(alice, 'kernel.ai.budget.release_member', { reservationId: aliceVyHold.reservationId })).toEqual({ released: false });
    expect(await exec(alice, 'kernel.member_vy.meter.release', { reservationId: aliceMemberHold.reservationId })).toEqual({ released: false });

    // All three holds are still intact.
    const intact = await admin((c) =>
      c.query<{ id: string }>(`SELECT id FROM ludy_kernel.ai_budget_reservation WHERE org_id = $1 AND id = ANY($2::uuid[])`, [
        orgId,
        [aliceVyHold.reservationId, aliceMemberHold.reservationId, systemHold.reservationId],
      ]),
    );
    expect(intact.rows).toHaveLength(3);

    // 5) Paused member_vy agent cannot reserve via member_vy.meter.reserve.
    await admin((c) => c.query(`UPDATE ludy_kernel.agent SET status = 'paused' WHERE org_id = $1 AND id = $2`, [orgId, aliceAgent]));
    await expect(exec(alice, 'kernel.member_vy.meter.reserve', { feature: 'notes.summary', projectedCost: '0.001000' })).rejects.toMatchObject({
      code: 'VY_NOT_ALLOWED',
    });
    await admin((c) => c.query(`UPDATE ludy_kernel.agent SET status = 'active' WHERE org_id = $1 AND id = $2`, [orgId, aliceAgent]));

    // Clean up each hold exclusively through its matching authority (positive controls).
    expect(await exec(alice, 'kernel.member_vy.meter.release', { reservationId: aliceVyHold.reservationId })).toEqual({ released: true });
    expect(await exec(alice, 'kernel.ai.budget.release_member', { reservationId: aliceMemberHold.reservationId })).toEqual({ released: true });
    expect(await worker.execute('kernel.ai.budget.release', { reservationId: systemHold.reservationId }, { actor: system, orgId })).toEqual({
      released: true,
    });

    // 6) Mid-flight vy.use revocation blocks new reserves but still lets the owning member release their own in-flight hold (while others still cannot).
    const revokedHold = await exec<{ allowed: true; reservationId: string }>(alice, 'kernel.member_vy.meter.reserve', {
      feature: 'notes.summary',
      projectedCost: '0.001000',
    });
    await exec(owner, 'kernel.member.permission.set', { userId: alice, permission: 'vy.use', allowed: false });
    try {
      await expect(exec(alice, 'kernel.member_vy.meter.reserve', { feature: 'notes.summary', projectedCost: '0.001000' })).rejects.toMatchObject({
        code: 'VY_NOT_ALLOWED',
      });
      expect(await exec(owner, 'kernel.member_vy.meter.release', { reservationId: revokedHold.reservationId })).toEqual({ released: false });
      expect(await exec(alice, 'kernel.member_vy.meter.release', { reservationId: revokedHold.reservationId })).toEqual({ released: true });
    } finally {
      await exec(owner, 'kernel.member.permission.set', { userId: alice, permission: 'vy.use', allowed: null });
    }
  });
});
