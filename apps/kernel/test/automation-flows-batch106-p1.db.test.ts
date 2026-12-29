// SPDX-License-Identifier: AGPL-3.0-only
// Regression DB tests for the 6 Batch 106 pre-promotion P1 blockers (#13631):
//   1. AI opt-out enforcement: conversation_setting.auto_draft = false skips reading message body and never invokes LLM
//   2. Private project & private meeting channel-leak refusal + no public-channel auto-bind in flowInstallTemplate
//   3. Four-eyes approval recipient email pinning (expectedRecipientEmail) & fail-closed rejection on email change
//   4. Concurrent automation-flow-ai single-claim dedup (exactly 1 LLM invocation & spend) + expired claim reclaim
//   5. Multi-invoice overdue candidate returns oldest.amountDue (not customer total or full invoice total)
//   6. Foreign-currency sales invoice aligns invoice.currency with book currency (VND) matching numeric amount
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EMPTY_TOOLSET_HASH,
  metered,
  type FlowAiRunner,
  type FlowAiStepRequest,
  type FlowAiStepResult,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
} from '@ludy/kernel';
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { systemMeter } from '../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../src/automation-flows-ai-worker.ts';
import { runAutomationFlowJob } from '../src/automation-flows-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Batch 106 Ludy Flows & Finance Payment Reminders P1 blockers (#13631)', () => {
  const dbName = `ludy_test_batch106_p1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let secondAdmin = '';
  let regularMember = '';
  let orgId = '';
  let defaultEntityId = '';
  let channelConnId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const SYSTEM_FLOW = { type: 'system' as const, component: 'kernel.flows' };
  const SYSTEM_AI = { type: 'system' as const, component: 'kernel.flows.ai' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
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
      const pool = createPool({ connectionString: url, max: 6 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [
          ...kernelCommands,
          ...crmCommands,
          ...financeCommands,
          ...meetingsCommands,
          ...messengerCommands,
          ...projectsCommands,
          ...signCommands,
        ],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...crmQueries,
          ...financeQueries,
          ...meetingsQueries,
          ...messengerQueries,
          ...projectsQueries,
          ...signQueries,
        ],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    owner = await upsertIdentity(appBuilt.db, {
      issuer: 'batch106-p1-test',
      subject: randomUUID(),
      email: 'owner@batch106.test',
      name: 'Owner',
    });
    secondAdmin = await upsertIdentity(appBuilt.db, {
      issuer: 'batch106-p1-test',
      subject: randomUUID(),
      email: 'admin2@batch106.test',
      name: 'Admin Two',
    });
    regularMember = await upsertIdentity(appBuilt.db, {
      issuer: 'batch106-p1-test',
      subject: randomUUID(),
      email: 'member@batch106.test',
      name: 'Regular Member',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Batch 106 P1 Org'));

    await admin(async (c) => {
      defaultEntityId = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgId],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
        [orgId, secondAdmin, regularMember],
      );

      channelConnId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.channel_connection (
             org_id, provider, external_account_id, display_name, status, connected_by
           ) VALUES ($1, 'zalo_oa', 'oa-b106', 'Main OA', 'active', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;

      // Entitle sales & finance coworkers so AI tests exercise the real AI gate rather than COWORKER_NOT_ENTITLED.
      await c.query(
        `INSERT INTO ludy_kernel.org_coworker_entitlement (
           org_id, coworker_key, status, billing_entitled, billing_disabled, updated_by
         ) VALUES
           ($1, 'sales', 'active', true, false, $2),
           ($1, 'finance', 'active', true, false, $2)`,
        [orgId, owner],
      );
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

  it('P1 #1: enforces conversation_setting.auto_draft = false in flowAiPreflight without reading message body or calling LLM', async () => {
    const convId = randomUUID();
    const msgId = randomUUID();
    const customerPartyId = randomUUID();
    const secretCustomerText = 'SECRET_CUSTOMER_BODY_NEVER_SEND_TO_LLM_13631';

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'organization', 'AutoDraft Customer', 'autodraft@example.test')`,
        [orgId, customerPartyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (
           org_id, id, channel_connection_id, kind, external_thread_id, party_id,
           last_seq, last_inbound_at, reply_window_until
         ) VALUES (
           $1, $2, $3, 'direct', 'thread-autodraft-13631', $4,
           1, pg_catalog.now(), pg_catalog.now() + interval '24 hours'
         )`,
        [orgId, convId, channelConnId, customerPartyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message (
           org_id, id, conversation_id, channel_connection_id, kind, seq, direction,
           sent_at, received_at, author_kind, body, tainted
         ) VALUES (
           $1, $2, $3, $4, 'direct', 1, 'in',
           pg_catalog.now(), pg_catalog.now(), 'contact', $5, true
         )`,
        [orgId, msgId, convId, channelConnId, secretCustomerText],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft, set_by)
         VALUES ($1, false, $2)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [orgId, owner],
      );
    });

    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Inbound AI opt-out test',
        triggerType: 'event',
        triggerEvent: 'kernel.conversation.inbound_recorded',
        steps: [
          {
            id: 'ai_draft',
            kind: 'ai',
            actionType: 'ai.draft',
            onAiUnavailable: 'use_deterministic_fallback',
            config: {
              coworkerKey: 'sales',
              purpose: 'inbound_reply',
              fallbackBody: 'Deterministic fallback reply',
            },
          },
          {
            id: 'propose_reply',
            kind: 'action',
            actionType: 'kernel.conversation.reply_approved',
            config: {
              conversationId: '{{trigger.conversation.id}}',
              body: '{{steps.ai_draft.body}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: flow.id }, { orgId, actor: asUser(owner) });

    // 1a. Verify preflight itself strips sourceText (never reads body) while keeping sourceMessageSeq.
    const ev1 = randomUUID();
    const parked1 = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: flow.id,
        triggerEventId: ev1,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(parked1.status).toBe('waiting_ai');

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: parked1.pendingAiStep!.runId,
        stepIndex: parked1.pendingAiStep!.stepIndex,
        rawPayload: { conversationId: convId, messageId: msgId },
      },
      { orgId, actor: SYSTEM_AI },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed) {
      expect(preflight.autoDraftBlocked).toBe(true);
      expect(preflight.request.sourceText).toBe('');
      expect(preflight.sourceMessageSeq).toBe(1);
    }

    // 1b. Verify full AI worker degrades cleanly with AUTO_DRAFT_OFF and makes zero LLM calls.
    const ev2 = randomUUID();
    const parked2 = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: flow.id,
        triggerEventId: ev2,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(parked2.status).toBe('waiting_ai');

    let llmCalls = 0;
    let seenSourceText = '';
    const spyRunner: FlowAiRunner = {
      executeStep: async (req: FlowAiStepRequest): Promise<FlowAiStepResult> => {
        llmCalls += 1;
        seenSourceText = req.sourceText;
        const promptHash = createHash('sha256').update('autodraft-test').digest('hex');
        const out = await metered(
          'flows.draft',
          async () => ({
            output: { subject: null, body: 'AI drafted reply' },
            modelId: 'test-model',
            requestId: `req-${llmCalls}`,
            usage: { inputTokens: 20, outputTokens: 10 },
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
          tokensIn: 20,
          tokensOut: 10,
          reasonCode: null,
        };
      },
    };

    const aiMeter = systemMeter(worker, { defaultMonthlyBudget: '100' });
    const aiResOff = await runAutomationFlowAiJob(
      { runtime: worker, flowAiRunner: spyRunner, aiMeter },
      {
        orgId,
        flowId: flow.id,
        runId: parked2.pendingAiStep!.runId,
        stepIndex: parked2.pendingAiStep!.stepIndex,
        idempotencyKey: parked2.pendingAiStep!.idempotencyKey,
        triggerEventId: ev2,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(llmCalls).toBe(0);
    expect(aiResOff.resume).toBe(true);
    expect(aiResOff.executionMode).toBe('ai_fallback');
    expect(aiResOff.reasonCode).toBe('AUTO_DRAFT_OFF');
    expect(aiResOff.aiStepId).toBeNull();

    // 1c. Re-enabling auto_draft restores LLM execution with the customer message text.
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1`, [orgId]);
    });
    const ev3 = randomUUID();
    const parked3 = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: flow.id,
        triggerEventId: ev3,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    const aiResOn = await runAutomationFlowAiJob(
      { runtime: worker, flowAiRunner: spyRunner, aiMeter },
      {
        orgId,
        flowId: flow.id,
        runId: parked3.pendingAiStep!.runId,
        stepIndex: parked3.pendingAiStep!.stepIndex,
        idempotencyKey: parked3.pendingAiStep!.idempotencyKey,
        triggerEventId: ev3,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(llmCalls).toBe(1);
    expect(seenSourceText).toBe(secretCustomerText);
    expect(aiResOn.executionMode).toBe('ai_executed');
  });

  it('P1 #2: prevents auto-binding private-source templates to public channels and refuses private project/meeting leaks at runtime', async () => {
    const publicChannelId = randomUUID();
    const authorizedPrivateChannelId = randomUUID();
    const leakyPrivateChannelId = randomUUID();
    const privateProjectId = randomUUID();
    const orgProjectId = randomUUID();
    const privateMeetingId = randomUUID();
    const orgMeetingId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_messenger.channel (org_id, id, kind, name, is_default, created_by)
         VALUES
           ($1, $2, 'public', 'General Public', true, $5),
           ($1, $3, 'private', 'Exec Private Only', false, $5),
           ($1, $4, 'private', 'Mixed Private With Member', false, $5)`,
        [orgId, publicChannelId, authorizedPrivateChannelId, leakyPrivateChannelId, owner],
      );
      await c.query(
        `INSERT INTO ludy_messenger.channel_member (org_id, channel_id, user_id, role, added_by)
         VALUES
           ($1, $2, $5, 'owner', $5),
           ($1, $3, $5, 'owner', $5),
           ($1, $4, $5, 'owner', $5),
           ($1, $4, $6, 'member', $5)`,
        [orgId, publicChannelId, authorizedPrivateChannelId, leakyPrivateChannelId, owner, regularMember],
      );
      await c.query(
        `INSERT INTO ludy_projects.project (
           org_id, id, name, visibility, owner_user_id, created_by, budget_amount, budget_currency, cost_alert_tier
         ) VALUES
           ($1, $2, 'Confidential M&A Project', 'private', $4, $4, '1000000', 'VND', 'warning_80'),
           ($1, $3, 'Public Delivery Project', 'org', $4, $4, '1000000', 'VND', 'warning_80')`,
        [orgId, privateProjectId, orgProjectId, owner],
      );
      await c.query(
        `INSERT INTO ludy_meetings.meeting (
           org_id, id, title, language, started_at, recorder_user_id, visibility, status,
           consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version,
           audio_retention_date, text_retention_date
         ) VALUES
           ($1, $2, 'Secret Exec Meeting', 'vi', pg_catalog.now(), $4, 'attendees', 'ready',
            'told_at_start', $4, pg_catalog.now(), '1.0', current_date + 30, current_date + 365),
           ($1, $3, 'Org All-Hands', 'vi', pg_catalog.now(), $4, 'org', 'ready',
            'told_at_start', $4, pg_catalog.now(), '1.0', current_date + 30, current_date + 365)`,
        [orgId, privateMeetingId, orgMeetingId, owner],
      );
    });

    // 2a. Private-source templates MUST NOT auto-bind to the public default channel (stay draft with no channelId).
    const installedBudget = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'project_budget_80pct_alert', enable: true },
      { orgId, actor: asUser(owner) },
    );
    expect(installedBudget.status).toBe('draft');
    const budgetPostStep = installedBudget.steps.find((s) => s.actionType === 'messenger.message.system_post');
    expect(budgetPostStep?.config.channelId).toBeUndefined();

    const installedMeeting = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'meeting_minutes_followup_tasks', enable: true },
      { orgId, actor: asUser(owner) },
    );
    expect(installedMeeting.status).toBe('draft');
    const meetingPostStep = installedMeeting.steps.find((s) => s.actionType === 'messenger.message.system_post');
    expect(meetingPostStep?.config.channelId).toBeUndefined();
    const meetingTaskStep = installedMeeting.steps.find((s) => s.actionType === 'projects.flow.create_task');
    expect(meetingTaskStep?.config.projectId).toBeUndefined();

    // 2b. Runtime guard on projects.budget.threshold_crossed -> public vs leaky private vs authorized private channel.
    const makeBudgetFlow = async (name: string, targetChannelId: string): Promise<string> => {
      const f = await app.execute<FlowView>(
        'kernel.flow.create',
        {
          name,
          triggerType: 'event',
          triggerEvent: 'projects.budget.threshold_crossed',
          steps: [
            {
              id: 'post_budget',
              kind: 'action',
              actionType: 'messenger.message.system_post',
              config: {
                channelId: targetChannelId,
                body: 'Budget alert {{trigger.budget.projectId}} {{trigger.budget.usedPercent}}%',
              },
            },
          ],
        },
        { orgId, actor: asUser(owner) },
      );
      await app.execute('kernel.flow.enable', { flowId: f.id }, { orgId, actor: asUser(owner) });
      return f.id;
    };

    const budgetPublicFlowId = await makeBudgetFlow('Budget -> Public', publicChannelId);
    const budgetLeakyFlowId = await makeBudgetFlow('Budget -> Leaky Private', leakyPrivateChannelId);
    const budgetAuthFlowId = await makeBudgetFlow('Budget -> Auth Private', authorizedPrivateChannelId);

    const privToPublic = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: budgetPublicFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'projects.budget.threshold_crossed',
        rawPayload: { projectId: privateProjectId, usedPercent: 90 },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(privToPublic.status).toBe('failed');
    expect(privToPublic.reasonCode).toBe('PRIVATE_SOURCE_CHANNEL_LEAK');

    const privToLeaky = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: budgetLeakyFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'projects.budget.threshold_crossed',
        rawPayload: { projectId: privateProjectId, usedPercent: 90 },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(privToLeaky.status).toBe('failed');
    expect(privToLeaky.reasonCode).toBe('PRIVATE_SOURCE_CHANNEL_LEAK');

    const privToAuth = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: budgetAuthFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'projects.budget.threshold_crossed',
        rawPayload: { projectId: privateProjectId, usedPercent: 90 },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(privToAuth.status).toBe('succeeded');

    const orgToPublic = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: budgetPublicFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'projects.budget.threshold_crossed',
        rawPayload: { projectId: orgProjectId, usedPercent: 85 },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(orgToPublic.status).toBe('succeeded');

    // 2c. Runtime guard on meetings.minutes.published -> public vs leaky private vs authorized private channel.
    const makeMeetingFlow = async (name: string, targetChannelId: string): Promise<string> => {
      const f = await app.execute<FlowView>(
        'kernel.flow.create',
        {
          name,
          triggerType: 'event',
          triggerEvent: 'meetings.minutes.published',
          steps: [
            {
              id: 'post_meeting',
              kind: 'action',
              actionType: 'messenger.message.system_post',
              config: {
                channelId: targetChannelId,
                body: 'Meeting {{trigger.meeting.id}} ({{trigger.meeting.actionItemCount}} items)',
              },
            },
          ],
        },
        { orgId, actor: asUser(owner) },
      );
      await app.execute('kernel.flow.enable', { flowId: f.id }, { orgId, actor: asUser(owner) });
      return f.id;
    };

    const meetingPublicFlowId = await makeMeetingFlow('Meeting -> Public', publicChannelId);
    const meetingLeakyFlowId = await makeMeetingFlow('Meeting -> Leaky Private', leakyPrivateChannelId);
    const meetingAuthFlowId = await makeMeetingFlow('Meeting -> Auth Private', authorizedPrivateChannelId);

    const privMeetingPublic = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingPublicFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: privateMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(privMeetingPublic.status).toBe('failed');
    expect(privMeetingPublic.reasonCode).toBe('PRIVATE_SOURCE_CHANNEL_LEAK');

    const privMeetingLeaky = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingLeakyFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: privateMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(privMeetingLeaky.status).toBe('failed');
    expect(privMeetingLeaky.reasonCode).toBe('PRIVATE_SOURCE_CHANNEL_LEAK');

    const privMeetingAuth = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingAuthFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: privateMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(privMeetingAuth.status).toBe('succeeded');

    const orgMeetingPublic = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingPublicFlowId,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: orgMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(orgMeetingPublic.status).toBe('succeeded');

    await admin(async (c) => {
      const leakedMsgs = await c.query<{ body: string }>(
        `SELECT body FROM ludy_messenger.message
         WHERE org_id = $1 AND channel_id IN ($2, $3)
           AND (body LIKE $4 OR body LIKE $5)`,
        [orgId, publicChannelId, leakyPrivateChannelId, `%${privateProjectId}%`, `%${privateMeetingId}%`],
      );
      expect(leakedMsgs.rows).toHaveLength(0);

      // Privacy refusals must NOT increment consecutive_fails (avoid pausing valid org-visible alerts).
      const fails = await c.query<{ consecutive_fails: number }>(
        `SELECT consecutive_fails FROM ludy_kernel.automation_flow WHERE org_id = $1 AND id = $2`,
        [orgId, budgetPublicFlowId],
      );
      expect(fails.rows[0]!.consecutive_fails).toBe(0);
    });

    // 2d. Non-Messenger leakage guards: private meeting cannot create tasks in an org-wide project or standalone org task.
    const meetingToOrgProjectFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Private meeting -> org project leak guard',
        triggerType: 'event',
        triggerEvent: 'meetings.minutes.published',
        steps: [
          {
            id: 'create_task_org_proj',
            kind: 'action',
            actionType: 'projects.flow.create_task',
            config: {
              projectId: orgProjectId,
              title: 'Leaked meeting {{trigger.meeting.id}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: meetingToOrgProjectFlow.id }, { orgId, actor: asUser(owner) });
    const projLeak = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingToOrgProjectFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: privateMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(projLeak.status).toBe('failed');
    expect(projLeak.reasonCode).toBe('PRIVATE_SOURCE_PROJECT_LEAK');

    const meetingToStandaloneTaskFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Private meeting -> standalone task leak guard',
        triggerType: 'event',
        triggerEvent: 'meetings.minutes.published',
        steps: [
          {
            id: 'create_standalone_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Leaked standalone {{trigger.meeting.id}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: meetingToStandaloneTaskFlow.id },
      { orgId, actor: asUser(owner) },
    );
    const taskLeak = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: meetingToStandaloneTaskFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'meetings.minutes.published',
        rawPayload: { meetingId: privateMeetingId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(taskLeak.status).toBe('failed');
    expect(taskLeak.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');

    // Private project cannot leak budget metrics into an arbitrary conversation note either.
    const noteConvId = randomUUID();
    const notePartyId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'organization', 'Note Guard Customer')`,
        [orgId, notePartyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (
           org_id, id, channel_connection_id, kind, external_thread_id, party_id, last_seq
         ) VALUES ($1, $2, $3, 'direct', 'thread-note-guard', $4, 1)`,
        [orgId, noteConvId, channelConnId, notePartyId],
      );
    });
    const budgetToConvNoteFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Private project -> conversation note leak guard',
        triggerType: 'event',
        triggerEvent: 'projects.budget.threshold_crossed',
        steps: [
          {
            id: 'add_conv_note',
            kind: 'action',
            actionType: 'kernel.flow.add_conversation_note',
            config: {
              conversationId: noteConvId,
              body: 'Private budget {{trigger.budget.projectId}} {{trigger.budget.usedPercent}}%',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: budgetToConvNoteFlow.id },
      { orgId, actor: asUser(owner) },
    );
    const noteLeak = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: budgetToConvNoteFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'projects.budget.threshold_crossed',
        rawPayload: { projectId: privateProjectId, usedPercent: 92 },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(noteLeak.status).toBe('failed');
    expect(noteLeak.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');
  });

  it('P1 #3: pins expectedRecipientEmail on payment reminder proposals, warns in inbox, and rejects fail-closed on email mutation', async () => {
    const custId = randomUUID();
    const invId = randomUUID();
    const entryId = randomUUID();
    const originalEmail = 'ap-original@minhphat.example.test';
    const mutatedEmail = 'attacker-redirect@evil.example.test';

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
           VALUES ($1, $2, 'organization', 'Cong ty Pin Email', $3)`,
          [orgId, custId, originalEmail],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES ($1, $2, $3, 'C26TAA', 'INV-PIN-01', '2025-01-15', 'VND', '1500000', '0', '1500000', 'sale', $4)`,
          [orgId, invId, custId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2, '2025-01-15', 'Overdue PIN AR', 'finance.purchase_document', $3, $4)`,
          [orgId, entryId, invId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '131', '1500000', '0', $3, $4),
             ($1, $2, 2, '511', '0', '1500000', NULL, $4)`,
          [orgId, entryId, custId, defaultEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const reminderFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Overdue reminder email pin flow',
        triggerType: 'schedule',
        triggerEvent: 'finance.invoice.overdue',
        steps: [
          {
            id: 'propose_reminder',
            kind: 'action',
            actionType: 'finance.payment_reminder.send_approved',
            config: {
              title: 'Nhac thanh toan hoa don qua han',
              payload: {
                partyId: '{{trigger.party.id}}',
                legalEntityId: '{{trigger.invoice.legalEntityId}}',
                stage: 'overdue',
              },
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: reminderFlow.id }, { orgId, actor: asUser(owner) });

    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: reminderFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.invoice.overdue',
        rawPayload: { invoiceId: invId, partyId: custId, legalEntityId: defaultEntityId },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(dispatched.status).toBe('waiting_approval');
    expect(dispatched.proposalsEnqueued).toHaveLength(1);
    const proposalId = dispatched.proposalsEnqueued[0]!;

    // Stored proposal payload pins expectedRecipientEmail and inbox displays it without mismatch.
    await admin(async (c) => {
      const row = (
        await c.query<{ payload: { expectedRecipientEmail?: string } }>(
          `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
          [orgId, proposalId],
        )
      ).rows[0]!;
      expect(row.payload.expectedRecipientEmail).toBe(originalEmail);
    });

    const inboxBefore = await app.query<{
      engage: {
        about: Array<{ label: string; value: string }>;
        fields: Array<{ key: string; value: string }>;
      } | null;
    }>('kernel.inbox.get', { id: proposalId }, { orgId, actor: asUser(secondAdmin) });
    expect(
      inboxBefore.engage?.fields.some(
        (f) => f.key === 'expectedRecipientEmail' && f.value === originalEmail,
      ),
    ).toBe(true);
    expect(inboxBefore.engage?.about.some((a) => a.label === 'recipientMismatch')).toBe(false);

    // Mutate customer email before approval -> inbox flags recipientMismatch AND approval fails closed (409).
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.party SET email = $3 WHERE org_id = $1 AND id = $2`, [
        orgId,
        custId,
        mutatedEmail,
      ]);
    });

    const inboxMismatch = await app.query<{
      engage: { about: Array<{ label: string; value: string }> } | null;
    }>('kernel.inbox.get', { id: proposalId }, { orgId, actor: asUser(secondAdmin) });
    expect(
      inboxMismatch.engage?.about.some((a) => a.label === 'recipientMismatch' && a.value === 'yes'),
    ).toBe(true);

    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: proposalId, revision: 1 },
        { orgId, actor: asMfa(secondAdmin) },
      ),
    ).rejects.toMatchObject({
      code: 'REMINDER_RECIPIENT_CHANGED',
      status: 409,
    });

    await admin(async (c) => {
      const logs = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_finance.payment_reminder_log WHERE org_id = $1 AND party_id = $2`,
        [orgId, custId],
      );
      expect(logs.rows[0]!.n).toBe(0);
    });

    // Restoring original customer email lets approval succeed and queues mail to originalEmail.
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.party SET email = $3 WHERE org_id = $1 AND id = $2`, [
        orgId,
        custId,
        originalEmail,
      ]);
    });

    await app.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: 1 },
      { orgId, actor: asMfa(secondAdmin) },
    );

    await admin(async (c) => {
      const mails = await c.query<{ to_address: string }>(
        `SELECT to_address FROM ludy_kernel.mail_message WHERE org_id = $1 AND source_id = $2`,
        [orgId, custId],
      );
      expect(mails.rows).toHaveLength(1);
      expect(mails.rows[0]!.to_address).toBe(originalEmail);
    });
  });

  it('P1 #4: deduplicates concurrent automation-flow-ai executions via atomic DB claim and allows expired claim reclaim', async () => {
    const dealPartyId = randomUUID();
    const pipelineId = randomUUID();
    const wonStageId = randomUUID();
    const dealId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'organization', 'Dedup AI Customer')`,
        [orgId, dealPartyId],
      );
      await c.query(
        `INSERT INTO ludy_crm.pipeline (org_id, id, name, is_default, position)
         VALUES ($1, $2, 'Dedup Pipe', false, 50)`,
        [orgId, pipelineId],
      );
      await c.query(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, pipeline_id, name, kind, position)
         VALUES ($1, $2, $3, 'Won', 'won', 1)`,
        [orgId, wonStageId, pipelineId],
      );
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, currency, stage_id, sort_key, created_by)
         VALUES ($1, $2, $3, 'Dedup AI Deal', '5000000', 'VND', $4, 'd0', $5)`,
        [orgId, dealId, dealPartyId, wonStageId, owner],
      );
    });

    const aiFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Concurrent AI dedup flow',
        triggerType: 'event',
        triggerEvent: 'crm.deal.won',
        steps: [
          {
            id: 'ai_step',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { coworkerKey: 'sales', language: 'vi' },
          },
          {
            id: 'notify_after',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: aiFlow.id }, { orgId, actor: asUser(owner) });

    const evId = randomUUID();
    const parked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: aiFlow.id,
        triggerEventId: evId,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(parked.status).toBe('waiting_ai');
    const pending = parked.pendingAiStep!;

    let llmCalls = 0;
    const slowRunner: FlowAiRunner = {
      executeStep: async (): Promise<FlowAiStepResult> => {
        llmCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 120));
        const promptHash = createHash('sha256').update(`dedup-${llmCalls}`).digest('hex');
        const out = await metered(
          'flows.summarize',
          async () => ({
            output: { summary: 'Deal summary once', keyPoints: ['won'] },
            modelId: 'test-model',
            requestId: `req-dedup-${llmCalls}`,
            usage: { inputTokens: 80, outputTokens: 25 },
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
          tokensIn: 80,
          tokensOut: 25,
          reasonCode: null,
        };
      },
    };

    const aiMeter = systemMeter(worker, { defaultMonthlyBudget: '100' });
    const aiJob = {
      orgId,
      flowId: aiFlow.id,
      runId: pending.runId,
      stepIndex: pending.stepIndex,
      idempotencyKey: pending.idempotencyKey,
      triggerEventId: evId,
      triggerEventType: 'crm.deal.won' as const,
      rawPayload: { dealId },
    };

    const [r1, r2] = await Promise.all([
      runAutomationFlowAiJob({ runtime: worker, flowAiRunner: slowRunner, aiMeter }, aiJob),
      runAutomationFlowAiJob({ runtime: worker, flowAiRunner: slowRunner, aiMeter }, aiJob),
    ]);

    expect(llmCalls).toBe(1);
    const resumed = [r1, r2].filter((r) => r.resume);
    const skipped = [r1, r2].filter((r) => !r.resume);
    expect(resumed).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reasonCode).toBe('AI_STEP_CLAIM_ACTIVE');

    // Verify duplicate flowDispatch does NOT re-emit pendingAiStep while a claim is active,
    // and expired claims (> 120s) can be cleanly reclaimed.
    const ev2 = randomUUID();
    const parked2 = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: aiFlow.id,
        triggerEventId: ev2,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(parked2.status).toBe('waiting_ai');
    const claim1 = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      { runId: parked2.pendingAiStep!.runId, stepIndex: 0, rawPayload: { dealId } },
      { orgId, actor: SYSTEM_AI },
    );
    expect(claim1.proceed).toBe(true);

    const dupDispatch = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: aiFlow.id,
        triggerEventId: ev2,
        triggerEventType: 'crm.deal.won',
        rawPayload: { dealId },
      },
    );
    expect(dupDispatch.status).toBe('waiting_ai');
    expect(dupDispatch.pendingAiStep).toBeUndefined();

    // Age claim past LEASE_SECONDS -> reclaim succeeds and stale owner cannot overwrite newer claim.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow_step_run
         SET started_at = pg_catalog.now() - interval '180 seconds'
         WHERE org_id = $1 AND run_id = $2 AND step_index = 0`,
        [orgId, parked2.pendingAiStep!.runId],
      );
    });
    const reclaim = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      { runId: parked2.pendingAiStep!.runId, stepIndex: 0, rawPayload: { dealId } },
      { orgId, actor: SYSTEM_AI },
    );
    expect(reclaim.proceed).toBe(true);
    if (claim1.proceed && reclaim.proceed) {
      expect(reclaim.claimStartedAt).not.toBe(claim1.claimStartedAt);
      const staleCommit = await worker.execute<{ resume: boolean }>(
        'kernel.flow.record_ai_step',
        {
          runId: parked2.pendingAiStep!.runId,
          stepIndex: 0,
          executionMode: 'ai_executed',
          status: 'succeeded',
          taintedOutput: true,
          outputSummary: { summary: 'Stale worker result' },
          tokensIn: 10,
          tokensOut: 5,
          claimStartedAt: claim1.claimStartedAt,
        },
        { orgId, actor: SYSTEM_AI },
      );
      expect(staleCommit.resume).toBe(false);

      const freshCommit = await worker.execute<{ resume: boolean }>(
        'kernel.flow.record_ai_step',
        {
          runId: parked2.pendingAiStep!.runId,
          stepIndex: 0,
          executionMode: 'ai_executed',
          status: 'succeeded',
          taintedOutput: true,
          outputSummary: { summary: 'Fresh reclaimed result' },
          tokensIn: 15,
          tokensOut: 8,
          claimStartedAt: reclaim.claimStartedAt,
        },
        { orgId, actor: SYSTEM_AI },
      );
      expect(freshCommit.resume).toBe(true);
    }
  });

  it('P1 #5 & #6: pairs oldest invoice amountDue on multi-invoice customers and aligns foreign invoice currency with book currency', async () => {
    const multiCustId = randomUUID();
    const oldInvId = randomUUID();
    const newInvId = randomUUID();
    const fxCustId = randomUUID();
    const fxInvId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        // Multi-invoice customer: oldest invoice = 1,000,000 VND with 400,000 paid -> 600,000 due;
        // newer invoice = 2,000,000 VND unpaid -> customer total due = 2,600,000 VND.
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
           VALUES
             ($1, $2, 'organization', 'Multi Invoice Customer', 'multi@example.test'),
             ($1, $3, 'organization', 'FX USD Customer', 'fx@example.test')`,
          [orgId, multiCustId, fxCustId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES
             ($1, $2, $4, 'C25TAA', 'INV-MULTI-OLD', '2025-01-01', 'VND', '1000000', '0', '1000000', 'sale', $5),
             ($1, $3, $4, 'C25TAA', 'INV-MULTI-NEW', '2025-02-01', 'VND', '2000000', '0', '2000000', 'sale', $5)`,
          [orgId, oldInvId, newInvId, multiCustId, defaultEntityId],
        );
        const eOld = randomUUID();
        const eNew = randomUUID();
        const ePay = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES
             ($1, $2, '2025-01-01', 'Old sale', 'finance.purchase_document', $5, $7),
             ($1, $3, '2025-02-01', 'New sale', 'finance.purchase_document', $6, $7),
             ($1, $4, '2025-01-10', 'Partial payment', 'finance.journal_voucher', $4, $7)`,
          [orgId, eOld, eNew, ePay, oldInvId, newInvId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '131', '1000000', '0', $5, $6),
             ($1, $2, 2, '511', '0', '1000000', NULL, $6),
             ($1, $3, 1, '131', '2000000', '0', $5, $6),
             ($1, $3, 2, '511', '0', '2000000', NULL, $6),
             ($1, $4, 1, '112', '400000', '0', NULL, $6),
             ($1, $4, 2, '131', '0', '400000', $5, $6)`,
          [orgId, eOld, eNew, ePay, multiCustId, defaultEntityId],
        );

        // Foreign-currency USD invoice booked in VND (foreign_total = 1000 USD, rate = 25000, total = 25000000 VND).
        const eFx = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES (
             $1, $2, $3, 'C25TAA', 'INV-FX-USD', '2025-01-15', 'USD',
             '25000', 'invoice', '1000', '0', '1000',
             '25000000', '0', '25000000', 'sale', $4
           )`,
          [orgId, fxInvId, fxCustId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2, '2025-01-15', 'FX USD sale', 'finance.purchase_document', $3, $4)`,
          [orgId, eFx, fxInvId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '131', '25000000', '0', $3, $4),
             ($1, $2, 2, '511', '0', '25000000', NULL, $4)`,
          [orgId, eFx, fxCustId, defaultEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // P1 #5: flowOverdueCandidates returns invoice-level oldest.amountDue ('600000') + customerTotalDue ('2600000').
    const candidates = await worker.execute<
      Array<{
        partyId: string;
        invoiceId: string;
        amountDue: string;
        customerTotalDue: string;
        currency: string;
      }>
    >(
      'finance.flow.overdue_candidates',
      { legalEntityId: defaultEntityId, minOverdueDays: 7, limit: 25 },
      { orgId, actor: SYSTEM_FLOW },
    );
    const multiHit = candidates.find((c) => c.partyId === multiCustId);
    expect(multiHit).toBeDefined();
    expect(multiHit!.invoiceId).toBe(oldInvId);
    expect(multiHit!.amountDue).toBe('600000');
    expect(multiHit!.customerTotalDue).toBe('2600000');
    expect(multiHit!.currency).toBe('VND');

    const fxHit = candidates.find((c) => c.partyId === fxCustId);
    expect(fxHit).toBeDefined();
    expect(fxHit!.invoiceId).toBe(fxInvId);
    expect(fxHit!.amountDue).toBe('25000000');
    expect(fxHit!.currency).toBe('VND');

    // Dispatch a flow that records interpolated invoice.amountDue and invoice.currency in a task title.
    const checkFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Verify overdue amount & currency snapshot',
        triggerType: 'schedule',
        triggerEvent: 'finance.invoice.overdue',
        steps: [
          {
            id: 'record_vals',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'SNAP {{trigger.invoice.id}} {{trigger.invoice.amountDue}} {{trigger.invoice.currency}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: checkFlow.id }, { orgId, actor: asUser(owner) });

    // Multi-invoice dispatch preserves oldest invoice's remaining amountDue ('600000'), not '1000000' or '2600000'.
    const multiRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: checkFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.invoice.overdue',
        rawPayload: {
          invoiceId: oldInvId,
          partyId: multiCustId,
          amountDue: multiHit!.amountDue,
          customerTotalDue: multiHit!.customerTotalDue,
          currency: multiHit!.currency,
          legalEntityId: defaultEntityId,
        },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(multiRun.status).toBe('succeeded');

    // P1 #6: FX USD invoice booked in VND hydrates invoice.currency as 'VND' (both with and without rawPayload.amountDue).
    const fxRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: checkFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.invoice.overdue',
        rawPayload: {
          invoiceId: fxInvId,
          partyId: fxCustId,
          legalEntityId: defaultEntityId,
        },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(fxRun.status).toBe('succeeded');

    await admin(async (c) => {
      const titles = (
        await c.query<{ title: string }>(
          `SELECT title FROM ludy_kernel.task WHERE org_id = $1 AND title LIKE 'SNAP %'`,
          [orgId],
        )
      ).rows.map((r) => r.title);
      expect(titles).toContain(`SNAP ${oldInvId} 600000 VND`);
      expect(titles.some((t) => new RegExp(`^SNAP ${fxInvId} 25000000(\\.0+)? VND$`).test(t))).toBe(true);
      expect(titles.some((t) => t.includes('USD'))).toBe(false);
    });
  });
});
