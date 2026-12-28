// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for Ludy Flows Slice 2 (#13534, Refs #13365):
//   - Metered AI steps (flows.classify/extract/summarize/draft) with exact ai_step_id linkage and token accounting
//   - Monotonic tainted = true propagation to both approval proposals and auto-created tasks
//   - 4-level kill switches (global, org, module, canonical agent UUID) + AI-off fallback + budget exhaustion stop_run
//   - 4-site approval policy parity (finance.einvoice_draft.create_approved & finance.payment_reminder.send_approved)
//     and batch-eligibility via kernel.proposal.approve_many while preserving SINGLE_APPROVAL_COMMANDS
//   - 12 curated starter templates + 1-click installer + Template #8 duplicate-proposal prevention
//   - Bounded scheduled sweeps (crm.deal.stale) & 90-day retention pruning without breaking proposal provenance
// Self-contained: imports only workspace packages, ./fixtures/** helpers, and the kernel files under test.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  EMPTY_TOOLSET_HASH,
  metered,
  type FlowAiRunner,
  type FlowAiStepRequest,
  type FlowAiStepResult,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type BulkApproveResult,
  type FlowDispatchResult,
} from '@ludy/kernel';
import type { FlowTemplateView, FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { systemMeter } from '../../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../../src/automation-flows-ai-worker.ts';
import {
  runAutomationFlowJob,
  sweepAutomationFlowRetention,
  sweepAutomationFlowSchedules,
  type AutomationFlowRunJob,
} from '../../src/automation-flows-worker.ts';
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
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Slice 2 AI guard, 4-site policies, templates & sweeps (#13534)', () => {
  const dbName = `ludy_test_flows_ai_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let workerDb: ReturnType<typeof createDb>;
  let owner = '';
  let secondAdmin = '';
  let orgId = '';
  let defaultEntityId = '';
  let partyId = '';
  let dealId = '';
  let staleDealId = '';
  let conversationId = '';
  let channelId = '';
  let projectId = '';
  let crmAgentId = '';
  let einvoiceProposalId = '';
  let replyProposalId = '';
  let einvoiceFlowRunId = '';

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
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [
          ...kernelCommands,
          ...crmCommands,
          ...financeCommands,
          ...messengerCommands,
          ...projectsCommands,
          ...signCommands,
        ],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...crmQueries,
          ...financeQueries,
          ...messengerQueries,
          ...projectsQueries,
          ...signQueries,
        ],
      });
      return { rt, db };
    };
    const appBuilt = buildRuntime(appUrl);
    const workerBuilt = buildRuntime(workerUrl);
    app = appBuilt.rt;
    worker = workerBuilt.rt;
    workerDb = workerBuilt.db;

    owner = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-ai-test',
      subject: randomUUID(),
      email: 'owner@flows-ai.test',
      name: 'Owner',
    });
    secondAdmin = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-ai-test',
      subject: randomUUID(),
      email: 'admin2@flows-ai.test',
      name: 'Admin Two',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Flows AI Org'));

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
          `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code, address)
           VALUES ($1, 'organization', 'Cong ty TNHH Minh Phat', '0101234567', '123 Le Loi, Q1, TP.HCM')
           RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;

      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Sales', true, 1) RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;
      const openStageId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Proposal', 'open', 1) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;
      const wonStageId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Won', 'won', 2) RETURNING id`,
          [orgId, pipelineId],
        )
      ).rows[0]!.id;

      dealId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Enterprise Package', '25000000', 'VND', $3, 'a0', $4) RETURNING id`,
          [orgId, partyId, wonStageId, owner],
        )
      ).rows[0]!.id;

      staleDealId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (
             org_id, party_id, title, amount, currency, stage_id, sort_key, created_by, updated_at
           ) VALUES (
             $1, $2, 'Stale Deal Q4', '15000000', 'VND', $3, 'a1', $4, pg_catalog.now() - interval '20 days'
           ) RETURNING id`,
          [orgId, partyId, openStageId, owner],
        )
      ).rows[0]!.id;

      const channelConnId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.channel_connection (
             org_id, provider, external_account_id, display_name, status, connected_by
           ) VALUES ($1, 'zalo_oa', 'oa-ai-1', 'Main OA', 'active', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      conversationId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.conversation (
             org_id, channel_connection_id, kind, external_thread_id, party_id, last_seq,
             last_inbound_at, reply_window_until
           ) VALUES (
             $1, $2, 'direct', 'thread-ai-1', $3, 1,
             pg_catalog.now(), pg_catalog.now() + interval '24 hours'
           ) RETURNING id`,
          [orgId, channelConnId, partyId],
        )
      ).rows[0]!.id;

      channelId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_messenger.channel (org_id, kind, name, is_default, created_by)
           VALUES ($1, 'public', 'General', true, $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_messenger.channel_member (org_id, channel_id, user_id, role, added_by)
         VALUES ($1, $2, $3, 'owner', $3)`,
        [orgId, channelId, owner],
      );

      projectId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, name, owner_user_id, created_by)
           VALUES ($1, 'Client Onboarding', $2, $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      crmAgentId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.agent (org_id, template_key, display_name, status, created_by)
           VALUES ($1, 'crm.scheduler', 'Dy Sales', 'active', $2) RETURNING id`,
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

  it('meters AI steps via flows.*, records exact ai_step_id + tokens, and propagates tainted=true to proposals and tasks', async () => {
    const created = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'AI Draft -> E-Invoice Proposal + Reply Proposal + Task',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'draft_note',
            kind: 'ai',
            actionType: 'ai.draft',
            onAiUnavailable: 'use_deterministic_fallback',
            config: {
              coworkerKey: 'sales',
              language: 'vi',
              fallbackText: 'Fallback draft text',
            },
          },
          {
            id: 'propose_einvoice',
            kind: 'action',
            actionType: 'finance.einvoice_draft.create_approved',
            config: {
              title: 'Draft e-invoice for won deal',
              payload: {
                draftId: null,
                seriesId: null,
                date: '2026-12-28',
                buyer: {
                  kind: 'business',
                  partyId,
                  taxCode: '0101234567',
                  name: 'Cong ty TNHH Minh Phat',
                  address: '123 Le Loi, Q1, TP.HCM',
                  email: null,
                },
                lines: [
                  {
                    description: 'Service fee: {{steps.draft_note.body}}',
                    unit: 'goi',
                    quantity: '1',
                    unitPrice: '25000000',
                    vatRate: '10',
                  },
                ],
                legalEntityId: defaultEntityId,
              },
            },
          },
          {
            id: 'propose_reply',
            kind: 'action',
            actionType: 'kernel.conversation.reply_approved',
            config: {
              title: 'Send thank-you message',
              payload: {
                conversationId,
                body: '{{steps.draft_note.body}}',
              },
            },
          },
          {
            id: 'follow_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Verify won deal draft: {{steps.draft_note.body}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );

    await app.execute<FlowView>('kernel.flow.enable', { flowId: created.id }, { orgId, actor: asUser(owner) });

    const triggerEventId = randomUUID();
    const firstPass = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: created.id,
        triggerEventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(firstPass.status).toBe('waiting_ai');
    expect(firstPass.pendingAiStep).toBeTruthy();
    const firstPending = firstPass.pendingAiStep!;
    expect(firstPending.stepIndex).toBe(0);
    einvoiceFlowRunId = firstPending.runId;

    const mockRunner: FlowAiRunner = {
      executeStep: async (_req: FlowAiStepRequest): Promise<FlowAiStepResult> => {
        const promptHash = createHash('sha256').update('flows-draft-test').digest('hex');
        const out = await metered(
          'flows.draft',
          async () => ({
            output: { subject: 'Cam on', body: 'AI drafted enterprise delivery note.' },
            modelId: 'test-model',
            requestId: 'req-flow-ai-1',
            usage: { inputTokens: 120, outputTokens: 45 },
          }),
          undefined,
          undefined,
          undefined,
          { promptHash, toolsetHash: EMPTY_TOOLSET_HASH },
        );
        return {
          mode: 'ai_executed',
          tainted: true,
          output: out.output,
          tokensIn: 120,
          tokensOut: 45,
          reasonCode: null,
        };
      },
    };

    const aiMeter = systemMeter(worker, { defaultMonthlyBudget: '100' });
    const aiResult = await runAutomationFlowAiJob(
      { runtime: worker, flowAiRunner: mockRunner, aiMeter },
      {
        orgId,
        flowId: created.id,
        runId: firstPending.runId,
        stepIndex: firstPending.stepIndex,
        idempotencyKey: firstPending.idempotencyKey,
        triggerEventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );

    expect(aiResult.resume).toBe(true);
    expect(aiResult.executionMode).toBe('ai_executed');
    expect(aiResult.aiStepId).toBeTruthy();
    expect(aiResult.dispatchJob).toBeTruthy();

    const resumed = await runAutomationFlowJob({ runtime: worker }, aiResult.dispatchJob!);
    expect(resumed.status).toBe('waiting_approval');
    expect(resumed.proposalsEnqueued).toHaveLength(2);
    einvoiceProposalId = resumed.proposalsEnqueued[0]!;
    replyProposalId = resumed.proposalsEnqueued[1]!;

    await admin(async (c) => {
      const aiStep = (
        await c.query<{ id: string; feature: string; input_tokens: number; output_tokens: number }>(
          `SELECT id, feature, input_tokens, output_tokens FROM ludy_kernel.ai_step
           WHERE org_id = $1 AND id = $2`,
          [orgId, aiResult.aiStepId],
        )
      ).rows[0];
      expect(aiStep).toEqual({
        id: aiResult.aiStepId,
        feature: 'flows.draft',
        input_tokens: 120,
        output_tokens: 45,
      });

      const stepRun = (
        await c.query<{ ai_step_id: string | null; execution_mode: string; tainted_output: boolean }>(
          `SELECT ai_step_id, execution_mode, tainted_output FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_index = 0`,
          [orgId, firstPass.runId],
        )
      ).rows[0];
      expect(stepRun).toEqual({
        ai_step_id: aiResult.aiStepId,
        execution_mode: 'ai_executed',
        tainted_output: true,
      });

      const flowRun = (
        await c.query<{ ai_tokens_in: number; ai_tokens_out: number }>(
          `SELECT ai_tokens_in, ai_tokens_out FROM ludy_kernel.automation_flow_run
           WHERE org_id = $1 AND id = $2`,
          [orgId, firstPass.runId],
        )
      ).rows[0];
      expect(flowRun).toEqual({ ai_tokens_in: 120, ai_tokens_out: 45 });

      const proposals = (
        await c.query<{ id: string; command: string; tainted: boolean; source_flow_run_id: string | null }>(
          `SELECT id, command, tainted, source_flow_run_id FROM ludy_kernel.proposal
           WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgId, [einvoiceProposalId, replyProposalId]],
        )
      ).rows;
      expect(proposals).toHaveLength(2);
      for (const p of proposals) {
        expect(p.tainted).toBe(true);
        expect(p.source_flow_run_id).toBe(firstPass.runId);
      }

      const tasks = (
        await c.query<{ title: string; tainted: boolean }>(
          `SELECT title, tainted FROM ludy_kernel.task
           WHERE org_id = $1 AND title LIKE 'Verify won deal draft:%'`,
          [orgId],
        )
      ).rows;
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.tainted).toBe(true);
    });
  });

  it('enforces all 4 kill switch levels (global, org, module, canonical agent UUID), AI-off fallback, and budget stop_run', async () => {
    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Kill Switch Guard Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: {
              coworkerKey: 'sales',
              language: 'vi',
              fallbackText: 'Deterministic summary fallback.',
            },
          },
          {
            id: 'note_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Summary task: {{steps.sum.summary}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: flow.id }, { orgId, actor: asUser(owner) });

    let runnerCalls = 0;
    const countingRunner: FlowAiRunner = {
      executeStep: async (): Promise<FlowAiStepResult> => {
        runnerCalls += 1;
        return {
          mode: 'ai_executed',
          tainted: true,
          output: { summary: 'should not be called' },
          tokensIn: 10,
          tokensOut: 5,
          reasonCode: null,
        };
      },
    };
    const aiMeter = systemMeter(worker, { defaultMonthlyBudget: '100' });

    const runWithKillSwitch = async (
      setup: () => Promise<() => Promise<void>>,
    ) => {
      const cleanup = await setup();
      try {
        const triggerEventId = randomUUID();
        const first = await runAutomationFlowJob(
          { runtime: worker },
          {
            orgId,
            flowId: flow.id,
            triggerEventId,
            triggerEventType: 'crm.deal.won',
            rawPayload: { dealId },
          },
        );
        expect(first.status).toBe('waiting_ai');
        const pending = first.pendingAiStep!;
        const aiRes = await runAutomationFlowAiJob(
          { runtime: worker, flowAiRunner: countingRunner, aiMeter },
          {
            orgId,
            flowId: flow.id,
            runId: pending.runId,
            stepIndex: pending.stepIndex,
            idempotencyKey: pending.idempotencyKey,
            triggerEventId,
            triggerEventType: 'crm.deal.won',
            rawPayload: { dealId },
          },
        );
        expect(aiRes.executionMode).toBe('ai_fallback');
        expect(aiRes.reasonCode).toBe('AI_KILL_SWITCH');
        expect(aiRes.resume).toBe(true);
        const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
        expect(resumed.status).toBe('succeeded');
      } finally {
        await cleanup();
      }
    };

    // Level 1: Global kill switch
    await runWithKillSwitch(async () => {
      await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'invariant test', 'operator')`));
      return async () => {
        await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'release', 'operator')`));
      };
    });

    // Level 2: Org kill switch (table CHECK constraint requires target = '*')
    await runWithKillSwitch(async () => {
      const ksId = await admin(async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
             VALUES ($1, 'org', '*', 'org pause', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
      );
      return async () => {
        await admin((c) =>
          c.query(
            `UPDATE ludy_kernel.kill_switch SET released_at = pg_catalog.now(), released_by = $3
             WHERE org_id = $1 AND id = $2`,
            [orgId, ksId, owner],
          ),
        );
      };
    });

    // Level 3: Module kill switch ('crm')
    await runWithKillSwitch(async () => {
      const ksId = await admin(async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
             VALUES ($1, 'module', 'crm', 'crm pause', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
      );
      return async () => {
        await admin((c) =>
          c.query(
            `UPDATE ludy_kernel.kill_switch SET released_at = pg_catalog.now(), released_by = $3
             WHERE org_id = $1 AND id = $2`,
            [orgId, ksId, owner],
          ),
        );
      };
    });

    // Level 4: Canonical agent UUID kill switch
    await runWithKillSwitch(async () => {
      const ksId = await admin(async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
             VALUES ($1, 'agent', $2, 'agent pause', $3) RETURNING id`,
            [orgId, crmAgentId.toLowerCase(), owner],
          )
        ).rows[0]!.id,
      );
      return async () => {
        await admin((c) =>
          c.query(
            `UPDATE ludy_kernel.kill_switch SET released_at = pg_catalog.now(), released_by = $3
             WHERE org_id = $1 AND id = $2`,
            [orgId, ksId, owner],
          ),
        );
      };
    });

    expect(runnerCalls).toBe(0);

    // AI off (flowAiRunner: null) -> deterministic fallback, untainted
    const aiOffEventId = randomUUID();
    const aiOffFirst = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: flow.id,
        triggerEventId: aiOffEventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    const aiOffPending = aiOffFirst.pendingAiStep!;
    const aiOffRes = await runAutomationFlowAiJob(
      { runtime: worker, flowAiRunner: null, aiMeter },
      {
        orgId,
        flowId: flow.id,
        runId: aiOffPending.runId,
        stepIndex: 0,
        idempotencyKey: aiOffPending.idempotencyKey,
        triggerEventId: aiOffEventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(aiOffRes.executionMode).toBe('ai_fallback');
    expect(aiOffRes.reasonCode).toBe('AI_OFF');
    expect(aiOffRes.resume).toBe(true);
    const aiOffFinal = await runAutomationFlowJob({ runtime: worker }, aiOffRes.dispatchJob!);
    expect(aiOffFinal.status).toBe('succeeded');

    // Budget exhausted with onAiUnavailable = 'stop_run' -> skipped, resume = false
    const stopFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Budget Stop Flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'sum_stop',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'stop_run',
            config: { coworkerKey: 'sales', language: 'vi' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: stopFlow.id }, { orgId, actor: asUser(owner) });

    const budgetEventId = randomUUID();
    const budgetFirst = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: stopFlow.id,
        triggerEventId: budgetEventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    const exhaustedRunner: FlowAiRunner = {
      executeStep: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
    };
    const budgetPending = budgetFirst.pendingAiStep!;
    const budgetRes = await runAutomationFlowAiJob(
      { runtime: worker, flowAiRunner: exhaustedRunner, aiMeter },
      {
        orgId,
        flowId: stopFlow.id,
        runId: budgetPending.runId,
        stepIndex: 0,
        idempotencyKey: budgetPending.idempotencyKey,
        triggerEventId: budgetEventId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(budgetRes.executionMode).toBe('skipped');
    expect(budgetRes.reasonCode).toBe('AI_BUDGET_EXHAUSTED');
    expect(budgetRes.resume).toBe(false);
  });

  it('enforces 4-site approval policy parity and batch-approves einvoice drafts while preserving SINGLE_APPROVAL_COMMANDS', async () => {
    await admin(async (c) => {
      const einvoicePolicy = (
        await c.query<{ roles: string[]; permission: string | null; four_eyes: boolean; ledger: boolean; live: boolean }>(
          `SELECT p.roles, p.permission, p.four_eyes, p.ledger,
                  ludy_kernel.approval_command_live('finance.einvoice_draft.create_approved') AS live
           FROM ludy_kernel.approval_command_policy('finance.einvoice_draft.create_approved') p`,
        )
      ).rows[0];
      expect(einvoicePolicy).toEqual({
        roles: ['owner', 'admin'],
        permission: null,
        four_eyes: true,
        ledger: false,
        live: true,
      });

      const reminderPolicy = (
        await c.query<{ roles: string[]; permission: string | null; four_eyes: boolean; ledger: boolean; live: boolean }>(
          `SELECT p.roles, p.permission, p.four_eyes, p.ledger,
                  ludy_kernel.approval_command_live('finance.payment_reminder.send_approved') AS live
           FROM ludy_kernel.approval_command_policy('finance.payment_reminder.send_approved') p`,
        )
      ).rows[0];
      expect(reminderPolicy).toEqual({
        roles: ['owner', 'admin'],
        permission: null,
        four_eyes: true,
        ledger: false,
        live: true,
      });
    });

    const batch = await app.execute<{ results: BulkApproveResult[] }>(
      'kernel.proposal.approve_many',
      {
        items: [
          { id: einvoiceProposalId, revision: 1 },
          { id: replyProposalId, revision: 1 },
        ],
      },
      { orgId, actor: asMfa(secondAdmin) },
    );

    const einvoiceRes = batch.results.find((r) => r.id === einvoiceProposalId);
    const replyRes = batch.results.find((r) => r.id === replyProposalId);
    expect(einvoiceRes?.outcome).toBe('approved');
    expect(replyRes).toMatchObject({ outcome: 'refused', code: 'BULK_NOT_ALLOWED' });

    await admin(async (c) => {
      const drafts = (
        await c.query<{ state: string; total: string }>(
          `SELECT state, total FROM ludy_finance.einvoice_draft
           WHERE org_id = $1 AND buyer_party_id = $2`,
          [orgId, partyId],
        )
      ).rows;
      expect(drafts).toHaveLength(1);
      expect(drafts[0]!.state).toBe('draft');
    });
  });

  it('lists and 1-click installs all 12 curated starter templates and prevents duplicate proposals on Template #8', async () => {
    const templates = await app.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { orgId, actor: asUser(owner) },
    );
    expect(templates).toHaveLength(12);
    const keys = new Set(templates.map((t) => t.templateKey));
    expect(keys.size).toBe(12);

    const installedByKey = new Map<string, FlowView>();
    for (const tpl of templates) {
      const wantEnabled = tpl.templateKey === 'payment_received_alert_voucher';
      const installed = await app.execute<FlowView>(
        'kernel.flow.install_template',
        {
          templateKey: tpl.templateKey,
          enable: wantEnabled,
          overrides: { channelId, projectId },
        },
        { orgId, actor: asUser(owner) },
      );
      expect(installed.status).toBe(wantEnabled ? 'enabled' : 'draft');
      expect(installed.templateKey).toBe(tpl.templateKey);
      installedByKey.set(tpl.templateKey, installed);
    }

    // Template #8 (payment_received_alert_voucher) is enabled on 1-click install; verify duplicate-proposal prevention.
    const tpl8 = installedByKey.get('payment_received_alert_voucher')!;

    let existingEventId = '';
    let freshEventId = '';
    let intentId = '';
    await admin(async (c) => {
      intentId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent (
           org_id, id, provider, reference_kind, reference_id, party_id, amount, currency, status, legal_entity_id
         ) VALUES (
           $1, $2, 'sandbox', 'invoice', $3, $4, '5000000', 'VND', 'paid', $5
         )`,
        [orgId, intentId, randomUUID(), partyId, defaultEntityId],
      );

      existingEventId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_webhook_event (
           org_id, id, provider, external_tx_id, intent_id, amount, currency, paid_at,
           signature_sha512, raw_payload, processing_status, proposal_id, legal_entity_id
         ) VALUES (
           $1, $2, 'sandbox', 'tx-existing-1', $3, '5000000', 'VND', pg_catalog.now(),
           $4, '{}'::jsonb, 'matched', $5, $6
         )`,
        [orgId, existingEventId, intentId, 'a'.repeat(128), einvoiceProposalId, defaultEntityId],
      );

      freshEventId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_webhook_event (
           org_id, id, provider, external_tx_id, intent_id, amount, currency, paid_at,
           signature_sha512, raw_payload, processing_status, proposal_id, legal_entity_id
         ) VALUES (
           $1, $2, 'sandbox', 'tx-fresh-2', $3, '5000000', 'VND', pg_catalog.now(),
           $4, '{}'::jsonb, 'received', NULL, $5
         )`,
        [orgId, freshEventId, intentId, 'b'.repeat(128), defaultEntityId],
      );
    });

    // Case A: webhook event already has proposal_id -> step 1 skipped (STEP_CONDITION_NOT_MET), 0 duplicate proposals.
    const dupRun = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: tpl8.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.payment_collection.received',
        rawPayload: { eventId: existingEventId, intentId },
      },
    );
    expect(dupRun.status).toBe('succeeded');
    expect(dupRun.proposalsEnqueued).toHaveLength(0);

    await admin(async (c) => {
      const step1 = (
        await c.query<{ status: string; error_code: string | null }>(
          `SELECT status, error_code FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_index = 1`,
          [orgId, dupRun.runId],
        )
      ).rows[0];
      expect(step1).toEqual({ status: 'skipped', error_code: 'STEP_CONDITION_NOT_MET' });
    });

    // Case B: webhook event has proposal_id IS NULL -> step 1 enqueues 1 finance.voucher.record proposal.
    const freshRun = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: tpl8.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.payment_collection.received',
        rawPayload: { eventId: freshEventId, intentId },
      },
    );
    expect(freshRun.status).toBe('waiting_approval');
    expect(freshRun.proposalsEnqueued).toHaveLength(1);
  });

  it('runs bounded scheduled sweeps with idempotent dedupe and 90-day retention without breaking proposal provenance', async () => {
    const staleFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Stale Deal Sweep',
        triggerType: 'schedule',
        triggerEvent: 'crm.deal.stale',
        triggerConfig: { minStaleDays: 14 },
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'stale_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Follow up stale deal {{trigger.deal.id}} ({{trigger.deal.staleDays}}d)',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: staleFlow.id }, { orgId, actor: asUser(owner) });

    const enqueued: AutomationFlowRunJob[] = [];
    const sweep1 = await sweepAutomationFlowSchedules(
      {
        workerDb,
        runtime: worker,
        enqueueRun: async (job) => {
          enqueued.push(job);
        },
      },
      { maxFlows: 50, concurrency: 2, timeBudgetMs: 10_000 },
    );
    expect(sweep1.flowsChecked).toBeGreaterThanOrEqual(1);
    expect(sweep1.candidatesEnqueued).toBe(1);
    expect(sweep1.failures).toBe(0);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.rawPayload.dealId).toBe(staleDealId);

    // Execute the swept candidate once.
    const sweptRun = await runAutomationFlowJob({ runtime: worker }, enqueued[0]!);
    expect(sweptRun.status).toBe('succeeded');

    // Re-running the sweep on the same day must enqueue 0 duplicates.
    const enqueued2: AutomationFlowRunJob[] = [];
    const sweep2 = await sweepAutomationFlowSchedules(
      {
        workerDb,
        runtime: worker,
        enqueueRun: async (job) => {
          enqueued2.push(job);
        },
      },
      { maxFlows: 50, concurrency: 2, timeBudgetMs: 10_000 },
    );
    expect(sweep2.candidatesEnqueued).toBe(0);
    expect(enqueued2).toHaveLength(0);

    // Age the proposal-linked terminal run to 95 days ago and verify 90-day retention prunes the run
    // while leaving ludy_kernel.proposal.source_flow_run_id intact.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow_run
         SET started_at = pg_catalog.now() - interval '95 days',
             updated_at = pg_catalog.now() - interval '95 days',
             finished_at = pg_catalog.now() - interval '95 days'
         WHERE org_id = $1 AND id = $2`,
        [orgId, einvoiceFlowRunId],
      );
    });

    const retention = await sweepAutomationFlowRetention(
      { workerDb },
      { olderThanDays: 90, batchSize: 100, maxBatches: 5 },
    );
    expect(retention.deleted).toBeGreaterThanOrEqual(1);

    await admin(async (c) => {
      const remainingRun = (
        await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.automation_flow_run
           WHERE org_id = $1 AND id = $2`,
          [orgId, einvoiceFlowRunId],
        )
      ).rows[0]!.n;
      expect(remainingRun).toBe(0);

      const keptProposal = (
        await c.query<{ id: string; source_flow_run_id: string | null }>(
          `SELECT id, source_flow_run_id FROM ludy_kernel.proposal
           WHERE org_id = $1 AND id = $2`,
          [orgId, einvoiceProposalId],
        )
      ).rows[0];
      expect(keptProposal).toEqual({
        id: einvoiceProposalId,
        source_flow_run_id: einvoiceFlowRunId,
      });
    });
  });

  it('derives net discounted unit prices on quote-to-einvoice synthesis and refuses promo-discounted quotes', async () => {
    const discountedQuoteId = randomUUID();
    const promoQuoteId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total, currency
         )
         VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', 'BG-DISC-01',
                 now(), 'link', $6, '8000000', '800000', '8800000', 'VND')`,
        [orgId, discountedQuoteId, dealId, partyId, owner, defaultEntityId],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote_line (
           org_id, quote_id, line_no, kind, description, unit, quantity, unit_price,
           discount_percent, vat_rate, amount, vat_amount, optional, selected
         )
         VALUES ($1, $2, 1, 'item', 'Goi dich vu tu van', 'Goi', '1', '10000000',
                 '20', '10', '8000000', '800000', false, true)`,
        [orgId, discountedQuoteId],
      );

      const promoCodeId = randomUUID();
      await c.query(
        `INSERT INTO ludy_crm.promo_code (
           org_id, id, code, name, discount_kind, discount_value, currency, created_by, updated_by
         )
         VALUES ($1, $2, 'PROMO10', 'Test Promo 10', 'fixed', '1000000', 'VND', $3, $3)`,
        [orgId, promoCodeId, owner],
      );

      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount,
           promo_code_id, promo_code, promo_discount_amount, total, currency
         )
         VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', 'BG-PROMO-01',
                 now(), 'link', $6, '10000000', '1000000',
                 $7, 'PROMO10', '1000000', '10000000', 'VND')`,
        [orgId, promoQuoteId, dealId, partyId, owner, defaultEntityId, promoCodeId],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote_line (
           org_id, quote_id, line_no, kind, description, unit, quantity, unit_price,
           discount_percent, vat_rate, amount, vat_amount, optional, selected
         )
         VALUES ($1, $2, 1, 'item', 'Goi dich vu co ma giam gia', 'Goi', '1', '10000000',
                 '0', '10', '10000000', '1000000', false, true)`,
        [orgId, promoQuoteId],
      );
    });

    const quoteFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Discounted quote e-invoice draft flow',
        triggerType: 'event',
        triggerEvent: 'crm.quote.accepted',
        steps: [
          {
            id: 'propose_einvoice',
            kind: 'action',
            actionType: 'finance.einvoice_draft.create_approved',
            config: {
              quoteId: '{{trigger.quote.id}}',
              partyId: '{{trigger.party.id}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: quoteFlow.id }, { orgId, actor: asUser(owner) });

    // Discounted quote line (10M at 20% off) must draft net 8M unitPrice, NOT gross 10M.
    const discountedRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: quoteFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.quote.accepted',
        rawPayload: { quoteId: discountedQuoteId },
        deferAiSteps: true,
      },
      { orgId, actor: { type: 'system', component: 'kernel.flows' } },
    );
    expect(discountedRes.status).toBe('waiting_approval');
    expect(discountedRes.proposalsEnqueued).toHaveLength(1);

    await admin(async (c) => {
      const prop = (
        await c.query<{ payload: { lines?: Array<{ unitPrice?: string; vatRate?: string }> } }>(
          `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
          [orgId, discountedRes.proposalsEnqueued[0]],
        )
      ).rows[0]!;
      expect(prop.payload.lines).toHaveLength(1);
      expect(prop.payload.lines![0]!.unitPrice).toBe('8000000');
      expect(prop.payload.lines![0]!.vatRate).toBe('10');
    });

    // Promo-discounted quote must be refused rather than silently drafting an overstated invoice.
    const promoRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: quoteFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.quote.accepted',
        rawPayload: { quoteId: promoQuoteId },
        deferAiSteps: true,
      },
      { orgId, actor: { type: 'system', component: 'kernel.flows' } },
    );
    expect(promoRes.status).toBe('failed');
    expect(promoRes.reasonCode).toBe('QUOTE_PROMO_DISCOUNT_MANUAL');
    expect(promoRes.proposalsEnqueued).toHaveLength(0);
  });

  it('hydrates overdue opening-balance invoices and preserves book currency label on overdue triggers', async () => {
    const openingEntryId = randomUUID();
    const openingInvoiceId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2025-01-01', 'Opening balance test', 'finance.opening_balance', $3, $4)`,
          [orgId, openingEntryId, randomUUID(), defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '131', '4500000', '0', $3, $4),
                  ($1, $2, 2, '421', '0', '4500000', NULL, $4)`,
          [orgId, openingEntryId, partyId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.opening_invoice (org_id, id, legal_entity_id, entry_id, line_no, invoice_number, issue_date, due_date, amount)
           VALUES ($1, $2, $3, $4, 1, 'OB-2025-001', '2024-12-01', '2025-01-15', '4500000')`,
          [orgId, openingInvoiceId, defaultEntityId, openingEntryId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const overdueFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Opening invoice overdue hydration test',
        triggerType: 'schedule',
        triggerEvent: 'finance.invoice.overdue',
        triggerConfig: { minOverdueDays: 7 },
        steps: [
          {
            id: 'create_reminder_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Overdue {{trigger.invoice.amountDue}} {{trigger.invoice.currency}} ({{trigger.invoice.overdueDays}}d)',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: overdueFlow.id }, { orgId, actor: asUser(owner) });

    const run = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: overdueFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.invoice.overdue',
        rawPayload: {
          invoiceId: openingInvoiceId,
          invoiceSource: 'opening_invoice',
          overdueDays: 45,
          amountDue: '4500000',
          currency: 'VND',
        },
        deferAiSteps: true,
      },
      { orgId, actor: { type: 'system', component: 'kernel.flows' } },
    );
    expect(run.status).toBe('succeeded');

    await admin(async (c) => {
      const taskRow = (
        await c.query<{ title: string }>(
          `SELECT title FROM ludy_kernel.task
           WHERE org_id = $1 AND title LIKE 'Overdue 4500000 VND (45d)%'
           ORDER BY created_at DESC LIMIT 1`,
          [orgId],
        )
      ).rows[0];
      expect(taskRow?.title).toBe('Overdue 4500000 VND (45d)');
    });
  });

  it('preserves deterministic AI fallback outputs for downstream actions on confidential triggers while keeping DB trace redacted', async () => {
    const confidentialEnvId = randomUUID();
    const confidentialFileId = randomUUID();
    const confidentialSha = 'c'.repeat(64);
    const confidentialStorageKey = `org/${orgId}/${confidentialSha}`;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by, generation
         )
         VALUES ($1, $2, $3, $4, 'hr-contract.pdf', 'application/pdf', '1024', 'upload', $5, '1')`,
        [orgId, confidentialFileId, confidentialSha, confidentialStorageKey, owner],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, source_kind, source_file_id, source_storage_key, source_generation, source_sha256, created_by
         )
         VALUES ($1, $2, 'Hop dong lao dong bao mat', 'completed', 'hr_contract', $3, $4, '1', $5, $6)`,
        [orgId, confidentialEnvId, confidentialFileId, confidentialStorageKey, confidentialSha, owner],
      );
    });

    const confFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Confidential envelope AI fallback -> task',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: {
              fallbackText: 'Ho so bao mat da ky xong, vui long luu tru HR',
            },
          },
          {
            id: 'create_hr_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: '{{steps.ai_sum.summary}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: confFlow.id }, { orgId, actor: asUser(owner) });

    const eventId = randomUUID();
    const parked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: confFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: confidentialEnvId, sourceKind: 'hr_contract' },
      },
    );
    expect(parked.status).toBe('waiting_ai');
    expect(parked.pendingAiStep).toBeDefined();

    // AI worker degrades deterministically due to confidential trigger (zero LLM call).
    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: worker,
        flowAiRunner: {
          executeStep: async () => {
            throw new Error('LLM must not be called on confidential trigger');
          },
        },
        aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId,
        flowId: confFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: eventId,
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: confidentialEnvId, sourceKind: 'hr_contract' },
      },
    );
    expect(aiRes.resume).toBe(true);
    expect(aiRes.executionMode).toBe('ai_fallback');
    expect(aiRes.reasonCode).toBe('CONFIDENTIAL_AI_BLOCKED');

    // Resume dispatch must succeed and populate the task title with the deterministic fallback
    // while keeping the persisted step_run.output_summary redacted to { redacted: true }.
    const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
    expect(resumed.status).toBe('succeeded');

    await admin(async (c) => {
      const stepTrace = (
        await c.query<{ output_summary: Record<string, unknown> }>(
          `SELECT output_summary FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_id = 'ai_sum'`,
          [orgId, parked.pendingAiStep!.runId],
        )
      ).rows[0]!;
      expect(stepTrace.output_summary).toEqual({ redacted: true });

      const hrTask = (
        await c.query<{ title: string }>(
          `SELECT title FROM ludy_kernel.task
           WHERE org_id = $1 AND title = 'Ho so bao mat da ky xong, vui long luu tru HR'
           ORDER BY created_at DESC LIMIT 1`,
          [orgId],
        )
      ).rows[0];
      expect(hrTask?.title).toBe('Ho so bao mat da ky xong, vui long luu tru HR');
    });
  });

  it('Template #6 (inbound_triage) preserves an already-assigned conversation owner', async () => {
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'inbound_message_triage_reply',
        name: 'Inbound triage preserve assignee',
        overrides: { assigneeUserId: owner },
        enable: true,
      },
      { orgId, actor: asUser(owner) },
    );

    const assignedConvId = randomUUID();
    await admin(async (c) => {
      const connId = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.channel_connection WHERE org_id = $1 LIMIT 1`,
          [orgId],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.conversation (
           org_id, id, channel_connection_id, kind, external_thread_id, party_id,
           assignee_user_id, last_seq, last_inbound_at, reply_window_until
         ) VALUES (
           $1, $2, $3, 'direct', 'thread-assigned-keep', $4,
           $5, 2, pg_catalog.now(), pg_catalog.now() + interval '24 hours'
         )`,
        [orgId, assignedConvId, connId, partyId, secondAdmin],
      );
    });

    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: installed.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: assignedConvId, provider: 'zalo_oa', text: 'Toi can ho tro' },
        deferAiSteps: false,
      },
      { orgId, actor: { type: 'system', component: 'kernel.flows' } },
    );
    expect(dispatched.status).toBe('waiting_approval');

    await admin(async (c) => {
      const conv = (
        await c.query<{ assignee_user_id: string | null }>(
          `SELECT assignee_user_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`,
          [orgId, assignedConvId],
        )
      ).rows[0]!;
      expect(conv.assignee_user_id).toBe(secondAdmin);
    });
  });

  it('overdue sweep excludes already-reminded customers before LIMIT (> 25 reminded) and keys by oldest invoice ID', async () => {
    const overdueFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Overdue sweep pagination & invoice key',
        triggerType: 'schedule',
        triggerEvent: 'finance.invoice.overdue',
        triggerConfig: { minOverdueDays: 7 },
        steps: [
          {
            id: 'notify_overdue',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Follow up {{trigger.invoice.id}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>('kernel.flow.enable', { flowId: overdueFlow.id }, { orgId, actor: asUser(owner) });

    // Seed 26 higher-balance overdue customers whose runs already exist, plus 1 smaller-balance fresh customer (#27).
    const remindedParties: Array<{ partyId: string; invoiceId: string }> = [];
    const freshPartyId = randomUUID();
    const freshInvoiceId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 27; i += 1) {
          const isFresh = i === 26;
          const pid = isFresh ? freshPartyId : randomUUID();
          const entryId = randomUUID();
          const invId = isFresh ? freshInvoiceId : randomUUID();
          // Higher balances for the 26 already-reminded customers so loadCustomers ranks them first.
          const amount = isFresh ? '100000' : String(5000000 - i * 10000);
          await c.query(
            `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
             VALUES ($1, $2, 'organization', $3, $4)`,
            [orgId, pid, `Overdue Customer ${i + 1}`, `overdue${i + 1}@example.test`],
          );
          await c.query(
            `INSERT INTO ludy_finance.purchase_document (
               org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
               subtotal, vat_amount, total, direction, legal_entity_id
             )
             VALUES ($1, $2, $3, 'C25TAA', $4, '2025-02-01', 'VND', $5, 0, $5, 'sale', $6)`,
            [orgId, invId, pid, `INV-REM-${i + 1}`, amount, defaultEntityId],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, $2, '2025-02-01', $3, 'finance.purchase_document', $4, $5)`,
            [orgId, entryId, `Overdue AR ${i + 1}`, invId, defaultEntityId],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
             VALUES ($1, $2, 1, '131', $3, '0', $4, $5),
                    ($1, $2, 2, '511', '0', $3, NULL, $5)`,
            [orgId, entryId, amount, pid, defaultEntityId],
          );
          if (!isFresh) {
            remindedParties.push({ partyId: pid, invoiceId: invId });
            const compact = (id: string) => id.replace(/-/g, '').toLowerCase();
            const key = `sched:${overdueFlow.id}:od:${compact(pid)}:${compact(defaultEntityId)}:${compact(invId)}:d30`;
            const triggerEvId = randomUUID();
            await c.query(
              `INSERT INTO ludy_kernel.automation_flow_run (
                 org_id, flow_id, flow_version, trigger_event_id, trigger_event_type,
                 idempotency_key, causation_root_event_id, acting_user_id, status, finished_at
               ) VALUES (
                 $1, $2, 1, $3, 'finance.invoice.overdue', $4, $3, $5, 'succeeded', pg_catalog.now()
               )`,
              [orgId, overdueFlow.id, triggerEvId, key, owner],
            );
          }
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // Despite 26 already-reminded customers ranked above #27, schedule_candidates must return fresh #27.
    const batch = await worker.execute<{
      candidates: Array<{
        idempotencyKey: string;
        rawPayload: { partyId?: string; invoiceId?: string };
      }>;
    }>(
      'kernel.flow.schedule_candidates',
      { flowId: overdueFlow.id, limit: 5 },
      { orgId, actor: { type: 'system', component: 'kernel.flows' } },
    );
    const freshHit = batch.candidates.find((c) => c.rawPayload.partyId === freshPartyId);
    expect(freshHit).toBeDefined();
    expect(freshHit!.rawPayload.invoiceId).toBe(freshInvoiceId);
    const compact = (id: string) => id.replace(/-/g, '').toLowerCase();
    expect(freshHit!.idempotencyKey).toBe(
      `sched:${overdueFlow.id}:od:${compact(freshPartyId)}:${compact(defaultEntityId)}:${compact(freshInvoiceId)}:d30`,
    );
    expect(freshHit!.idempotencyKey.length).toBeLessThanOrEqual(160);
    for (const reminded of remindedParties) {
      expect(batch.candidates.some((c) => c.rawPayload.partyId === reminded.partyId)).toBe(false);
    }
  });
});
