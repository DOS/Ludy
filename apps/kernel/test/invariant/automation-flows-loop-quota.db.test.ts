// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for Ludy Flows loop detection, nested emitted-event lineage, crash-safe lease resumption,
// rate caps, circuit breaker, and real outbox event triggers (#13408, Refs #13365).
// Self-contained: imports only workspace packages and ./fixtures/** helpers.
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
import { FLOW_LIMITS, type FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM_FLOW = { type: 'system' as const, component: 'kernel.flows' };
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows loop detection, lease resume, rate caps, circuit breaker, and real outbox triggers (#13408)', () => {
  const dbName = `ludy_test_flows_loop_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let staff = '';
  let orgId = '';
  let defaultEntityId = '';
  let partyId = '';
  let stage1Id = '';
  let stage2Id = '';
  let stageWonId = '';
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
    const appUrl = login('ludy_app', 'test-app-pw');
    const workerUrl = login('ludy_worker', 'test-worker-pw');

    const buildRuntime = (url: string) => {
      const pool = createDbPool({ connectionString: url, max: 4 }, dbIds);
      pools.push(pool);
      return new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...crmCommands, ...projectsCommands, ...hrCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...projectsQueries, ...hrQueries],
      });
    };
    app = buildRuntime(appUrl);
    worker = buildRuntime(workerUrl);

    const db = createDb(pools[0] as pg.Pool);
    owner = await upsertIdentity(db, {
      issuer: 'flows-loop-test',
      subject: randomUUID(),
      email: 'owner@flows-loop.test',
      name: 'Owner',
    });
    staff = await upsertIdentity(db, {
      issuer: 'flows-loop-test',
      subject: randomUUID(),
      email: 'staff@flows-loop.test',
      name: 'Staff',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Flows Loop Org'));

    await admin(async (c) => {
      defaultEntityId = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgId],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgId, staff],
      );

      partyId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, created_by)
           VALUES ($1, 'customer', 'Loop Customer', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Main', true, 0) RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;
      stage1Id = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Lead', 'open', 0) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;
      stage2Id = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Proposal', 'open', 1) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;
      stageWonId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Won', 'won', 2) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;

      dealId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Loop Deal', '10000000', 'VND', $3, 'a0', $4) RETURNING id`,
          [orgId, partyId, stage1Id, owner],
        )
      ).rows[0]!.id;

      projectId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, is_template, visibility, created_by)
           VALUES ($1, 'Lineage Project', false, 'org', $2) RETURNING id`,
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

  it('captures emitted events across nested ctx.run() and blocks self-loops and depth > 3 chains', async () => {
    // Self-loop flow: triggers on crm.deal.stage_changed and calls crm.flow.move_deal + projects.flow.create_task.
    const selfFlowRes = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Self Loop Guard Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.stage_changed',
        steps: [
          {
            id: 'move',
            kind: 'action',
            actionType: 'crm.flow.move_deal',
            config: { dealId, stageId: stage2Id },
          },
          {
            id: 'nested_task',
            kind: 'action',
            actionType: 'projects.flow.create_task',
            config: { projectId, title: 'Nested lineage task' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    expect(selfFlowRes.status).toBe('ok');
    if (selfFlowRes.status !== 'ok') throw new Error('expected ok');
    const selfFlowId = selfFlowRes.value.id;
    await app.execute('kernel.flow.enable', { flowId: selfFlowId }, { orgId, actor: asUser(owner) });

    const firstRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: selfFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(firstRun.status).toBe('ok');
    if (firstRun.status !== 'ok') throw new Error('expected ok');
    expect(firstRun.value.status).toBe('succeeded');

    // Verify emitted events (including nested kernel.task.created from projects.flow.create_task -> kernel.flow.create_task)
    // were recorded in ludy_kernel.automation_flow_emitted_event!
    const emittedEvents = await admin(async (c) => {
      const r = await c.query<{ event_id: string; type: string }>(
        `SELECT e.event_id, o.type
         FROM ludy_kernel.automation_flow_emitted_event e
         JOIN ludy_kernel.outbox_event o ON o.org_id = e.org_id AND o.id = e.event_id
         WHERE e.org_id = $1 AND e.run_id = $2`,
        [orgId, firstRun.value.runId],
      );
      return r.rows;
    });
    const stageChangedEvent = emittedEvents.find((e) => e.type === 'crm.deal.stage_changed');
    const nestedTaskEvent = emittedEvents.find((e) => e.type === 'kernel.task.created');
    expect(stageChangedEvent).toBeTruthy();
    expect(nestedTaskEvent).toBeTruthy();

    // Re-dispatching the SAME flow on its own emitted crm.deal.stage_changed event MUST block with LOOP_SELF_BLOCKED.
    const selfLoopRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: selfFlowId,
        triggerEventId: stageChangedEvent!.event_id,
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(selfLoopRun.status).toBe('ok');
    if (selfLoopRun.status !== 'ok') throw new Error('expected ok');
    expect(selfLoopRun.value.status).toBe('blocked');
    expect(selfLoopRun.value.reasonCode).toBe('LOOP_SELF_BLOCKED');

    // Transitive chain depth > 3: seed depth 3 parent run + emitted event, dispatch a NEW flow -> depth 4 -> LOOP_DEPTH_EXCEEDED.
    const hop4Flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Hop 4 Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.stage_changed',
        steps: [
          {
            id: 'n1',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    expect(hop4Flow.status).toBe('ok');
    if (hop4Flow.status !== 'ok') throw new Error('expected ok');
    await app.execute('kernel.flow.enable', { flowId: hop4Flow.value.id }, { orgId, actor: asUser(owner) });

    const depth3EventId = randomUUID();
    await admin(async (c) => {
      const parentRunId = randomUUID();
      const parentStepId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, causation_parent_run_id, recursion_depth,
           acting_user_id, status
         ) VALUES ($1, $2, $3, 1, $4, 'crm.deal.stage_changed', 'depth-3', $4, $5, 3, $6, 'succeeded')`,
        [orgId, parentRunId, selfFlowId, randomUUID(), firstRun.value.runId, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_step_run (
           org_id, id, run_id, step_index, step_id, step_kind, action_type,
           risk_tier, execution_mode, status
         ) VALUES ($1, $2, $3, 0, 's', 'action', 'crm.flow.move_deal', 'R1', 'auto_executed', 'succeeded')`,
        [orgId, parentStepId, parentRunId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_emitted_event (org_id, event_id, run_id, step_run_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, depth3EventId, parentRunId, parentStepId],
      );
    });

    const depthBlocked = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: hop4Flow.value.id,
        triggerEventId: depth3EventId,
        triggerEventType: 'crm.deal.stage_changed',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(depthBlocked.status).toBe('ok');
    if (depthBlocked.status !== 'ok') throw new Error('expected ok');
    expect(depthBlocked.value.status).toBe('blocked');
    expect(depthBlocked.value.reasonCode).toBe('LOOP_DEPTH_EXCEEDED');
  });

  it('resumes crash-interrupted runs from next_step_index without duplicating step 0 and deduplicates terminal deliveries', async () => {
    const resumeFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Crash Safe Resume Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'step0',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Step 0 unique marker' },
          },
          {
            id: 'step1',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Step 1 resumed marker' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    expect(resumeFlow.status).toBe('ok');
    if (resumeFlow.status !== 'ok') throw new Error('expected ok');
    const flowId = resumeFlow.value.id;
    await app.execute('kernel.flow.enable', { flowId }, { orgId, actor: asUser(owner) });

    const eventId = randomUUID();
    const crashedRunId = randomUUID();
    await admin(async (c) => {
      const expiredAt = new Date(Date.now() - 60_000).toISOString();
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
           next_step_index, status, lease_expires_at
         ) VALUES ($1, $2, $3, 1, $4, 'crm.deal.won', $5, $4, 0, $6, 1, 'running', $7)`,
        [orgId, crashedRunId, flowId, eventId, `event:${eventId}`, owner, expiredAt],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_step_run (
           org_id, run_id, step_index, step_id, step_kind, action_type,
           risk_tier, execution_mode, status, output_summary
         ) VALUES ($1, $2, 0, 'step0', 'action', 'kernel.flow.create_task', 'R1', 'auto_executed', 'succeeded', '{"taskId":"pre-existing"}'::jsonb)`,
        [orgId, crashedRunId],
      );
    });

    const resumed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId,
        triggerEventId: eventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(resumed.status).toBe('ok');
    if (resumed.status !== 'ok') throw new Error('expected ok');
    expect(resumed.value.runId).toBe(crashedRunId);
    expect(resumed.value.status).toBe('succeeded');
    expect(resumed.value.deduplicated).toBe(false);

    // Step 0 must NOT have been re-executed; ONLY Step 1 created a task.
    await admin(async (c) => {
      const step0Tasks = (
        await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.task
           WHERE org_id = $1 AND title = 'Step 0 unique marker'`,
          [orgId],
        )
      ).rows[0]!.n;
      const step1Tasks = (
        await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.task
           WHERE org_id = $1 AND title = 'Step 1 resumed marker'`,
          [orgId],
        )
      ).rows[0]!.n;
      expect(step0Tasks).toBe(0);
      expect(step1Tasks).toBe(1);
    });

    // Re-delivering the same event after terminal completion is a clean no-op deduplication.
    const dup = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId,
        triggerEventId: eventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(dup.status).toBe('ok');
    if (dup.status !== 'ok') throw new Error('expected ok');
    expect(dup.value.deduplicated).toBe(true);
    expect(dup.value.status).toBe('succeeded');
  });

  it('enforces concurrent active run rate cap and circuit breaker auto-pause at 10 consecutive failures', async () => {
    const capFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Rate Cap & Circuit Breaker Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'bad_step',
            kind: 'action',
            actionType: 'crm.flow.move_deal',
            config: { dealId, stageId: randomUUID() },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    expect(capFlow.status).toBe('ok');
    if (capFlow.status !== 'ok') throw new Error('expected ok');
    const flowId = capFlow.value.id;
    await app.execute('kernel.flow.enable', { flowId }, { orgId, actor: asUser(owner) });

    // Seed MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG active runs with future leases.
    const activeIds: string[] = [];
    await admin(async (c) => {
      const future = new Date(Date.now() + 300_000).toISOString();
      for (let i = 0; i < FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG; i += 1) {
        const id = randomUUID();
        activeIds.push(id);
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, lease_expires_at
           ) VALUES ($1, $2, $3, 1, $4, 'crm.deal.won', $5, $4, 0, $6, 'running', $7)`,
          [orgId, id, flowId, ev, `active-cap-${i}`, owner, future],
        );
      }
    });

    const capped = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(capped.status).toBe('ok');
    if (capped.status !== 'ok') throw new Error('expected ok');
    expect(capped.value.status).toBe('blocked');
    expect(capped.value.reasonCode).toBe('RATE_LIMITED');

    // Clear active runs, then trigger 10 consecutive failures -> circuit breaker auto-pauses flow.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow_run SET status = 'succeeded', finished_at = now()
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, activeIds],
      );
    });

    for (let i = 0; i < FLOW_LIMITS.CIRCUIT_BREAKER_CONSECUTIVE_FAILS; i += 1) {
      const res = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId,
          triggerEventId: randomUUID(),
          triggerEventType: 'crm.deal.won',
          rawPayload: { dealId },
        },
        { orgId, actor: SYSTEM_FLOW },
      );
      expect(res.status).toBe('ok');
      if (res.status === 'ok') {
        expect(res.value.status).toBe('failed');
      }
    }

    await admin(async (c) => {
      const f = (
        await c.query<{ status: string; paused_reason: string | null; consecutive_fails: number }>(
          'SELECT status, paused_reason, consecutive_fails FROM ludy_kernel.automation_flow WHERE id = $1',
          [flowId],
        )
      ).rows[0]!;
      expect(f.status).toBe('paused');
      expect(f.paused_reason).toBe('consecutive_failures');
      expect(f.consecutive_fails).toBe(FLOW_LIMITS.CIRCUIT_BREAKER_CONSECUTIVE_FAILS);
    });
  });

  it('emits real outbox events from crm.deal.move, crm.quote.accept, and hr.leave_request.approve_final', async () => {
    // 1. crm.deal.move -> emits crm.deal.stage_changed and crm.deal.won.
    const dealVersion = await admin(async (c) => {
      return (await c.query<{ version: number }>('SELECT version FROM ludy_crm.deal WHERE id = $1', [dealId])).rows[0]!
        .version;
    });
    const moveRes = await app.execute(
      'crm.deal.move',
      { id: dealId, stageId: stageWonId, version: dealVersion },
      { orgId, actor: asUser(owner) },
    );
    expect(moveRes.status).toBe('ok');

    // 2. crm.quote.accept -> emits crm.quote.accepted.
    const quoteId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, number, status, valid_until,
           subtotal, vat_amount, total, issuer_entity_id, buyer_name,
           sent_at, created_by
         ) VALUES (
           $1, $2, $3, $4, 'BG-2026-0001', 'sent', '2027-01-31',
           '1000000', '100000', '1100000', $5, 'Loop Customer',
           now(), $6
         )`,
        [orgId, quoteId, dealId, partyId, defaultEntityId, owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote_line (
           org_id, quote_id, line_no, kind, description, quantity, unit_price,
           discount_percent, vat_rate, amount, vat_amount, optional, selected
         ) VALUES ($1, $2, 1, 'item', 'Consulting', '1', '1000000', '0', '10', '1000000', '100000', false, true)`,
        [orgId, quoteId],
      );
    });

    const quoteAcceptRes = await app.execute(
      'crm.quote.accept',
      { quoteId, version: 1 },
      { orgId, actor: asUser(owner) },
    );
    expect(quoteAcceptRes.status).toBe('ok');

    // 3. hr.leave_request.approve_final -> emits hr.leave.approved.
    const empId = randomUUID();
    const leaveReqId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, user_id, created_by)
         VALUES ($1, $2, $3, 'Staff Leave', $4, $5)`,
        [orgId, empId, defaultEntityId, staff, owner],
      );
      await c.query(
        `INSERT INTO ludy_hr.leave_request (
           org_id, id, legal_entity_id, employee_id, month, start_on, end_on,
           kind, days, status, created_by
         ) VALUES (
           $1, $2, $3, $4, '2026-12', '2026-12-29', '2026-12-30',
           'annual', '2', 'pending_final', $5
         )`,
        [orgId, leaveReqId, defaultEntityId, empId, staff],
      );
    });

    const leaveApproveRes = await app.execute(
      'hr.leave_request.approve_final',
      { requestId: leaveReqId },
      { orgId, actor: asUser(owner) },
    );
    expect(leaveApproveRes.status).toBe('ok');

    // Assert all 4 real outbox events exist in ludy_kernel.outbox_event!
    await admin(async (c) => {
      const types = (
        await c.query<{ type: string }>(
          `SELECT DISTINCT type FROM ludy_kernel.outbox_event
           WHERE org_id = $1 AND type = ANY($2::text[])`,
          [orgId, ['crm.deal.stage_changed', 'crm.deal.won', 'crm.quote.accepted', 'hr.leave.approved']],
        )
      ).rows.map((r) => r.type);
      expect(types.sort()).toEqual([
        'crm.deal.stage_changed',
        'crm.deal.won',
        'crm.quote.accepted',
        'hr.leave.approved',
      ]);
    });
  });
});
