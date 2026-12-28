// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for Ludy Flows risk gate, proposal bridge, SINGLE_APPROVAL_COMMANDS, AI-off tainting,
// and pure DSL/template security (#13408, Refs #13365).
// Self-contained: imports only workspace packages and ./fixtures/** helpers.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  evaluateFlowConditions,
  interpolateFlowTemplate,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
} from '@ludy/kernel';
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime, defineCommand, type AgentActor, type CommandDef } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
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
const SYSTEM_AGENT = { type: 'system' as const, component: 'kernel.agent' };
const AGENT_TEMPLATE = 'finance.chief_accountant';
const suite = ADMIN ? describe : describe.skip;

// Self-contained R0 preparer so an AI agent assigned a Ludy Flow task can request a real approval-gated proposal.
const prepareFlowAgentReply = defineCommand({
  name: 'flow_test.prepare_reply',
  input: z.object({ conversationId: z.uuid(), lastSeenSeq: z.number().int().min(0) }),
  risk: 'R0',
  access: ['owner', 'admin', 'member'],
  sideEffect: 'none',
  agent: { roles: 'any' },
  writes: [],
  handler: async (_ctx, input) => ({
    kind: 'kernel.conversation_reply',
    command: 'kernel.conversation.reply_approved',
    title: 'Flow agent reply',
    payload: {
      conversationId: input.conversationId.toLowerCase(),
      body: 'Agent proposed customer reply',
      lastSeenSeq: input.lastSeenSeq,
    },
  }),
}) as CommandDef<unknown, unknown>;

