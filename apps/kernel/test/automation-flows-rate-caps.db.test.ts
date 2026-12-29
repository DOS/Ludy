// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Ludy Flows concurrency deferral, admitted-only rate caps,
// and owner/admin rate-limit notifications (#13610, Refs #13365, #13534).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { FLOW_LIMITS, type FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { systemMeter } from '../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../src/automation-flows-ai-worker.ts';
import {
  FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS,
  nextAutomationFlowDeferral,
  runAutomationFlowJob,
  type AutomationFlowRunJob,
} from '../src/automation-flows-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows concurrency deferral and rate caps (#13610)', () => {
  const dbName = `ludy_test_flows_caps_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let adminUser = '';
  let memberUser = '';
  let orgId = '';
  let partyId = '';
  let channelConnId = '';
  let dealId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function clearRuns(): Promise<void> {
    await admin(async (c) => {
      await c.query('DELETE FROM ludy_kernel.automation_flow_run WHERE org_id = $1', [orgId]);
    });
  }

  async function seedActiveRuns(flowId: string, count: number, status: 'running' | 'waiting_ai' = 'running'): Promise<string[]> {
    const ids: string[] = [];
    await admin(async (c) => {
      const future = new Date(Date.now() + 300_000).toISOString();
      for (let i = 0; i < count; i += 1) {
        const id = randomUUID();
        ids.push(id);
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, lease_expires_at
           ) VALUES ($1, $2, $3, 1, $4, 'crm.deal.won', $5, $4, 0, $6, $7, $8)`,
          [orgId, id, flowId, ev, `seed-active-${id}`, owner, status, future],
        );
      }
    });
    return ids;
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...crmCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    owner = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-caps-test',
      subject: randomUUID(),
      email: 'owner@flows-caps.test',
      name: 'Owner',
    });
    adminUser = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-caps-test',
      subject: randomUUID(),
      email: 'admin@flows-caps.test',
      name: 'Admin',
    });
    memberUser = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-caps-test',
      subject: randomUUID(),
      email: 'member@flows-caps.test',
      name: 'Member',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Flows Rate Caps Org'));

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
        [orgId, adminUser, memberUser],
      );

      partyId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email)
           VALUES ($1, 'organization', 'Cong ty TNHH An Phat', 'ops@anphat.example.test')
           RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;

      channelConnId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.channel_connection (
             org_id, provider, external_account_id, display_name, status, connected_by
           ) VALUES ($1, 'zalo_oa', 'oa-caps-1', 'Main OA', 'active', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Main', true, 1) RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;
      const wonStageId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Won', 'won', 1) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;
      dealId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Caps Test Deal', '15000000', 'VND', $3, 'a0', $4) RETURNING id`,
          [orgId, partyId, wonStageId, owner],
        )
      ).rows[0]!.id;
    });
  }, 120_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('defers a 6th event when 5 runs are active and executes it exactly once after a slot frees (with AI off)', async () => {
    await clearRuns();
    const inboundFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Inbound Deferral Flow',
        triggerType: 'event',
        triggerEvent: 'kernel.conversation.inbound_recorded',
        steps: [
          {
            id: 'ai_draft',
            kind: 'ai',
            actionType: 'ai.draft',
            onAiUnavailable: 'use_deterministic_fallback',
            config: {
              purpose: 'inbound_reply',
              fallbackBody: 'Deterministic fallback summary',
            },
          },
          {
            id: 'note',
            kind: 'action',
            actionType: 'kernel.flow.add_conversation_note',
            config: {
              conversationId: '{{trigger.conversation.id}}',
              body: 'Handled after deferral: {{steps.ai_draft.body}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: inboundFlow.id }, { orgId, actor: asUser(owner) });

    const convId = randomUUID();
    const msgId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation (
           org_id, id, channel_connection_id, kind, external_thread_id, party_id,
           last_seq, last_inbound_at, reply_window_until
         ) VALUES (
           $1, $2, $3, 'direct', 'thread-defer-1', $4,
           1, pg_catalog.now(), pg_catalog.now() + interval '24 hours'
         )`,
        [orgId, convId, channelConnId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message (
           org_id, id, conversation_id, channel_connection_id, kind, seq, direction,
           sent_at, received_at, author_kind, body, tainted
         ) VALUES (
           $1, $2, $3, $4, 'direct', 1, 'in',
           pg_catalog.now(), pg_catalog.now(), 'contact', 'Xin bao gia dich vu', true
         )`,
        [orgId, msgId, convId, channelConnId],
      );
    });

    const activeIds = await seedActiveRuns(inboundFlow.id, FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG, 'waiting_ai');

    const eventId = randomUUID();
    const initialJob: AutomationFlowRunJob = {
      orgId,
      flowId: inboundFlow.id,
      triggerEventId: eventId,
      triggerEventType: 'kernel.conversation.inbound_recorded',
      rawPayload: { conversationId: convId, messageId: msgId },
    };

    const first = await runAutomationFlowJob({ runtime: worker }, initialJob);
    expect(first.deferredConcurrency).toBe(true);
    expect(first.status).toBe('queued');
    expect(first.reasonCode).toBe('CONCURRENCY_BUSY');
    expect(first.runId).toBeNull();

    const deferral = nextAutomationFlowDeferral(initialJob, first);
    expect(deferral).not.toBeNull();
    expect(deferral?.data.deferAttempt).toBe(1);
    expect(deferral?.startAfterSeconds).toBe(FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS[0]);
    expect(deferral?.keyTail).toBe(`${inboundFlow.id}:${eventId}:defer:1`);

    // Deferred refusal must NOT insert any run row or notify admins.
    await admin(async (c) => {
      const runCount = (
        await c.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND trigger_event_id = $2',
          [orgId, eventId],
        )
      ).rows[0]!.n;
      const noticeCount = (
        await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.notification
           WHERE org_id = $1 AND kind = 'kernel.flow_rate_limited' AND subject_id = $2`,
          [orgId, inboundFlow.id],
        )
      ).rows[0]!.n;
      expect(runCount).toBe(0);
      expect(noticeCount).toBe(0);
    });

    // Free one active slot.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow_run
         SET status = 'succeeded', lease_expires_at = NULL, finished_at = pg_catalog.now()
         WHERE org_id = $1 AND id = $2`,
        [orgId, activeIds[0]],
      );
    });

    // Deferred job runs with AI off (flowAiRunner: null): parks in waiting_ai, degrades deterministically, and completes.
    const parked = await runAutomationFlowJob({ runtime: worker }, deferral!.data);
    expect(parked.deferredConcurrency).toBeUndefined();
    expect(parked.status).toBe('waiting_ai');
    expect(parked.pendingAiStep).toBeDefined();

    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: worker,
        flowAiRunner: null,
        aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId,
        flowId: inboundFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: eventId,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(aiRes.resume).toBe(true);

    const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
    expect(resumed.status).toBe('succeeded');

    // Replaying either the original job or the deferred job deduplicates cleanly: exactly once.
    const dupInitial = await runAutomationFlowJob({ runtime: worker }, initialJob);
    const dupDeferred = await runAutomationFlowJob({ runtime: worker }, deferral!.data);
    expect(dupInitial.deduplicated).toBe(true);
    expect(dupDeferred.deduplicated).toBe(true);

    await admin(async (c) => {
      const runs = (
        await c.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND trigger_event_id = $2',
          [orgId, eventId],
        )
      ).rows[0]!.n;
      const notes = (
        await c.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM ludy_kernel.conversation_note WHERE org_id = $1 AND conversation_id = $2',
          [orgId, convId],
        )
      ).rows[0]!.n;
      expect(runs).toBe(1);
      expect(notes).toBe(1);
    });
  });

  it('ends an event deferred past the attempt limit as terminal RATE_LIMITED with no further re-enqueue', async () => {
    await clearRuns();
    const boundedFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Bounded Deferral Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Deal won task' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: boundedFlow.id }, { orgId, actor: asUser(owner) });
    await seedActiveRuns(boundedFlow.id, FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG);

    const eventId = randomUUID();
    let currentJob: AutomationFlowRunJob = {
      orgId,
      flowId: boundedFlow.id,
      triggerEventId: eventId,
      triggerEventType: 'crm.deal.won',
      rawPayload: { dealId },
    };

    const seenKeys = new Set<string>();
    for (let attempt = 0; attempt < FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS.length; attempt += 1) {
      const res = await runAutomationFlowJob({ runtime: worker }, currentJob);
      expect(res.deferredConcurrency).toBe(true);
      expect(res.runId).toBeNull();
      const next = nextAutomationFlowDeferral(currentJob, res);
      expect(next).not.toBeNull();
      expect(next!.startAfterSeconds).toBe(FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS[attempt]);
      expect(next!.data.deferAttempt).toBe(attempt + 1);
      expect(seenKeys.has(next!.keyTail)).toBe(false);
      seenKeys.add(next!.keyTail);
      currentJob = next!.data;
    }

    // Attempt 5 exceeds FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS.length: must fail closed as RATE_LIMITED.
    const terminal = await runAutomationFlowJob({ runtime: worker }, currentJob);
    expect(terminal.status).toBe('blocked');
    expect(terminal.reasonCode).toBe('RATE_LIMITED');
    expect(terminal.deferredConcurrency).toBeUndefined();
    expect(terminal.runId).not.toBeNull();
    expect(nextAutomationFlowDeferral(currentJob, terminal)).toBeNull();

    await admin(async (c) => {
      const row = (
        await c.query<{ status: string; reason_code: string | null }>(
          'SELECT status, reason_code FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND trigger_event_id = $2',
          [orgId, eventId],
        )
      ).rows[0]!;
      expect(row).toEqual({ status: 'blocked', reason_code: 'RATE_LIMITED' });

      const notice = (
        await c.query<{ kind: string; detail: Record<string, string> }>(
          `SELECT kind, detail FROM ludy_kernel.notification
           WHERE org_id = $1 AND user_id = $2 AND kind = 'kernel.flow_rate_limited' AND subject_id = $3`,
          [orgId, owner, boundedFlow.id],
        )
      ).rows[0];
      expect(notice).toEqual({ kind: 'kernel.flow_rate_limited', detail: { cap: 'org_active' } });
    });
  });

  it('excludes RATE_LIMITED and CONDITIONS_NOT_MET rows from hourly/daily caps while still enforcing admitted caps', async () => {
    await clearRuns();
    const flowA = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Noisy Flow A',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'task_a',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Flow A task' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    const flowB = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Healthy Flow B',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'task_b',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Flow B task' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: flowA.id }, { orgId, actor: asUser(owner) });
    await app.execute<FlowView>('kernel.flow.enable', { flowId: flowB.id }, { orgId, actor: asUser(owner) });

    // Seed 60 RATE_LIMITED rows + 250 CONDITIONS_NOT_MET rows (= 310 > org_hour 300) for flowA in the last hour.
    await admin(async (c) => {
      for (let i = 0; i < FLOW_LIMITS.MAX_RUNS_PER_FLOW_HOUR; i += 1) {
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, reason_code, started_at, updated_at, finished_at
           ) VALUES ($1, $2, 1, $3, 'crm.deal.won', $4, $3, 0, $5, 'blocked', 'RATE_LIMITED', pg_catalog.now(), pg_catalog.now(), pg_catalog.now())`,
          [orgId, flowA.id, ev, `rl-${i}`, owner],
        );
      }
      for (let i = 0; i < 250; i += 1) {
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, reason_code, started_at, updated_at, finished_at
           ) VALUES ($1, $2, 1, $3, 'crm.deal.won', $4, $3, 0, $5, 'skipped', 'CONDITIONS_NOT_MET', pg_catalog.now(), pg_catalog.now(), pg_catalog.now())`,
          [orgId, flowA.id, ev, `cnm-${i}`, owner],
        );
      }
    });

    // Neither flowA nor flowB is blocked by refused or non-matching rows.
    const runA = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: flowA.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    const runB = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: flowB.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(runA.status).toBe('succeeded');
    expect(runB.status).toBe('succeeded');

    // Now seed MAX_RUNS_PER_FLOW_HOUR admitted runs on flowA PLUS 5 active runs:
    // quota cap must be evaluated BEFORE concurrency so flowA fails closed immediately without deferring.
    await clearRuns();
    await admin(async (c) => {
      for (let i = 0; i < FLOW_LIMITS.MAX_RUNS_PER_FLOW_HOUR; i += 1) {
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, reason_code, started_at, updated_at, finished_at
           ) VALUES ($1, $2, 1, $3, 'crm.deal.won', $4, $3, 0, $5, 'succeeded', NULL, pg_catalog.now(), pg_catalog.now(), pg_catalog.now())`,
          [orgId, flowA.id, ev, `admitted-flow-${i}`, owner],
        );
      }
    });
    await seedActiveRuns(flowB.id, FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG);

    const flowHourBlocked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: flowA.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(flowHourBlocked.status).toBe('blocked');
    expect(flowHourBlocked.reasonCode).toBe('RATE_LIMITED');
    expect(flowHourBlocked.deferredConcurrency).toBeUndefined();

    // Seed MAX_RUNS_PER_ORG_HOUR admitted runs on flowA -> blocks flowB via org_hour cap.
    await clearRuns();
    await admin(async (c) => {
      for (let i = 0; i < FLOW_LIMITS.MAX_RUNS_PER_ORG_HOUR; i += 1) {
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, reason_code, started_at, updated_at, finished_at
           ) VALUES ($1, $2, 1, $3, 'crm.deal.won', $4, $3, 0, $5, 'succeeded', NULL, pg_catalog.now(), pg_catalog.now(), pg_catalog.now())`,
          [orgId, flowA.id, ev, `admitted-org-${i}`, owner],
        );
      }
    });
    const orgHourBlocked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: flowB.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(orgHourBlocked.status).toBe('blocked');
    expect(orgHourBlocked.reasonCode).toBe('RATE_LIMITED');
    expect(orgHourBlocked.deferredConcurrency).toBeUndefined();
  });

  it('notifies owners and admins at most once per flow per Vietnam day when a cap drops events', async () => {
    await clearRuns();
    const notifyFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Rate Limit Alert Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'task_n',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Alert flow task' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: notifyFlow.id }, { orgId, actor: asUser(owner) });

    // Exhaust flow_hour with admitted runs.
    await admin(async (c) => {
      for (let i = 0; i < FLOW_LIMITS.MAX_RUNS_PER_FLOW_HOUR; i += 1) {
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, reason_code, started_at, updated_at, finished_at
           ) VALUES ($1, $2, 1, $3, 'crm.deal.won', $4, $3, 0, $5, 'succeeded', NULL, pg_catalog.now(), pg_catalog.now(), pg_catalog.now())`,
          [orgId, notifyFlow.id, ev, `notify-admitted-${i}`, owner],
        );
      }
    });

    // Drop 3 distinct events on the same day -> owners and admins get exactly 1 alert, members get 0.
    for (let i = 0; i < 3; i += 1) {
      const dropped = await runAutomationFlowJob(
        { runtime: worker },
        {
          orgId,
          flowId: notifyFlow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'crm.deal.won',
          rawPayload: { dealId },
        },
      );
      expect(dropped.status).toBe('blocked');
      expect(dropped.reasonCode).toBe('RATE_LIMITED');
    }

    type NoticeList = {
      items: Array<{ kind: string; subjectType: string | null; subjectId: string | null; detail: Record<string, string> }>;
    };
    const ownerNotices = await app.query<NoticeList>('kernel.notification.list', {}, { actor: asUser(owner), orgId });
    const adminNotices = await app.query<NoticeList>('kernel.notification.list', {}, { actor: asUser(adminUser), orgId });
    const memberNotices = await app.query<NoticeList>('kernel.notification.list', {}, { actor: asUser(memberUser), orgId });

    const ownerHits = ownerNotices.items.filter(
      (n) => n.kind === 'kernel.flow_rate_limited' && n.subjectId === notifyFlow.id,
    );
    const adminHits = adminNotices.items.filter(
      (n) => n.kind === 'kernel.flow_rate_limited' && n.subjectId === notifyFlow.id,
    );
    const memberHits = memberNotices.items.filter((n) => n.kind === 'kernel.flow_rate_limited');

    expect(ownerHits).toHaveLength(1);
    expect(ownerHits[0]).toMatchObject({
      kind: 'kernel.flow_rate_limited',
      subjectType: 'kernel.automation_flow',
      subjectId: notifyFlow.id,
      detail: { cap: 'flow_hour' },
    });
    expect(adminHits).toHaveLength(1);
    expect(memberHits).toHaveLength(0);
  });
});
