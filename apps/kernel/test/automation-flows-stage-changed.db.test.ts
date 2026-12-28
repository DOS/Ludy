// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for immutable crm.deal.stage_changed toStageId hydration in Ludy Flows (#13571).
// Verifies rapid A -> B -> C deal moves evaluate (A -> B) and (B -> C) accurately without skipping B or firing C twice,
// and legacy payloads lacking toStageId/stageId fall back cleanly to live deal.stage_id.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
} from '@ludy/kernel';
import type { Deal, FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './invariant/fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM_FLOW = { type: 'system' as const, component: 'kernel.flows' };
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows crm.deal.stage_changed immutable toStageId (#13571)', () => {
  const dbName = `ludy_test_flows_stage_pin_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let orgId = '';
  let partyId = '';
  let stageAId = '';
  let stageBId = '';
  let stageCId = '';
  let dealId = '';
  let projectId = '';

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

    const buildRuntime = (url: string) => {
      const pool = createDbPool({ connectionString: url, max: 4 }, dbIds);
      pools.push(pool);
      return new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...crmCommands, ...projectsCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...projectsQueries],
      });
    };
    app = buildRuntime(login('ludy_app', 'test-app-pw'));
    worker = buildRuntime(login('ludy_worker', 'test-worker-pw'));

    const db = createDb(pools[0] as pg.Pool);
    owner = await upsertIdentity(db, {
      issuer: 'flows-stage-pin-test',
      subject: randomUUID(),
      email: 'owner@flows-stage-pin.test',
      name: 'Owner',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Flows Stage Pin Org'));

    await admin(async (c) => {
      partyId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name)
           VALUES ($1, 'organization', 'Stage Drift Customer') RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;

      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Main', true, 1) RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;
      stageAId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Stage A', 'open', 1) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;
      stageBId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Stage B', 'open', 2) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;
      stageCId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Stage C', 'won', 3) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;

      dealId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Rapid Move Deal', '50000000', 'VND', $3, 'a0', $4) RETURNING id`,
          [orgId, partyId, stageAId, owner],
        )
      ).rows[0]!.id;

      projectId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, is_template, visibility, created_by)
           VALUES ($1, 'Stage Pin Project', false, 'org', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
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

  it('evaluates rapid A -> B -> C moves against immutable event toStageId without skipping B or firing C twice', async () => {
    const flowToB = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'On Stage B',
        triggerType: 'event',
        triggerEvent: 'crm.deal.stage_changed',
        conditions: {
          combinator: 'and',
          rules: [
            { kind: 'rule', field: 'deal.stageId', op: 'eq', value: stageBId },
            { kind: 'rule', field: 'deal.stageKind', op: 'eq', value: 'open' },
            { kind: 'rule', field: 'deal.fromStageId', op: 'eq', value: stageAId },
          ],
        },
        steps: [
          {
            id: 'task_b',
            kind: 'action',
            actionType: 'projects.flow.create_task',
            config: { projectId, title: 'Entered Stage B' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: flowToB.id }, { orgId, actor: asUser(owner) });

    const flowToC = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'On Stage C',
        triggerType: 'event',
        triggerEvent: 'crm.deal.stage_changed',
        conditions: {
          combinator: 'and',
          rules: [
            { kind: 'rule', field: 'deal.stageId', op: 'eq', value: stageCId },
            { kind: 'rule', field: 'deal.stageKind', op: 'eq', value: 'won' },
            { kind: 'rule', field: 'deal.fromStageId', op: 'eq', value: stageBId },
          ],
        },
        steps: [
          {
            id: 'task_c',
            kind: 'action',
            actionType: 'projects.flow.create_task',
            config: { projectId, title: 'Entered Stage C' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: flowToC.id }, { orgId, actor: asUser(owner) });

    // Rapidly move deal A -> B, then immediately B -> C BEFORE worker dispatches either outbox event.
    const movedB = await app.execute<Deal>(
      'crm.deal.move',
      { dealId, stageId: stageBId, version: 1 },
      { orgId, actor: asUser(owner) },
    );
    expect(movedB.stageId).toBe(stageBId);

    const movedC = await app.execute<Deal>(
      'crm.deal.move',
      { dealId, stageId: stageCId, version: movedB.version },
      { orgId, actor: asUser(owner) },
    );
    expect(movedC.stageId).toBe(stageCId);

    const events = await admin(async (c) => {
      const res = await c.query<{ id: string; payload: Record<string, unknown> }>(
        `SELECT id, payload
         FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = 'crm.deal.stage_changed' AND payload ->> 'dealId' = $2
         ORDER BY created_at ASC, id ASC`,
        [orgId, dealId],
      );
      return res.rows;
    });
    expect(events).toHaveLength(2);
    const [evAB, evBC] = events as [{ id: string; payload: Record<string, unknown> }, { id: string; payload: Record<string, unknown> }];
    expect(evAB.payload).toMatchObject({
      dealId,
      fromStageId: stageAId,
      toStageId: stageBId,
      stageId: stageBId,
      stageKind: 'open',
    });
    expect(evBC.payload).toMatchObject({
      dealId,
      fromStageId: stageBId,
      toStageId: stageCId,
      stageId: stageCId,
      stageKind: 'won',
    });

    // Live DB is now at stage C, yet evAB MUST match flowToB (A -> B) and skip flowToC.
    const runBOnAB = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowToB.id,
        triggerEventId: evAB.id,
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: evAB.payload,
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(runBOnAB.status).toBe('succeeded');

    const runCOnAB = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowToC.id,
        triggerEventId: evAB.id,
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: evAB.payload,
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(runCOnAB.status).toBe('skipped');

    // evBC MUST skip flowToB and match flowToC (B -> C) once.
    const runBOnBC = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowToB.id,
        triggerEventId: evBC.id,
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: evBC.payload,
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(runBOnBC.status).toBe('skipped');

    const runCOnBC = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowToC.id,
        triggerEventId: evBC.id,
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: evBC.payload,
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(runCOnBC.status).toBe('succeeded');

    // Legacy payload lacking toStageId/stageId falls back cleanly to live deal.stage_id (stageCId).
    const legacyFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Legacy Stage Fallback',
        triggerType: 'event',
        triggerEvent: 'crm.deal.stage_changed',
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'deal.stageId', op: 'eq', value: stageCId }],
        },
        steps: [
          {
            id: 'task_legacy',
            kind: 'action',
            actionType: 'projects.flow.create_task',
            config: { projectId, title: 'Legacy Fallback Stage C' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: legacyFlow.id }, { orgId, actor: asUser(owner) });

    const legacyRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: legacyFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(legacyRun.status).toBe('succeeded');

    const createdTitles = await admin(async (c) => {
      const res = await c.query<{ title: string }>(
        `SELECT t.title
         FROM ludy_projects.project_task pt
         JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
         WHERE pt.org_id = $1 AND pt.project_id = $2
         ORDER BY t.title ASC`,
        [orgId, projectId],
      );
      return res.rows.map((r) => r.title);
    });
    expect(createdTitles).toEqual(['Entered Stage B', 'Entered Stage C', 'Legacy Fallback Stage C']);
  });
});