suite('Ludy Flows risk gate, proposal bridge, and AI-off taint invariants (#13408)', () => {
  const dbName = `ludy_test_flows_risk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let secondAdmin = '';
  let orgId = '';
  let defaultEntityId = '';
  let partyId = '';
  let dealId = '';
  let conversationId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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
        commands: [...kernelCommands, ...crmCommands, ...financeCommands, prepareFlowAgentReply],
        queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries],
      });
    };
    app = buildRuntime(appUrl);
    worker = buildRuntime(workerUrl);

    const db = createDb(pools[0] as pg.Pool);
    owner = await upsertIdentity(db, {
      issuer: 'flows-risk-test',
      subject: randomUUID(),
      email: 'owner@flows-risk.test',
      name: 'Owner',
    });
    secondAdmin = await upsertIdentity(db, {
      issuer: 'flows-risk-test',
      subject: randomUUID(),
      email: 'admin2@flows-risk.test',
      name: 'Admin Two',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Flows Risk Org'));

    await admin(async (c) => {
      defaultEntityId = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgId],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin')`,
        [orgId, secondAdmin],
      );

      partyId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name)
           VALUES ($1, 'organization', 'Acme Co') RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;

      const realPipeline = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Sales', true, 1) RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;
      const stageId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Won', 'won', 1) RETURNING id`,
          [orgId, realPipeline],
        )
      ).rows[0]!.id;

      dealId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Big Deal', '50000000', 'VND', $3, 'a0', $4) RETURNING id`,
          [orgId, partyId, stageId, owner],
        )
      ).rows[0]!.id;

      const channelConnId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.channel_connection (
             org_id, provider, external_account_id, display_name, status, connected_by
           ) VALUES ($1, 'zalo_oa', 'oa-1', 'Main OA', 'active', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      conversationId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.conversation (
             org_id, channel_connection_id, kind, external_thread_id, party_id, last_seq,
             last_inbound_at, reply_window_until
           ) VALUES (
             $1, $2, 'direct', 'thread-1', $3, 1,
             pg_catalog.now(), pg_catalog.now() + interval '24 hours'
           ) RETURNING id`,
          [orgId, channelConnId, partyId],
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

  it('never auto-executes R2/R3 actions, enforces SINGLE_APPROVAL_COMMANDS, and stamps AI-off taint', async () => {
    const created = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'AI Draft + Reply Proposal + Tainted Task',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'deal.amount', op: 'gte', value: '10000000' }],
        },
        steps: [
          {
            id: 'ai_step',
            kind: 'ai',
            actionType: 'ai.draft',
            config: { fallbackText: 'Cam on quy khach da xac nhan don hang.' },
            onAiUnavailable: 'use_deterministic_fallback',
          },
          {
            id: 'reply_step',
            kind: 'action',
            actionType: 'kernel.conversation.reply_approved',
            config: {
              title: 'Send thank-you reply',
              payload: {
                conversationId,
                body: '{{steps.ai_step.body}}',
              },
            },
          },
          {
            id: 'voucher_step',
            kind: 'action',
            actionType: 'finance.voucher.record',
            config: {
              title: 'Draft receipt voucher',
              payload: {
                type: 'cash_receipt',
                date: '2026-12-28',
                cashAccount: '1111',
                partyId,
                description: 'Deposit for deal {{trigger.deal.id}}',
                lines: [{ account: '131', amount: '50000000' }],
              },
            },
          },
          {
            id: 'task_step',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Review draft: {{steps.ai_step.body}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    const flowId = created.id;
    expect(created.maxRisk).toBe('R3');

    await app.execute<FlowView>('kernel.flow.enable', { flowId }, { orgId, actor: asUser(owner) });

    // Direct user call to system-only commands must be refused with FORBIDDEN.
    await expect(
      app.execute(
        'kernel.flow.dispatch',
        {
          flowId,
          triggerEventId: randomUUID(),
          triggerEventType: 'crm.deal.won',
          rawPayload: { dealId },
        },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      app.execute(
        'kernel.proposal.request_from_flow',
        {
          flowId,
          flowRunId: randomUUID(),
          actingUserId: owner,
          command: 'kernel.conversation.reply_approved',
          payload: { conversationId, body: 'Bypass attempt' },
        },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Dispatch as system actor.
    const dispatchRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );

    expect(dispatchRes.status).toBe('waiting_approval');
    expect(dispatchRes.proposalsEnqueued).toHaveLength(2);
    const [replyProposalId, voucherProposalId] = dispatchRes.proposalsEnqueued;
    expect(replyProposalId).toBeTruthy();
    expect(voucherProposalId).toBeTruthy();

    // Verify neither R2 reply nor R3 cash voucher auto-executed!
    await admin(async (c) => {
      const outboundMsgs = (
        await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.conversation_message
           WHERE org_id = $1 AND conversation_id = $2 AND direction = 'outbound'`,
          [orgId, conversationId],
        )
      ).rows[0]!.n;
      expect(outboundMsgs).toBe(0);

      const vouchers = (
        await c.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM ludy_finance.cash_voucher WHERE org_id = $1',
          [orgId],
        )
      ).rows[0]!.n;
      expect(vouchers).toBe(0);

      // Verify both proposals are pending, linked to flow & run, have NOT NULL legal_entity_id,
      // tainted = true (propagated from AI fallback), and preserve both system + human flow author
      // so four-eyes (P10) blocks self-approval when another eligible approver exists.
      const props = (
        await c.query<{
          id: string;
          status: string;
          command: string;
          tainted: boolean;
          legal_entity_id: string | null;
          source_flow_id: string | null;
          source_flow_run_id: string | null;
          authors: unknown;
        }>(
          `SELECT id, status, command, tainted, legal_entity_id, source_flow_id, source_flow_run_id, authors
           FROM ludy_kernel.proposal
           WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgId, [replyProposalId, voucherProposalId]],
        )
      ).rows;
      expect(props).toHaveLength(2);
      for (const p of props) {
        expect(p.status).toBe('pending');
        expect(p.tainted).toBe(true);
        expect(p.legal_entity_id).toBe(defaultEntityId);
        expect(p.source_flow_id).toBe(flowId);
        expect(p.source_flow_run_id).toBe(dispatchRes.runId);
        expect(p.authors).toEqual([
          { type: 'system', component: 'kernel.flows' },
          { type: 'user', id: owner },
        ]);
      }

      // Verify auto-created task received tainted = true from AI fallback template.
      const tasks = (
        await c.query<{ title: string; tainted: boolean }>(
          `SELECT title, tainted FROM ludy_kernel.task WHERE org_id = $1`,
          [orgId],
        )
      ).rows;
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.tainted).toBe(true);
      expect(tasks[0]!.title).toContain('Cam on quy khach');

      // Verify step run audit records.
      const steps = (
        await c.query<{
          step_id: string;
          execution_mode: string;
          status: string;
          tainted_output: boolean;
          proposal_id: string | null;
        }>(
          `SELECT step_id, execution_mode, status, tainted_output, proposal_id
           FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2
           ORDER BY step_index ASC`,
          [orgId, dispatchRes.runId],
        )
      ).rows;
      expect(steps).toEqual([
        {
          step_id: 'ai_step',
          execution_mode: 'ai_fallback',
          status: 'succeeded',
          tainted_output: true,
          proposal_id: null,
        },
        {
          step_id: 'reply_step',
          execution_mode: 'proposal_enqueued',
          status: 'waiting_approval',
          tainted_output: true,
          proposal_id: replyProposalId,
        },
        {
          step_id: 'voucher_step',
          execution_mode: 'proposal_enqueued',
          status: 'waiting_approval',
          tainted_output: true,
          proposal_id: voucherProposalId,
        },
        {
          step_id: 'task_step',
          execution_mode: 'auto_executed',
          status: 'succeeded',
          tainted_output: true,
          proposal_id: null,
        },
      ]);
    });

    // SINGLE_APPROVAL_COMMANDS invariant: approve_many MUST refuse flow-created kernel.conversation.reply_approved!
    const bulkApprove = await app.execute<{
      results: Array<{ id: string; outcome: string; code?: string; rule?: string | null }>;
    }>(
      'kernel.proposal.approve_many',
      { items: [{ id: replyProposalId!, revision: 1 }] },
      { orgId, actor: asMfa(secondAdmin) },
    );
    expect(bulkApprove.results).toEqual([
      { id: replyProposalId, outcome: 'refused', code: 'BULK_NOT_ALLOWED', rule: null },
    ]);

    // Four-eyes (P10): the owner who authored/enabled the flow cannot self-approve its R2/R3 proposal
    // while another eligible approver (secondAdmin) exists in the organization.
    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: replyProposalId!, revision: 1 },
        { orgId, actor: asMfa(owner) },
      ),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });

    // Single human approval with AAL2 MFA by a second eligible approver executes cleanly.
    const singleApprove = await app.execute<Record<string, unknown>>(
      'kernel.proposal.approve',
      { id: replyProposalId!, revision: 1 },
      { orgId, actor: asMfa(secondAdmin) },
    );
    expect(singleApprove).toBeDefined();
  });

  it('preserves cumulative logic authors across partial edits so a prior R2/R3 step author cannot self-approve under P10', async () => {
    // Seed a third and fourth admin so we can test the 3-admin authorship chain plus an independent approver.
    const db = createDb(pools[0] as pg.Pool);
    const thirdAdmin = await upsertIdentity(db, {
      issuer: 'flows-risk-test',
      subject: randomUUID(),
      email: 'admin3@flows-risk.test',
      name: 'Admin Three',
    });
    const fourthAdmin = await upsertIdentity(db, {
      issuer: 'flows-risk-test',
      subject: randomUUID(),
      email: 'admin4@flows-risk.test',
      name: 'Admin Four',
    });
    await admin(async (c) => {
      for (const uid of [thirdAdmin, fourthAdmin]) {
        await c.query(
          `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
           VALUES ($1, $2, 'admin')`,
          [orgId, uid],
        );
      }
    });

    // Admin A (owner) creates the flow with a harmless R0 step.
    const created = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Multi-Author P10 Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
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

    // Admin B (secondAdmin) authors an R2 external-reply step.
    await app.execute(
      'kernel.flow.update',
      {
        flowId: created.id,
        steps: [
          {
            id: 's_reply',
            kind: 'action',
            actionType: 'kernel.conversation.reply_approved',
            config: { conversationId, body: 'Admin B authored reply' },
          },
        ],
      },
      { orgId, actor: asUser(secondAdmin) },
    );

    // Admin C (thirdAdmin) enables the flow and then updates only conditions (retaining Admin B's steps).
    await app.execute('kernel.flow.enable', { flowId: created.id }, { orgId, actor: asUser(thirdAdmin) });
    await app.execute(
      'kernel.flow.update',
      {
        flowId: created.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'deal.amount', op: 'gte', value: '1000000' }],
        },
      },
      { orgId, actor: asUser(thirdAdmin) },
    );

    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: created.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(dispatched.status).toBe('waiting_approval');
    expect(dispatched.proposalsEnqueued).toHaveLength(1);
    const propId = dispatched.proposalsEnqueued[0]!;

    // Admin B (retained R2 step author) MUST still be blocked from approving under P10 four-eyes.
    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: propId, revision: 1 },
        { orgId, actor: asMfa(secondAdmin) },
      ),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });

    // Independent Admin D (fourthAdmin) approves cleanly.
    const approved = await app.execute<Record<string, unknown>>(
      'kernel.proposal.approve',
      { id: propId, revision: 1 },
      { orgId, actor: asMfa(fourthAdmin) },
    );
    expect(approved).toBeDefined();
  });

  it('includes the verified triggering user in flow proposal authors so a triggering admin cannot self-approve under P10', async () => {
    const db = createDb(pools[0] as pg.Pool);
    const triggerAdmin = await upsertIdentity(db, {
      issuer: 'flows-risk-test',
      subject: randomUUID(),
      email: 'trigger-admin@flows-risk.test',
      name: 'Trigger Admin',
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin')`,
        [orgId, triggerAdmin],
      );
    });

    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Trigger Actor P10 Guard Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 's_reply',
            kind: 'action',
            actionType: 'kernel.conversation.reply_approved',
            config: { conversationId, body: 'Thank you for closing the deal' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: flow.id }, { orgId, actor: asUser(owner) });

    // Record a real user-attributed outbox_event caused by triggerAdmin (not the flow author).
    const outboxEventId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.outbox_event (org_id, id, type, payload, actor_type, actor_id)
         VALUES ($1, $2, 'crm.deal.won', $3::jsonb, 'user', $4)`,
        [orgId, outboxEventId, JSON.stringify({ dealId }), triggerAdmin],
      );
    });

    // 1. Dispatch with triggerActorUserId propagated from outbox_claim (worker relay path).
    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: outboxEventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
        triggerActorUserId: triggerAdmin,
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(dispatched.status).toBe('waiting_approval');
    expect(dispatched.proposalsEnqueued).toHaveLength(1);
    const propId = dispatched.proposalsEnqueued[0]!;

    // Verify both the flow author (owner) and the triggering user (triggerAdmin) are in proposal.authors.
    await admin(async (c) => {
      const row = (
        await c.query<{ authors: Array<{ type: string; id?: string }> }>(
          'SELECT authors FROM ludy_kernel.proposal WHERE id = $1',
          [propId],
        )
      ).rows[0]!;
      const userAuthors = row.authors.filter((a) => a.type === 'user').map((a) => a.id);
      expect(userAuthors).toContain(owner);
      expect(userAuthors).toContain(triggerAdmin);
    });

    // Neither the flow author (owner) nor the triggering admin (triggerAdmin) may self-approve.
    await expect(
      app.execute('kernel.proposal.approve', { id: propId, revision: 1 }, { orgId, actor: asMfa(owner) }),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    await expect(
      app.execute('kernel.proposal.approve', { id: propId, revision: 1 }, { orgId, actor: asMfa(triggerAdmin) }),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });

    // Independent secondAdmin approves cleanly.
    const approved = await app.execute<Record<string, unknown>>(
      'kernel.proposal.approve',
      { id: propId, revision: 1 },
      { orgId, actor: asMfa(secondAdmin) },
    );
    expect(approved).toBeDefined();

    // 2. Even without triggerActorUserId in dispatch input, outbox_event.actor_id lookup still enforces P10.
    const outboxEventId2 = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.outbox_event (org_id, id, type, payload, actor_type, actor_id)
         VALUES ($1, $2, 'crm.deal.won', $3::jsonb, 'user', $4)`,
        [orgId, outboxEventId2, JSON.stringify({ dealId }), triggerAdmin],
      );
    });
    const dispatchedDbOnly = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: outboxEventId2,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(dispatchedDbOnly.status).toBe('waiting_approval');
    const propId2 = dispatchedDbOnly.proposalsEnqueued[0]!;
    await expect(
      app.execute('kernel.proposal.approve', { id: propId2, revision: 1 }, { orgId, actor: asMfa(triggerAdmin) }),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
  });

  it('preserves flow author and triggering user in agent proposal authors across flow-created AI tasks (P10 + P07)', async () => {
    const db = createDb(pools[0] as pg.Pool);
    const taskTriggerAdmin = await upsertIdentity(db, {
      issuer: 'flows-risk-test',
      subject: randomUUID(),
      email: 'task-trigger-admin@flows-risk.test',
      name: 'Task Trigger Admin',
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin')`,
        [orgId, taskTriggerAdmin],
      );
    });

    const { agentId, positionId } = await app.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: AGENT_TEMPLATE },
      { actor: asMfa(owner), orgId },
    );

    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Flow To Agent Task P10 Guard',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 's_agent_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Agent follow-up for {{trigger.deal.title}}',
              assigneePositionId: positionId,
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: flow.id }, { orgId, actor: asUser(owner) });

    const outboxEventId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.outbox_event (org_id, id, type, payload, actor_type, actor_id)
         VALUES ($1, $2, 'crm.deal.won', $3::jsonb, 'user', $4)`,
        [orgId, outboxEventId, JSON.stringify({ dealId }), taskTriggerAdmin],
      );
    });

    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: outboxEventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
        triggerActorUserId: taskTriggerAdmin,
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(dispatched.status).toBe('succeeded');

    // Confirm task_before_insert stamped created_by_type = 'system' and created_by_id = NULL on the flow task.
    const { taskId, lastSeenSeq } = await admin(async (c) => {
      const taskRow = (
        await c.query<{ id: string; created_by_type: string; created_by_id: string | null }>(
          `SELECT id, created_by_type, created_by_id
           FROM ludy_kernel.task
           WHERE org_id = $1 AND source_ref ->> 'flowRunId' = $2
           ORDER BY created_at DESC LIMIT 1`,
          [orgId, dispatched.runId],
        )
      ).rows[0]!;
      expect(taskRow.created_by_type).toBe('system');
      expect(taskRow.created_by_id).toBeNull();
      const convRow = (
        await c.query<{ last_seq: number }>(
          'SELECT last_seq FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2',
          [orgId, conversationId],
        )
      ).rows[0]!;
      return { taskId: taskRow.id, lastSeenSeq: convRow.last_seq };
    });

    // The assigned AI agent checks out the flow-created task and proposes a reply.
    const started = await worker.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId },
      { actor: SYSTEM_AGENT, orgId },
    );
    const agentActor: AgentActor = { type: 'agent', agentId, runId: started.runId as string };
    const lease = await worker.execute<{ fence: string }>(
      'kernel.task.checkout',
      { id: taskId },
      { actor: agentActor, orgId },
    );
    await worker.execute(
      'kernel.task.propose',
      {
        id: taskId,
        fence: lease.fence,
        preparer: 'flow_test.prepare_reply',
        input: { conversationId, lastSeenSeq },
      },
      { actor: agentActor, orgId },
    );
    const agentEvId = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.outbox_event
           WHERE org_id = $1 AND type = 'kernel.agent.proposal_requested'
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          [orgId],
        )
      ).rows[0]!.id,
    );
    const createdProp = await worker.execute<{ proposalId: string | null; reason: string | null }>(
      'kernel.agent.proposal.create',
      { eventId: agentEvId },
      { actor: SYSTEM_AGENT, orgId },
    );
    expect(createdProp.reason).toBeNull();
    expect(createdProp.proposalId).toBeTruthy();
    const agentPropId = createdProp.proposalId!;

    // taskChain must recover both flow author (owner) and triggering user (taskTriggerAdmin) while keeping P07.
    await admin(async (c) => {
      const propRow = (
        await c.query<{ authors: Array<{ type: string; id?: string }>; policy_flags: string[] }>(
          'SELECT authors, policy_flags FROM ludy_kernel.proposal WHERE id = $1',
          [agentPropId],
        )
      ).rows[0]!;
      const userAuthors = propRow.authors.filter((a) => a.type === 'user').map((a) => a.id);
      expect(userAuthors).toContain(owner);
      expect(userAuthors).toContain(taskTriggerAdmin);
      expect(propRow.policy_flags).toContain('P07');
    });

    // Neither flow author (owner) nor triggering admin (taskTriggerAdmin) may self-approve the agent's proposal.
    await expect(
      app.execute('kernel.proposal.approve', { id: agentPropId, revision: 1 }, { orgId, actor: asMfa(owner) }),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: agentPropId, revision: 1 },
        { orgId, actor: asMfa(taskTriggerAdmin) },
      ),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });

    // Independent secondAdmin approves cleanly.
    const approved = await app.execute<Record<string, unknown>>(
      'kernel.proposal.approve',
      { id: agentPropId, revision: 1 },
      { orgId, actor: asMfa(secondAdmin) },
    );
    expect(approved).toBeDefined();
  });

  it('evaluates conditions with exact Decimal money arithmetic and blocks prototype pollution in templates', () => {
    const allowlist = {
      'deal.amount': { kind: 'decimal' as const },
      'deal.title': { kind: 'string' as const },
    };

    // Exact decimal money comparison (0.1 + 0.2 style precision edge case).
    expect(
      evaluateFlowConditions(
        {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'deal.amount', op: 'gt', value: '10000000.00' }],
        },
        new Map<string, unknown>([['deal.amount', '10000000.01']]),
        allowlist,
      ),
    ).toBe(true);

    expect(
      evaluateFlowConditions(
        {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'deal.amount', op: 'gt', value: '10000000.01' }],
        },
        new Map<string, unknown>([['deal.amount', '10000000.01']]),
        allowlist,
      ),
    ).toBe(false);

    // JS number operands fail closed on decimal money fields (string decimals only).
    expect(
      evaluateFlowConditions(
        {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'deal.amount', op: 'gt', value: 10000000 }],
        },
        new Map<string, unknown>([['deal.amount', '10000000.01']]),
        allowlist,
      ),
    ).toBe(false);

    // Unknown field fails closed.
    expect(
      evaluateFlowConditions(
        {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'deal.secretField', op: 'is_set' }],
        },
        new Map<string, unknown>([['deal.secretField', 'leak']]),
        allowlist,
      ),
    ).toBe(false);

    // Single-pass template interpolation blocks prototype paths and nested template injection.
    const rendered = interpolateFlowTemplate(
      'A={{trigger.__proto__.polluted}} B={{trigger.constructor.name}} C={{trigger.deal.title}} D={{steps.ai.body}}',
      {
        trigger: new Map<string, unknown>([['deal.title', '{{steps.ai.secret}}']]),
        steps: new Map<string, Map<string, unknown>>([
          [
            'ai',
            new Map<string, unknown>([
              ['body', 'Draft'],
              ['secret', 'LEAKED'],
            ]),
          ],
        ]),
      },
      new Set(['ai']),
      500,
    );
    expect(rendered.text).toBe('A= B= C={{steps.ai.secret}} D=Draft');
    expect(rendered.usedTainted).toBe(true);
  });
});
