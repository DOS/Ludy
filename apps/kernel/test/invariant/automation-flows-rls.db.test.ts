// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for Ludy Flows RLS, legal-entity scope, org_purge, and 90-day run retention (#13408, Refs #13365).
// Self-contained: imports only workspace packages and ./fixtures/** helpers.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows RLS, entity scope, org_purge, and retention invariants (#13408)', () => {
  const dbName = `ludy_test_flows_rls_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let ownerA = '';
  let scopedMemberA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function inUserContext<T>(userId: string, orgId: string, fn: (c: pg.Client) => Promise<T>) {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(userId, orgId),
      ]);
      const value = await fn(c);
      await c.query('ROLLBACK');
      return { ok: true as const, value };
    } catch (error) {
      await c.query('ROLLBACK').catch(() => {});
      const e = error as { code?: string; message: string };
      return { ok: false as const, code: e.code, message: e.message };
    } finally {
      await c.end();
    }
  }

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
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(user) : user;
      url.password = password;
      return url.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');

    const buildRuntime = (url: string) => {
      const pool = createDbPool({ connectionString: url, max: 4 }, dbIds);
      pools.push(pool);
      return new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands],
        queries: [...kernelQueries({ inboundDomain: null })],
      });
    };
    app = buildRuntime(appUrl);
    worker = buildRuntime(workerUrl);

    const db = createDb(pools[0] as pg.Pool);
    const makeUser = (tag: string) =>
      upsertIdentity(db, {
        issuer: 'flows-rls-test',
        subject: randomUUID(),
        email: `${tag}@flows-rls.test`,
        name: tag,
      });

    ownerA = await makeUser('owner-a');
    scopedMemberA = await makeUser('scoped-member-a');
    ownerB = await makeUser('owner-b');

    ({ orgId: orgA } = await createOrg(app, asUser(ownerA), 'Flows RLS Org A'));
    ({ orgId: orgB } = await createOrg(app, asUser(ownerB), 'Flows RLS Org B'));

    await admin(async (c) => {
      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default, created_by)
           VALUES ($1, 'Org A Branch 2', false, $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgA, scopedMemberA],
      );
      // Restrict scopedMemberA strictly to entityA1 so RESTRICTIVE le_scope hides entityA2.
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA, scopedMemberA, entityA1, ownerA],
      );
    });
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces cross-org RLS, RESTRICTIVE le_scope, and non-admin step config redaction', async () => {
    const baseStep = [
      {
        id: 'step_task',
        kind: 'action' as const,
        actionType: 'kernel.flow.create_task' as const,
        config: { title: 'Follow up deal' },
      },
    ];

    const createdOrgWide = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Org A Wide Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: baseStep,
        legalEntityId: null,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const orgWideFlowId = createdOrgWide.id;

    const createdEntity1 = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Org A Entity 1 Flow',
        triggerType: 'event',
        triggerEvent: 'finance.voucher.recorded',
        steps: baseStep,
        legalEntityId: entityA1,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const entity1FlowId = createdEntity1.id;

    const createdEntity2 = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Org A Entity 2 Flow',
        triggerType: 'event',
        triggerEvent: 'finance.voucher.recorded',
        steps: baseStep,
        legalEntityId: entityA2,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const entity2FlowId = createdEntity2.id;

    // Org B cannot list, get, update, or enable any Org A flow.
    const listB = await app.query<FlowView[]>('kernel.flow.list', {}, { orgId: orgB, actor: asUser(ownerB) });
    expect(listB).toHaveLength(0);

    await expect(
      app.query<FlowView>('kernel.flow.get', { flowId: orgWideFlowId }, { orgId: orgB, actor: asUser(ownerB) }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const directReadB = await inUserContext(ownerB, orgB, async (c) => {
      const r = await c.query('SELECT id FROM ludy_kernel.automation_flow WHERE id = $1', [orgWideFlowId]);
      return r.rows.length;
    });
    expect(directReadB).toEqual({ ok: true, value: 0 });

    // Entity-scoped member sees org-wide (NULL) and entityA1 flows via RESTRICTIVE le_scope, NEVER entityA2 flows.
    const directReadScoped = await inUserContext(scopedMemberA, orgA, async (c) => {
      const r = await c.query<{ id: string }>('SELECT id FROM ludy_kernel.automation_flow');
      return r.rows.map((row) => row.id);
    });
    expect(directReadScoped.ok).toBe(true);
    if (directReadScoped.ok) {
      expect(directReadScoped.value).toContain(orgWideFlowId);
      expect(directReadScoped.value).toContain(entity1FlowId);
      expect(directReadScoped.value).not.toContain(entity2FlowId);
    }

    const scopedList = await app.query<FlowView[]>(
      'kernel.flow.list',
      {},
      { orgId: orgA, actor: asUser(scopedMemberA) },
    );
    const scopedIds = scopedList.map((f) => f.id);
    expect(scopedIds).toContain(orgWideFlowId);
    expect(scopedIds).toContain(entity1FlowId);
    expect(scopedIds).not.toContain(entity2FlowId);
    // Non-admin readers receive redacted step config and triggerConfig.
    const scopedOrgWide = scopedList.find((f) => f.id === orgWideFlowId)!;
    expect(scopedOrgWide.steps[0]?.config).toEqual({});

    const ownerView = await app.query<FlowView>(
      'kernel.flow.get',
      { flowId: orgWideFlowId },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(ownerView.steps[0]?.config).toEqual({ title: 'Follow up deal' });

    await expect(
      app.query<FlowView>(
        'kernel.flow.get',
        { flowId: entity2FlowId },
        { orgId: orgA, actor: asUser(scopedMemberA) },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Non-admin member cannot create flows.
    await expect(
      app.execute<FlowView>(
        'kernel.flow.create',
        {
          name: 'Forbidden Member Flow',
          triggerType: 'event',
          triggerEvent: 'finance.voucher.recorded',
          steps: baseStep,
          legalEntityId: entityA1,
        },
        { orgId: orgA, actor: asUser(scopedMemberA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // automation_matching_flows returns ONLY enabled flows for that org and trigger_event (worker-only helper).
    await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: orgWideFlowId },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const wc = createDbClient({ connectionString: workerUrl }, dbIds);
    await wc.connect();
    try {
      const matches = (
        await wc.query<{ flow_id: string }>(
          'SELECT flow_id FROM ludy_kernel.automation_matching_flows($1::uuid, $2::text)',
          [orgA, 'crm.deal.won'],
        )
      ).rows.map((row) => row.flow_id);
      expect(matches).toEqual([orgWideFlowId]);

      const otherOrgMatches = (
        await wc.query<{ flow_id: string }>(
          'SELECT flow_id FROM ludy_kernel.automation_matching_flows($1::uuid, $2::text)',
          [orgB, 'crm.deal.won'],
        )
      ).rows.map((row) => row.flow_id);
      expect(otherOrgMatches).toEqual([]);
    } finally {
      await wc.end();
    }
  });

  it('prunes 90-day terminal runs without hitting proposal_status_guard and supports column-scoped ON DELETE SET NULL (source_flow_id)', async () => {
    const created = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Retention & FK Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 's1',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Retention test' },
          },
        ],
      },
      { orgId: orgB, actor: asUser(ownerB) },
    );
    const flowId = created.id;

    const oldRunId = randomUUID();
    const recentRunId = randomUUID();
    const activeOldRunId = randomUUID();
    const proposalId = randomUUID();

    await admin(async (c) => {
      const oldTs = new Date(Date.now() - 100 * 86_400_000).toISOString();
      const recentTs = new Date(Date.now() - 5 * 86_400_000).toISOString();
      const eventOld = randomUUID();
      const eventRecent = randomUUID();
      const eventActive = randomUUID();

      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
           status, started_at, updated_at, finished_at
         ) VALUES
           ($1, $2, $3, 1, $4, 'crm.deal.won', 'old-1', $4, 0, $5, 'succeeded', $6, $6, $6),
           ($1, $7, $3, 1, $8, 'crm.deal.won', 'recent-1', $8, 0, $5, 'succeeded', $9, $9, $9),
           ($1, $10, $3, 1, $11, 'crm.deal.won', 'active-old', $11, 0, $5, 'running', $6, $6, NULL)`,
        [
          orgB,
          oldRunId,
          flowId,
          eventOld,
          ownerB,
          oldTs,
          recentRunId,
          eventRecent,
          recentTs,
          activeOldRunId,
          eventActive,
        ],
      );

      const stepOldId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_step_run (
           org_id, id, run_id, step_index, step_id, step_kind, action_type,
           risk_tier, execution_mode, status, step_idempotency_key, started_at, finished_at
         ) VALUES ($1, $2, $3, 0, 's1', 'action', 'kernel.flow.create_task', 'R1', 'auto_executed', 'succeeded', $4, $5, $5)`,
        [orgB, stepOldId, oldRunId, `flow:${oldRunId}:step:0`, oldTs],
      );

      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_emitted_event (org_id, event_id, run_id, step_run_id)
         VALUES ($1, $2, $3, $4)`,
        [orgB, randomUUID(), oldRunId, stepOldId],
      );

      // Attach an approved proposal referencing BOTH source_flow_id and source_flow_run_id = oldRunId.
      // Pruning oldRunId must succeed with zero FK / proposal_status_guard error!
      await c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, id, kind, command, title, payload, status, legal_entity_id,
           eligible_approvers, authors, source_flow_id, source_flow_run_id
         ) VALUES (
           $1, $2, 'kernel.conversation_reply', 'kernel.conversation.reply_approved',
           'Flow Retention Proposal', '{}'::jsonb, 'approved', $3,
           ARRAY[$4::uuid], '[{"type":"system","component":"kernel.flows"}]'::jsonb, $5, $6
         )`,
        [orgB, proposalId, entityB1, ownerB, flowId, oldRunId],
      );
    });

    // Run 90-day retention sweep via worker role.
    const workerClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await workerClient.connect();
    let prunedCount = 0;
    try {
      const r = await workerClient.query<{ n: number }>(
        'SELECT ludy_kernel.automation_flow_run_prune(90, 100) AS n',
      );
      prunedCount = Number(r.rows[0]?.n ?? 0);
    } finally {
      await workerClient.end();
    }
    expect(prunedCount).toBe(1);

    await admin(async (c) => {
      const remainingRuns = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.automation_flow_run WHERE org_id = $1', [orgB])
      ).rows.map((r) => r.id);
      expect(remainingRuns).not.toContain(oldRunId);
      expect(remainingRuns).toContain(recentRunId);
      expect(remainingRuns).toContain(activeOldRunId);

      // Proposal remains intact with source_flow_run_id provenance UUID preserved.
      const prop = (
        await c.query<{ source_flow_id: string | null; source_flow_run_id: string | null; org_id: string }>(
          'SELECT source_flow_id, source_flow_run_id, org_id FROM ludy_kernel.proposal WHERE id = $1',
          [proposalId],
        )
      ).rows[0]!;
      expect(prop.source_flow_id).toBe(flowId);
      expect(prop.source_flow_run_id).toBe(oldRunId);

      // Deleting the flow must null ONLY source_flow_id (column-scoped PG 15 ON DELETE SET NULL), keeping org_id intact!
      await c.query('DELETE FROM ludy_kernel.automation_flow WHERE org_id = $1 AND id = $2', [orgB, flowId]);
      const propAfter = (
        await c.query<{ source_flow_id: string | null; org_id: string }>(
          'SELECT source_flow_id, org_id FROM ludy_kernel.proposal WHERE id = $1',
          [proposalId],
        )
      ).rows[0]!;
      expect(propAfter.source_flow_id).toBeNull();
      expect(propAfter.org_id).toBe(orgB);
    });
  });

  it('purges all automation_flow tables cleanly via ludy_kernel.org_purge without disturbing other orgs', async () => {
    const flowId = randomUUID();
    const runId = randomUUID();
    const stepId = randomUUID();
    const emittedId = randomUUID();
    const dayMs = 86_400_000;

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow (
           org_id, id, name, status, trigger_type, trigger_event, steps, max_risk, created_by, updated_by
         ) VALUES (
           $1, $2, 'Purge Target Flow', 'draft', 'event', 'crm.deal.won',
           '[{"id":"s1","kind":"action","actionType":"kernel.flow.create_task","config":{"title":"x"}}]'::jsonb,
           'R1', $3, $3
         )`,
        [orgA, flowId, ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, recursion_depth, acting_user_id, status
         ) VALUES ($1, $2, $3, 1, $4, 'crm.deal.won', 'purge-1', $4, 0, $5, 'succeeded')`,
        [orgA, runId, flowId, randomUUID(), ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_step_run (
           org_id, id, run_id, step_index, step_id, step_kind, action_type,
           risk_tier, execution_mode, status, step_idempotency_key
         ) VALUES ($1, $2, $3, 0, 's1', 'action', 'kernel.flow.create_task', 'R1', 'auto_executed', 'succeeded', $4)`,
        [orgA, stepId, runId, `flow:${runId}:step:0`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_emitted_event (org_id, event_id, run_id, step_run_id)
         VALUES ($1, $2, $3, $4)`,
        [orgA, emittedId, runId, stepId],
      );

      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA,
          new Date(Date.now() - 36 * dayMs),
          ownerA,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    // Run org_purge(30) as ludy_worker inside system context for orgA.
    const wc = createDbClient({ connectionString: workerUrl }, dbIds);
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const purged = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(purged.rows[0]?.counts.deleted['ludy_kernel.automation_flow']).toBeGreaterThanOrEqual(1);
      expect(purged.rows[0]?.counts.deleted['ludy_kernel.automation_flow_run']).toBeGreaterThanOrEqual(1);
      expect(purged.rows[0]?.counts.deleted['ludy_kernel.automation_flow_step_run']).toBeGreaterThanOrEqual(1);
      expect(purged.rows[0]?.counts.deleted['ludy_kernel.automation_flow_emitted_event']).toBeGreaterThanOrEqual(1);
      await wc.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [orgA, randomUUID(), '0'.repeat(64)],
      );
      await wc.query('COMMIT');
    } finally {
      await wc.end();
    }

    await admin(async (c) => {
      for (const tbl of [
        'ludy_kernel.automation_flow',
        'ludy_kernel.automation_flow_run',
        'ludy_kernel.automation_flow_step_run',
        'ludy_kernel.automation_flow_emitted_event',
      ]) {
        const left = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${tbl} WHERE org_id = $1`, [orgA]))
          .rows[0]!.n;
        expect(left, tbl).toBe(0);
      }

      // Org B tenant row must remain completely intact.
      const orgBExists = (
        await c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_kernel.tenant WHERE org_id = $1', [orgB])
      ).rows[0]!.n;
      expect(orgBExists).toBe(1);
    });
    expect(worker).toBeDefined();
  });
});
