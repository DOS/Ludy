// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Ludy Flows Slice 2 (#13534, Refs #13365):
//   - Template #6 (inbound_triage) preserves already-assigned conversation owner
//   - Overdue sweep pagination excludes already-reminded customers before LIMIT (> 25) and keys by oldest invoice ID
//   - Conversation reply proposal preserves the message seq read by AI even if a newer customer message arrives
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FlowAiRunner } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
  type FlowRecordAiStepResult,
} from '@ludy/kernel';
import { pgJsonbByteLength, type FlowTemplateView, type FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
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

suite('Ludy Flows Slice 2 product flows (#13534)', () => {
  const dbName = `ludy_test_flows_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let secondAdmin = '';
  let orgId = '';
  let defaultEntityId = '';
  let partyId = '';
  let channelConnId = '';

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

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    owner = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-s2-test',
      subject: randomUUID(),
      email: 'owner@flows-s2.test',
      name: 'Owner',
    });
    secondAdmin = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-s2-test',
      subject: randomUUID(),
      email: 'admin2@flows-s2.test',
      name: 'Admin Two',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Flows Slice 2 Org'));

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
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email)
           VALUES ($1, 'organization', 'Cong ty TNHH Minh Phat', 'billing@minhphat.example.test')
           RETURNING id`,
          [orgId],
        )
      ).rows[0]!.id;

      channelConnId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.channel_connection (
             org_id, provider, external_account_id, display_name, status, connected_by
           ) VALUES ($1, 'zalo_oa', 'oa-s2-1', 'Main OA', 'active', $2) RETURNING id`,
          [orgId, owner],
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
      await c.query(
        `INSERT INTO ludy_kernel.conversation (
           org_id, id, channel_connection_id, kind, external_thread_id, party_id,
           assignee_user_id, last_seq, last_inbound_at, reply_window_until
         ) VALUES (
           $1, $2, $3, 'direct', 'thread-assigned-keep', $4,
           $5, 2, pg_catalog.now(), pg_catalog.now() + interval '24 hours'
         )`,
        [orgId, assignedConvId, channelConnId, partyId, secondAdmin],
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

  it('preserves source message seq on conversation reply proposal when a newer customer message arrives during AI drafting', async () => {
    const replyFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Inbound AI draft -> reply preserves lastSeenSeq',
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
              fallbackBody: 'Chao anh/chi, ben em da tiep nhan yeu cau a.',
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
    await app.execute<FlowView>('kernel.flow.enable', { flowId: replyFlow.id }, { orgId, actor: asUser(owner) });

    const convId = randomUUID();
    const msg1Id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation (
           org_id, id, channel_connection_id, kind, external_thread_id, party_id,
           last_seq, last_inbound_at, reply_window_until
         ) VALUES (
           $1, $2, $3, 'direct', 'thread-seq-check', $4,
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
           pg_catalog.now(), pg_catalog.now(), 'contact', 'Toi muon hoi gia goi dich vu', true
         )`,
        [orgId, msg1Id, convId, channelConnId],
      );
    });

    const eventId = randomUUID();
    const parked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: replyFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msg1Id },
      },
    );
    expect(parked.status).toBe('waiting_ai');

    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: worker,
        flowAiRunner: null,
        aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId,
        flowId: replyFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: eventId,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msg1Id },
      },
    );
    expect(aiRes.resume).toBe(true);

    // Simulate customer sending a second message (seq = 2) before the proposal step runs.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message (
           org_id, id, conversation_id, channel_connection_id, kind, seq, direction,
           sent_at, received_at, author_kind, body, tainted
         ) VALUES (
           $1, $2, $3, $4, 'direct', 2, 'in',
           pg_catalog.now(), pg_catalog.now(), 'contact', 'Khoan da, toi doi y roi', true
         )`,
        [orgId, randomUUID(), convId, channelConnId],
      );
      await c.query(
        `UPDATE ludy_kernel.conversation SET last_seq = 2 WHERE org_id = $1 AND id = $2`,
        [orgId, convId],
      );
    });

    const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
    expect(resumed.status).toBe('waiting_approval');
    expect(resumed.proposalsEnqueued).toHaveLength(1);

    await admin(async (c) => {
      const prop = (
        await c.query<{ payload: { lastSeenSeq?: number } }>(
          `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
          [orgId, resumed.proposalsEnqueued[0]],
        )
      ).rows[0]!;
      expect(prop.payload.lastSeenSeq).toBe(1);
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

  it('normalizes 8-decimal quote prices, renders engage previews for finance flow proposals, and preserves webhook paid_at on Template #8 fallback', async () => {
    const quoteId = randomUUID();
    const channelId = randomUUID();
    const intentId = randomUUID();
    const webhookEventId = randomUUID();
    let dealId = '';

    await admin(async (c) => {
      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Sales Slice2', false, 99) RETURNING id`,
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
           VALUES ($1, $2, 'Non-discounted Quote Deal', '100000', 'VND', $3, 'z0', $4) RETURNING id`,
          [orgId, partyId, wonStageId, owner],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total, currency
         )
         VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', 'BG-NODISC-01',
                 pg_catalog.now(), 'link', $6, '100000', '10000', '110000', 'VND')`,
        [orgId, quoteId, dealId, partyId, owner, defaultEntityId],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote_line (
           org_id, quote_id, line_no, kind, description, unit, quantity, unit_price,
           discount_percent, vat_rate, amount, vat_amount, optional, selected
         )
         VALUES ($1, $2, 1, 'item', 'Dich vu tu van chuan', 'Goi', '1', '100000.00000000',
                 '0', '10', '100000', '10000', false, true)`,
        [orgId, quoteId],
      );
      await c.query(
        `INSERT INTO ludy_messenger.channel (org_id, id, kind, name, is_default, created_by)
         VALUES ($1, $2, 'public', 'finance-alerts-paid-at', false, $3)`,
        [orgId, channelId, owner],
      );
      await c.query(
        `INSERT INTO ludy_messenger.channel_member (org_id, channel_id, user_id, role, added_by)
         VALUES ($1, $2, $3, 'owner', $3)`,
        [orgId, channelId, owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_intent (
           org_id, id, provider, reference_kind, reference_id, party_id, amount, currency, status, paid_at, legal_entity_id
         ) VALUES (
           $1, $2, 'sandbox', 'invoice', $3, $4, '2500000', 'VND', 'paid', '2025-11-15T05:00:00Z', $5
         )`,
        [orgId, intentId, randomUUID(), partyId, defaultEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.payment_collection_webhook_event (
           org_id, id, provider, external_tx_id, intent_id, amount, currency, paid_at,
           signature_sha512, raw_payload, processing_status, proposal_id, legal_entity_id
         ) VALUES (
           $1, $2, 'sandbox', 'tx-historical-paid-at', $3, '2500000', 'VND', '2025-11-15T05:00:00Z',
           $4, '{}'::jsonb, 'received', NULL, $5
         )`,
        [orgId, webhookEventId, intentId, 'c'.repeat(128), defaultEntityId],
      );
    });

    // 1. Non-discounted quote with numeric(24,8) unit_price prepares finance.einvoice_draft_create cleanly and renders in kernel.inbox.get.
    const quoteFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Non-discounted quote e-invoice draft flow',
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
    await app.execute(
      'kernel.flow.enable',
      { flowId: quoteFlow.id },
      { orgId, actor: asUser(owner) },
    );
    const quoteRun = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: quoteFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.quote.accepted',
        rawPayload: { quoteId, dealId, partyId },
      },
    );
    expect(quoteRun.status).toBe('waiting_approval');
    expect(quoteRun.proposalsEnqueued).toHaveLength(1);
    const einvoiceInbox = await app.query<{
      kind: string;
      engage: { command: string; about: Array<{ label: string; value: string }>; fields: Array<{ key: string; value: string }> } | null;
    }>('kernel.inbox.get', { id: quoteRun.proposalsEnqueued[0]! }, { orgId, actor: asUser(secondAdmin) });
    expect(einvoiceInbox.kind).toBe('finance.einvoice_draft_create');
    expect(einvoiceInbox.engage).not.toBeNull();
    expect(einvoiceInbox.engage!.command).toBe('finance.einvoice_draft.create_approved');
    expect(einvoiceInbox.engage!.about.some((a) => a.label === 'party')).toBe(true);
    expect(einvoiceInbox.engage!.fields.some((f) => f.key === 'currency' && f.value === 'VND')).toBe(true);

    // 2. finance.payment_reminder.send_approved also returns a non-null engage preview in kernel.inbox.get.
    const reminderFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Direct payment reminder proposal preview',
        triggerType: 'event',
        triggerEvent: 'crm.quote.accepted',
        steps: [
          {
            id: 'propose_reminder',
            kind: 'action',
            actionType: 'finance.payment_reminder.send_approved',
            config: {
              title: 'Nhac no khach hang',
              payload: {
                partyId,
                legalEntityId: defaultEntityId,
                level: 1,
                total: '100000',
                invoiceKey: 'd'.repeat(64),
                subject: 'Nhac thanh toan hoa don qua han',
                greeting: 'Kinh gui Quy khach,',
                lead: 'Vui long kiem tra cac hoa don da den han.',
                closing: 'Tran trong cam on.',
                payToId: null,
                stage: 'overdue',
                channel: 'email',
              },
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: reminderFlow.id },
      { orgId, actor: asUser(owner) },
    );
    const reminderRun = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: reminderFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.quote.accepted',
        rawPayload: { quoteId, dealId, partyId },
      },
    );
    expect(reminderRun.status).toBe('waiting_approval');
    expect(reminderRun.proposalsEnqueued).toHaveLength(1);
    const reminderInbox = await app.query<{
      kind: string;
      engage: { command: string; about: Array<{ label: string; value: string }> } | null;
    }>('kernel.inbox.get', { id: reminderRun.proposalsEnqueued[0]! }, { orgId, actor: asUser(secondAdmin) });
    expect(reminderInbox.kind).toBe('finance.payment_reminder_send');
    expect(reminderInbox.engage).not.toBeNull();
    expect(reminderInbox.engage!.command).toBe('finance.payment_reminder.send_approved');
    expect(reminderInbox.engage!.about.some((a) => a.label === 'party')).toBe(true);

    // 3. Template #8 fallback receipt voucher preserves historical paid_at date from payment_collection_webhook_event.
    const tpl8 = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'payment_received_alert_voucher',
        enable: true,
        overrides: { channelId },
      },
      { orgId, actor: asUser(owner) },
    );
    const tpl8Run = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: tpl8.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.payment_collection.received',
        rawPayload: { eventId: webhookEventId, intentId },
      },
    );
    expect(tpl8Run.status).toBe('waiting_approval');
    expect(tpl8Run.proposalsEnqueued).toHaveLength(1);
    const voucherRow = await admin(async (c) => {
      const res = await c.query<{ payload: { date?: string } }>(
        `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgId, tpl8Run.proposalsEnqueued[0]!],
      );
      return res.rows[0];
    });
    expect(voucherRow?.payload.date).toBe('2025-11-15');
  });

  it('lists and 1-click installs all 12 curated starter templates', async () => {
    let channelId = '';
    let projectId = '';
    await admin(async (c) => {
      channelId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_messenger.channel (org_id, kind, name, is_default, created_by)
           VALUES ($1, 'public', 'Templates General', false, $2) RETURNING id`,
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
           VALUES ($1, 'Templates Onboarding', $2, $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
    });

    const templates = await app.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { orgId, actor: asUser(owner) },
    );
    expect(templates).toHaveLength(55);
    const keys = new Set(templates.map((t) => t.templateKey));
    expect(keys.size).toBe(55);

    // Archive any template copies installed by earlier tests in this suite before verifying all 55 install cleanly (#13615, #13754, #13796, #13795, #13797, #13967, #13969, #14016, #14020, #14045, #14046, #14047, #14048, #14060, #14061, #14063, #14064, #14164, #14168, #14188, #14191, #14244, #14248, #14271, #14272, #14274, #14297, #14298, #14334, #14385, #14386, #14410, #14436, #14433, #14459, #14457, #14483, #14500).
    for (const tpl of templates) {
      for (const existingId of tpl.installedFlowIds) {
        await app.execute('kernel.flow.archive', { flowId: existingId }, { orgId, actor: asUser(owner) });
      }
    }

    for (const tpl of templates) {
      const installed = await app.execute<FlowView>(
        'kernel.flow.install_template',
        {
          templateKey: tpl.templateKey,
          enable: false,
          overrides: { channelId, projectId },
        },
        { orgId, actor: asUser(owner) },
      );
      expect(installed.status).toBe('draft');
      expect(installed.templateKey).toBe(tpl.templateKey);
    }
  });

  it('scopes org-wide quote e-invoice draft proposals to the quote issuer legal entity', async () => {
    let entityBId = '';
    const quoteBId = randomUUID();
    let dealBId = '';
    await admin(async (c) => {
      entityBId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
           VALUES ($1, 'Chi nhanh Entity B', 'branch', false, $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Entity B Pipeline', false, 2) RETURNING id`,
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
      dealBId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Entity B Deal', '200000', 'VND', $3, 'z1', $4) RETURNING id`,
          [orgId, partyId, wonStageId, owner],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total, currency
         )
         VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', 'BG-ENTITY-B-01',
                 pg_catalog.now(), 'link', $6, '200000', '20000', '220000', 'VND')`,
        [orgId, quoteBId, dealBId, partyId, owner, entityBId],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote_line (
           org_id, quote_id, line_no, kind, description, unit, quantity, unit_price,
           discount_percent, vat_rate, amount, vat_amount, optional, selected
         )
         VALUES ($1, $2, 1, 'item', 'Dich vu Entity B', 'Goi', '1', '200000',
                 '0', '10', '200000', '20000', false, true)`,
        [orgId, quoteBId],
      );
    });

    const orgWideFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Org-wide quote -> e-invoice entity scope test',
        triggerType: 'event',
        triggerEvent: 'crm.quote.accepted',
        steps: [
          {
            id: 'propose_einvoice_b',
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
    await app.execute('kernel.flow.enable', { flowId: orgWideFlow.id }, { orgId, actor: asUser(owner) });

    const run = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: orgWideFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'crm.quote.accepted',
        rawPayload: { quoteId: quoteBId, dealId: dealBId, partyId },
      },
    );
    expect(run.status).toBe('waiting_approval');
    expect(run.proposalsEnqueued).toHaveLength(1);

    const proposalRow = await admin(async (c) => {
      const res = await c.query<{ legal_entity_id: string; payload: { legalEntityId?: string } }>(
        `SELECT legal_entity_id, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgId, run.proposalsEnqueued[0]!],
      );
      return res.rows[0];
    });
    expect(proposalRow?.legal_entity_id).toBe(entityBId);
    expect(proposalRow?.payload.legalEntityId).toBe(entityBId);
  });

  it('persists near-boundary Vietnamese and dense-key AI step output_summary within PostgreSQL jsonb::text 4096-byte CHECK (#13649)', async () => {
    // 1. Verify pgJsonbByteLength matches PostgreSQL 17 octet_length(val::jsonb::text) byte-for-byte.
    const denseKeys: Record<string, string> = {};
    for (let i = 0; i < 316; i += 1) {
      denseKeys[`k${String(i).padStart(3, '0')}`] = 'a';
    }
    const samples: unknown[] = [
      { subject: null, body: `${'ạ'.repeat(1356)}ab` },
      { subject: null, body: `${'ạ'.repeat(1355)}ab` },
      denseKeys,
      {
        extracted: {
          note: 'Báo giá "khách hàng"\nĐợt 1 \\ ưu tiên 🎉',
          tags: ['một', 'hai', 'ba'],
        },
        at: new Date('2026-12-29T08:00:00.000Z'),
        big: 1e21,
        small: 1e-7,
      },
    ];
    await admin(async (c) => {
      for (const sample of samples) {
        const row = (
          await c.query<{ bytes: number }>(
            'SELECT pg_catalog.octet_length(($1::jsonb)::text)::int AS bytes',
            [JSON.stringify(sample)],
          )
        ).rows[0]!;
        expect(pgJsonbByteLength(sample)).toBe(row.bytes);
      }
    });

    // 2. End-to-end AI draft step returning 4096 compact bytes / 4099 PostgreSQL jsonb::text bytes
    // must truncate cleanly and resume to waiting_approval instead of rolling back on the DB CHECK.
    const draftFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Inbound AI draft near 4096 jsonb::text boundary',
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
              fallbackBody: 'Cam on anh/chi da lien he.',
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
    await app.execute<FlowView>('kernel.flow.enable', { flowId: draftFlow.id }, { orgId, actor: asUser(owner) });

    const convId = randomUUID();
    const msgId = randomUUID();
    await admin(async (c) => {
      // Hire & billing-entitle 'sales' (crm domain coworker) so runAutomationFlowAiJob invokes mockRunner.
      await c.query(
        `INSERT INTO ludy_kernel.org_coworker_entitlement (
           org_id, coworker_key, status, billing_entitled, billing_disabled, updated_by
         ) VALUES ($1, 'sales', 'active', true, false, $2)
         ON CONFLICT (org_id, coworker_key)
         DO UPDATE SET status = 'active', billing_entitled = true, billing_disabled = false`,
        [orgId, owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (
           org_id, id, channel_connection_id, kind, external_thread_id, party_id,
           last_seq, last_inbound_at, reply_window_until
         ) VALUES (
           $1, $2, $3, 'direct', 'thread-jsonb-4096-boundary', $4,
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
           pg_catalog.now(), pg_catalog.now(), 'contact', 'Cho toi hoi thong tin chi tiet goi dich vu', true
         )`,
        [orgId, msgId, convId, channelConnId],
      );
    });

    const eventId = randomUUID();
    const parked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: draftFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(parked.status).toBe('waiting_ai');

    // With sourceMessageSeq: 1 merged by runAutomationFlowAiJob, compact JSON is exactly 4096 bytes
    // while PostgreSQL jsonb::text is 4101 bytes (> 4096 CHECK).
    const boundaryBody = `${'ạ'.repeat(1349)}ab`;
    expect(
      Buffer.byteLength(JSON.stringify({ subject: null, body: boundaryBody, sourceMessageSeq: 1 }), 'utf8'),
    ).toBe(4096);
    expect(pgJsonbByteLength({ subject: null, body: boundaryBody, sourceMessageSeq: 1 })).toBe(4101);
    const mockRunner: FlowAiRunner = {
      executeStep: async () => ({
        mode: 'ai_executed',
        tainted: true,
        output: { subject: null, body: boundaryBody },
        tokensIn: 120,
        tokensOut: 340,
        reasonCode: null,
      }),
    };

    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: worker,
        flowAiRunner: mockRunner,
        aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId,
        flowId: draftFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: eventId,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(aiRes.resume).toBe(true);
    expect(aiRes.executionMode).toBe('ai_executed');

    await admin(async (c) => {
      const stepRow = (
        await c.query<{
          status: string;
          bytes: number;
          output_summary: { body?: string; sourceMessageSeq?: number; truncated?: boolean };
        }>(
          `SELECT status, pg_catalog.octet_length(output_summary::text)::int AS bytes, output_summary
           FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_index = 0`,
          [orgId, parked.pendingAiStep!.runId],
        )
      ).rows[0]!;
      expect(stepRow.status).toBe('succeeded');
      expect(stepRow.bytes).toBeLessThanOrEqual(4096);
      expect(stepRow.output_summary.truncated).toBe(true);
      expect(stepRow.output_summary.sourceMessageSeq).toBe(1);
      expect(stepRow.output_summary.body?.length).toBeGreaterThan(1000);
    });

    const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
    expect(resumed.status).toBe('waiting_approval');
    expect(resumed.proposalsEnqueued).toHaveLength(1);

    // 3. Direct kernel.flow.record_ai_step at exact 4096 PG bytes (no truncation) and dense keys (4108 PG bytes -> fallback).
    const exactEventId = randomUUID();
    const parkedExact = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: draftFlow.id,
        triggerEventId: exactEventId,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(parkedExact.status).toBe('waiting_ai');

    const exactPayload = { subject: null, body: `${'ạ'.repeat(1355)}ab` };
    const exactRecorded = await worker.execute<FlowRecordAiStepResult>(
      'kernel.flow.record_ai_step',
      {
        runId: parkedExact.pendingAiStep!.runId,
        stepIndex: 0,
        executionMode: 'ai_executed',
        status: 'succeeded',
        taintedOutput: true,
        outputSummary: exactPayload,
        tokensIn: 10,
        tokensOut: 20,
        stopRun: true,
      },
      { orgId, actor: { type: 'system', component: 'kernel.flows.ai' } },
    );
    expect(exactRecorded.resume).toBe(false);

    const denseEventId = randomUUID();
    const parkedDense = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId,
        flowId: draftFlow.id,
        triggerEventId: denseEventId,
        triggerEventType: 'kernel.conversation.inbound_recorded',
        rawPayload: { conversationId: convId, messageId: msgId },
      },
    );
    expect(parkedDense.status).toBe('waiting_ai');

    const denseRecorded = await worker.execute<FlowRecordAiStepResult>(
      'kernel.flow.record_ai_step',
      {
        runId: parkedDense.pendingAiStep!.runId,
        stepIndex: 0,
        executionMode: 'ai_executed',
        status: 'succeeded',
        taintedOutput: true,
        outputSummary: denseKeys,
        tokensIn: 10,
        tokensOut: 20,
        stopRun: true,
      },
      { orgId, actor: { type: 'system', component: 'kernel.flows.ai' } },
    );
    expect(denseRecorded.resume).toBe(false);

    await admin(async (c) => {
      const exactRow = (
        await c.query<{ bytes: number; output_summary: { body?: string; truncated?: boolean } }>(
          `SELECT pg_catalog.octet_length(output_summary::text)::int AS bytes, output_summary
           FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_index = 0`,
          [orgId, parkedExact.pendingAiStep!.runId],
        )
      ).rows[0]!;
      expect(exactRow.bytes).toBe(4096);
      expect(exactRow.output_summary.truncated).toBeUndefined();
      expect(exactRow.output_summary.body).toBe(exactPayload.body);

      const denseRow = (
        await c.query<{ bytes: number; output_summary: { truncated?: boolean; keys?: string[] } }>(
          `SELECT pg_catalog.octet_length(output_summary::text)::int AS bytes, output_summary
           FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND step_index = 0`,
          [orgId, parkedDense.pendingAiStep!.runId],
        )
      ).rows[0]!;
      expect(denseRow.bytes).toBeLessThanOrEqual(4096);
      expect(denseRow.output_summary.truncated).toBe(true);
      expect(denseRow.output_summary.keys).toHaveLength(16);
    });
  });
});
