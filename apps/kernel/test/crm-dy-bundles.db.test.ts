// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for event-driven Dy pre-staged action bundles on PostgreSQL 17 (#9313):
//   - Published meeting -> zero-cost gate (runDyBundleEval) -> AI generator (runDyBundleGenerate with DyBundleWriter + systemMeter)
//     -> staged 'pending' bundle -> crm.dy_bundle.list -> selective + edited crm.dy_bundle.approve -> tainted task + activity + closed next_step
//     -> composer-only replyDraft (zero auto-send in conversation_message / mail_message).
//   - Inbound email/direct -> deterministic filters (auto-reply, bot, noreply@, unverified sender, erased party, closed deal, 10m debounce)
//     with 0 LLM calls + AI-off / kill-switch deterministic fallback parity.
//   - Anti-double-drafting guard: active external sales wake grant dispatches real-time zero-PII engage.conversation_new wake on inbound
//     and suppresses duplicate built-in LLM generation for both inbound and published meetings.
//   - External MCP ludy_propose_bundle (crm.mcp.dy_bundle_stage): company ludy.engage.write only, idempotency, tainted provenance,
//     read-only / member grant refusals, dismiss, hidden-thread ACL, TTL expire sweep, SQL guard immutability, and PDPL erasure.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DyBundleWriter, buildFallbackDyBundle } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CONVERSATION_INBOUND_RECORDED_EVENT,
  DY_BUNDLE_ERASED_SOURCE_ID,
  MINUTES_PUBLISHED_EVENT,
  type ConversationInboundRecordedEvent,
  type Deal,
  type DyBundleApproveOutput,
  type DyBundleFacts,
  type DyBundleListOutput,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { systemMeter } from '../src/ai-meter.ts';
import { sweepExpiredDyBundles } from '../src/crm-worker.ts';
import { runDyBundleEval, runDyBundleGenerate } from '../src/dy-bundle-worker.ts';
import { conversationEventOf } from '../src/inbound.ts';
import { wakeEvent } from '../src/mcp-wake-body.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const AI_CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test-dy-bundle' };
const DAY_MS = 86_400_000;

suite('event-driven Dy pre-staged action bundles (#9313)', () => {
  const dbName = `ludy_test_dy_bundles_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  const pools: pg.Pool[] = [];
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  const convSnapToken = async (orgId: string, actor: UserActor, conversationId: string): Promise<string> => {
    const res = await rt.query<{ sourceSnapshotToken: string }>(
      'kernel.mcp.conversation_context',
      { conversationId },
      { actor, orgId },
    );
    return res.sourceSnapshotToken;
  };
  const meetingSnapToken = async (orgId: string, actor: UserActor, dealId: string, meetingId: string): Promise<string> => {
    const res = await rt.query<{ publishedMeetings: Array<{ id: string; sourceSnapshotToken: string }> }>(
      'crm.mcp.deal_context',
      { dealId, meetingId },
      { actor, orgId },
    );
    return res.publishedMeetings.find((m) => m.id === meetingId)?.sourceSnapshotToken ?? `dy_snap_v1:${'0'.repeat(64)}`;
  };

  const identity = (tag: string) =>
    upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${tag}-${randomUUID().slice(0, 8)}@dybundle.test`,
      name: null,
    }) as Promise<string>;

  async function setupOrg() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org Dy ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, adminUser, member, viewer],
    );
    const exec = <T>(userId: string, command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(userId), orgId });
    const query = <T>(userId: string, name: string, input: unknown) =>
      rt.query<T>(name, input, { actor: asUser(userId), orgId });

    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const stages = await rows<{ id: string; kind: string; name: string }>(
      `SELECT id, kind, name FROM ludy_crm.pipeline_stage WHERE org_id = $1 ORDER BY position ASC`,
      [orgId],
    );
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;

    const emailConn = randomUUID();
    const fbConn = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'email', $3, 'Sales Email', $4),
              ($1, $5, 'facebook_page', $6, 'Page Dy', $4)`,
      [orgId, emailConn, `sales-${orgId.slice(0, 8)}@company.test`, owner, fbConn, `fb-${orgId.slice(0, 8)}`],
    );

    const party = async (name: string, email: string | null = null) =>
      rows<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, $2, 'person', $3) RETURNING id`,
        [orgId, name, email],
      ).then((r) => r[0]!.id);

    const deal = async (partyId: string, title: string, sourceConvId: string | null = null) => {
      const created = await exec<Deal>(owner, 'crm.deal.create', {
        partyId,
        title,
        amount: '25000000',
        expectedClose: null,
      });
      if (sourceConvId) {
        await rows(`UPDATE ludy_crm.deal SET source_conversation_id = $3 WHERE org_id = $1 AND id = $2`, [
          orgId,
          created.id,
          sourceConvId,
        ]);
      }
      return created;
    };

    return {
      orgId,
      owner,
      admin: adminUser,
      member,
      viewer,
      openStage,
      wonStage,
      emailConn,
      fbConn,
      exec,
      query,
      party,
      deal,
    };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    const appPool = createPool({ connectionString: appUrl, max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries],
    });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('stages AI bundle on published meeting and applies selected edited items without auto-sending replies', async () => {
    const o = await setupOrg();
    const customerId = await o.party('Chị Mai', 'mai@khach.test');
    const deal = await o.deal(customerId, 'Gói triển khai Q2');

    // Open stale next step on the deal to confirm applying deal_note closes it cleanly.
    const nextStepId = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.deal_next_step (org_id, id, deal_id, reason, assignee_user_id, since_on)
       VALUES ($1, $2, $3, 'no_activity', $4, current_date - 5)`,
      [o.orgId, nextStepId, deal.id, o.owner],
    );

    const meetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Trao đổi báo giá Q2', 'vi', now() - interval '2 hours', now() - interval '1 hour', 1800, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, meetingId, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by)
       VALUES ($1, $2, $3, $4)`,
      [o.orgId, meetingId, deal.id, o.owner],
    );
    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId,
      summary: 'Khách chốt phạm vi 30 tài khoản và cần báo giá trong tuần.',
      decisions: ['Chốt cấu hình 30 tài khoản'],
    });
    await o.exec(o.owner, 'meetings.action_item.create', {
      meetingId,
      title: 'Gửi báo giá chính thức',
      who: 'Mai',
      whoUserId: null,
      when: 'Thứ Sáu',
      whenDate: null,
      transcriptSeconds: 120,
    });

    await o.exec(o.owner, 'meetings.result.publish', { meetingId, confirmed: true });

    const pubEvents = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = $2 AND payload ->> 'meetingId' = $3
       ORDER BY created_at DESC LIMIT 1`,
      [o.orgId, MINUTES_PUBLISHED_EVENT, meetingId],
    );
    expect(pubEvents).toHaveLength(1);
    const pubEventId = pubEvents[0]!.id;

    // 1. Evaluate zero-cost gate -> queues crm.dy_bundle.generate_requested without writing CRM records or sending messages.
    const evalRes = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      { orgId: o.orgId, eventId: pubEventId, sourceKind: 'meeting_published' },
    );
    expect(evalRes).toEqual({ outcome: 'queued_ai', staged: 0, queued: 1, woken: 0 });

    const genEvents = await rows<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = 'crm.dy_bundle.generate_requested'
       ORDER BY created_at DESC LIMIT 1`,
      [o.orgId],
    );
    expect(genEvents).toHaveLength(1);
    const genJob = { orgId: o.orgId, ...(genEvents[0]!.payload as Record<string, unknown>) } as Parameters<
      typeof runDyBundleGenerate
    >[1];

    // Before approval: 0 staged bundles until worker runs generate; zero tasks/mails/messages auto-created.
    let writerCalls = 0;
    const fakeAiOutput = {
      dealNoteSummary: 'Khách xác nhận nhu cầu Gói triển khai Q2 trị giá 25.000.000 đồng với Chị Mai.',
      dealNextStep: 'Gửi file báo giá cho khách trong tuần này',
      replySubject: 'Báo giá Gói triển khai Q2',
      replyBody: 'Chào Chị Mai, bên em gửi anh/chị tóm tắt và báo giá Gói triển khai Q2 như đã trao đổi.',
      taskTitle: 'Chuẩn bị phụ lục hợp đồng cho Chị Mai',
      taskDescription: 'Rà điều khoản thanh toán trước khi gửi khách.',
    };
    const writer = new DyBundleWriter(AI_CONFIG, async () => {
      writerCalls += 1;
      return { output: fakeAiOutput, usage: { inputTokens: 120, outputTokens: 80 } };
    });

    const genRes = await runDyBundleGenerate(
      { runtime: worker, dyBundleWriter: writer, meter: systemMeter(worker, {}) },
      genJob,
    );
    expect(genRes).toEqual({ outcome: 'staged_ai', created: true });
    expect(writerCalls).toBe(1);

    // Re-running generation with the same bundleKey skips before calling model again (idempotent).
    const repeatGen = await runDyBundleGenerate(
      { runtime: worker, dyBundleWriter: writer, meter: systemMeter(worker, {}) },
      genJob,
    );
    expect(repeatGen.created).toBe(false);
    expect(writerCalls).toBe(1);

    // Zero tasks / messages / mails auto-written prior to human approval.
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.task WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.mail_message WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.conversation_message WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);

    // Member reads pending bundle; viewer cannot approve.
    const listed = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: deal.id });
    expect(listed.bundles).toHaveLength(1);
    const bundle = listed.bundles[0]!;
    expect(bundle.status).toBe('pending');
    expect(bundle.origin).toBe('builtin');
    expect(bundle.tainted).toBe(true);
    expect(bundle.items.dealNote?.summary).toBe(fakeAiOutput.dealNoteSummary);

    await expect(
      o.exec(o.viewer, 'crm.dy_bundle.approve', { bundleId: bundle.id }),
    ).rejects.toMatchObject({ status: 403 });

    // Human edits deal_note inline & selects ['deal_note', 'reply_draft'] (leaving proposed_task out).
    const approved = await o.exec<DyBundleApproveOutput>(o.member, 'crm.dy_bundle.approve', {
      bundleId: bundle.id,
      applyItems: ['deal_note', 'reply_draft'],
      edits: {
        dealNote: {
          summary: 'Chị Mai chốt 30 tài khoản, ưu tiên gói năm.',
          nextStep: 'Gửi báo giá gói năm trong hôm nay',
          dueOn: '2030-06-15',
        },
      },
    });
    expect(approved.bundle.status).toBe('partially_applied');
    expect(approved.bundle.appliedItems).toEqual(['deal_note', 'reply_draft']);
    expect(approved.bundle.editedBeforeApprove).toBe(true);
    expect(approved.bundle.items.dealNote?.summary).toBe(fakeAiOutput.dealNoteSummary);
    expect(approved.dealNoteTaskId).toBeTruthy();
    expect(approved.proposedTaskId).toBeNull();
    expect(approved.remindersClosed).toBe(1);
    expect(approved.replyDraft?.body).toBe(fakeAiOutput.replyBody);

    // Tainted human task created with edited summary, activity recorded on party, next step closed, and 0 auto-sends.
    const tasks = await rows<{ title: string; description: string; tainted: boolean }>(
      `SELECT title, description, tainted FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
      [o.orgId, approved.dealNoteTaskId],
    );
    expect(tasks[0]).toEqual({
      title: 'Gửi báo giá gói năm trong hôm nay',
      description: 'Chị Mai chốt 30 tài khoản, ưu tiên gói năm.',
      tainted: true,
    });
    const closedSteps = await rows<{ status: string; closed_reason: string }>(
      `SELECT status, closed_reason FROM ludy_crm.deal_next_step WHERE org_id = $1 AND id = $2`,
      [o.orgId, nextStepId],
    );
    expect(closedSteps[0]).toEqual({ status: 'closed', closed_reason: 'deal_edited' });
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.mail_message WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.conversation_message WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);

    // Re-approving a non-pending bundle fails cleanly.
    await expect(
      o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: bundle.id }),
    ).rejects.toMatchObject({ status: 409, code: 'BUNDLE_NOT_PENDING' });
  });

  it('enforces zero-cost deterministic gate filters, debounce window, and AI-off fallback parity on inbound email', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Anh Hùng', 'hung@khach.test');
    const identVerified = randomUUID();
    const identNoreply = randomUUID();
    const convEmail = randomUUID();
    const convNoreply = randomUUID();
    const msgEmail = randomUUID();
    const msgSecond = randomUUID();
    const msgNoreply = randomUUID();

    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'hung@khach.test', 'Anh Hùng', $3),
              ($1, $4, 'email', 'noreply@vendor.test', 'No Reply', $3)`,
      [o.orgId, identVerified, partyId, identNoreply],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (
         org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id,
         sender_unverified, status, last_seq, last_message_at, last_inbound_at, subject, party_linked_by
       ) VALUES ($1, $2, $3, 'email', 'th-email-1', $4, $5, false, 'pending', 2, now(), now(), 'Hỏi chi phí triển khai', 'person'),
                ($1, $6, $3, 'email', 'th-noreply', $7, $5, false, 'pending', 1, now(), now(), 'Auto notice', 'person')`,
      [o.orgId, convEmail, o.emailConn, identVerified, partyId, convNoreply, identNoreply],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (
         org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted
       ) VALUES ($1, $2, $3, $4, 'email', 1, 'in', now() - interval '2 minutes', now() - interval '2 minutes', 'contact', 'Cho anh xin báo giá gói tiêu chuẩn nhé.', true, true),
                ($1, $5, $3, $4, 'email', 2, 'in', now() - interval '1 minute', now() - interval '1 minute', 'contact', 'Nhờ em gửi sớm giúp anh.', true, true),
                ($1, $6, $7, $4, 'email', 1, 'in', now() - interval '1 minute', now() - interval '1 minute', 'contact', 'System automated notification', true, true)`,
      [o.orgId, msgEmail, convEmail, o.emailConn, msgSecond, msgNoreply, convNoreply],
    );

    await o.deal(partyId, 'Hợp đồng năm 2027', convEmail);

    // Deterministic skips with 0 AI calls:
    const basePayload = {
      conversationId: convEmail,
      messageId: msgEmail,
      kind: 'email' as const,
      provider: 'email',
      partyId,
      occurredAt: new Date().toISOString(),
      isAutoReply: false,
      fromBot: false,
      senderVerified: true,
      isHistorySync: false,
    };

    expect(
      (await runDyBundleEval(
        { runtime: worker, hasAiWriter: true, wakeEnabled: false },
        { orgId: o.orgId, eventId: randomUUID(), sourceKind: 'deal_inbound', payload: { ...basePayload, isAutoReply: true } },
      )).outcome,
    ).toBe('skip_filtered_auto_or_kind');

    expect(
      (await runDyBundleEval(
        { runtime: worker, hasAiWriter: true, wakeEnabled: false },
        { orgId: o.orgId, eventId: randomUUID(), sourceKind: 'deal_inbound', payload: { ...basePayload, senderVerified: false } },
      )).outcome,
    ).toBe('skip_unverified_sender');

    expect(
      (await runDyBundleEval(
        { runtime: worker, hasAiWriter: true, wakeEnabled: false },
        {
          orgId: o.orgId,
          eventId: randomUUID(),
          sourceKind: 'deal_inbound',
          payload: { ...basePayload, conversationId: convNoreply, messageId: msgNoreply },
        },
      )).outcome,
    ).toBe('skip_filtered_noreply_sender');

    // AI kill switch active -> gate still allows staging deterministic fallback bundle without queueing AI.
    await rows(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by)
       VALUES ($1, 'module', 'crm', $2)`,
      [o.orgId, o.owner],
    );
    const fallbackRes = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      { orgId: o.orgId, eventId: randomUUID(), sourceKind: 'deal_inbound', payload: basePayload },
    );
    expect(fallbackRes).toEqual({ outcome: 'staged_fallback', staged: 1, queued: 0, woken: 0 });
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.ai_step WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);

    // Debounce window (10m): rapid second message on same deal/conversation skips cleanly with 0 LLM calls.
    const debouncedRes = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: { ...basePayload, messageId: msgSecond },
      },
    );
    expect(debouncedRes.outcome).toBe('skip_debounced');

    // Moving deal to won stage closes open deal gate on a fresh thread/message.
    const partyClosed = await o.party('Chị Lan Đã Chốt', 'lan-won@khach.test');
    const identWon = randomUUID();
    const convWon = randomUUID();
    const msgWon = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'lan-won@khach.test', 'Chị Lan', $3)`,
      [o.orgId, identWon, partyClosed],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-won', $4, $5, false, 'pending', 1, now(), now())`,
      [o.orgId, convWon, o.emailConn, identWon, partyClosed],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted)
       VALUES ($1, $2, $3, $4, 'email', 1, 'in', now(), now(), 'contact', 'Cảm ơn bên em nhé.', true, true)`,
      [o.orgId, msgWon, convWon, o.emailConn],
    );
    const dealWon = await o.deal(partyClosed, 'Deal Won Test', convWon);
    await rows(`UPDATE ludy_crm.deal SET stage_id = $2, closed_at = now() WHERE org_id = $1 AND id = $3`, [
      o.orgId,
      o.wonStage.id,
      dealWon.id,
    ]);
    expect(
      (await runDyBundleEval(
        { runtime: worker, hasAiWriter: false, wakeEnabled: false },
        {
          orgId: o.orgId,
          eventId: randomUUID(),
          sourceKind: 'deal_inbound',
          payload: { ...basePayload, conversationId: convWon, messageId: msgWon, partyId: partyClosed },
        },
      )).outcome,
    ).toBe('skip_no_open_deal');

    // conversation_setting.auto_draft = false skips AI generation even with kill_switch released (uses deterministic fallback).
    await rows(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [o.orgId, o.owner]);
    await rows(
      `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft)
       VALUES ($1, false)
       ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
      [o.orgId],
    );
    const partyAutoOff = await o.party('Chị Hoa AutoOff', 'hoa-autooff@khach.test');
    const identAutoOff = randomUUID();
    const convAutoOff = randomUUID();
    const msgAutoOff = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'hoa-autooff@khach.test', 'Chị Hoa', $3)`,
      [o.orgId, identAutoOff, partyAutoOff],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-autooff', $4, $5, false, 'pending', 1, now(), now())`,
      [o.orgId, convAutoOff, o.emailConn, identAutoOff, partyAutoOff],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted)
       VALUES ($1, $2, $3, $4, 'email', 1, 'in', now(), now(), 'contact', 'Gửi giúp chị thông tin gói nhé.', true, true)`,
      [o.orgId, msgAutoOff, convAutoOff, o.emailConn],
    );
    await o.deal(partyAutoOff, 'Deal AutoOff', convAutoOff);
    const autoOffEval = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: { ...basePayload, conversationId: convAutoOff, messageId: msgAutoOff, partyId: partyAutoOff },
      },
    );
    expect(autoOffEval).toEqual({ outcome: 'staged_fallback', staged: 1, queued: 0, woken: 0 });
    const partyAutoOffGen = await o.party('Anh Bình AutoOff Gen', 'binh-autooff@khach.test');
    const identAutoOffGen = randomUUID();
    const convAutoOffGen = randomUUID();
    const msgAutoOffGen = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'binh-autooff@khach.test', 'Anh Bình', $3)`,
      [o.orgId, identAutoOffGen, partyAutoOffGen],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-autooff-gen', $4, $5, false, 'pending', 1, now(), now())`,
      [o.orgId, convAutoOffGen, o.emailConn, identAutoOffGen, partyAutoOffGen],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted)
       VALUES ($1, $2, $3, $4, 'email', 1, 'in', now(), now(), 'contact', 'Cho anh xin lịch triển khai.', true, true)`,
      [o.orgId, msgAutoOffGen, convAutoOffGen, o.emailConn],
    );
    const dealAutoOffGen = await o.deal(partyAutoOffGen, 'Deal AutoOff Gen', convAutoOffGen);
    let autoOffModelCalls = 0;
    const autoOffGen = await runDyBundleGenerate(
      {
        runtime: worker,
        dyBundleWriter: new DyBundleWriter(AI_CONFIG, async () => {
          autoOffModelCalls += 1;
          return { output: null };
        }),
        meter: systemMeter(worker, {}),
      },
      {
        orgId: o.orgId,
        bundleKey: `builtin:deal_inbound:manual-autooff:${msgAutoOffGen}:${dealAutoOffGen.id}`,
        sourceKind: 'deal_inbound',
        sourceId: msgAutoOffGen,
        dealId: dealAutoOffGen.id,
        partyId: partyAutoOffGen,
        conversationId: convAutoOffGen,
        sourceOccurredAt: new Date().toISOString(),
      },
    );
    expect(autoOffGen.outcome).toBe('staged_fallback');
    expect(autoOffModelCalls).toBe(0);

    // Regression (#9313): when >= 6 customer inbound messages exist before processing the earliest event (anchor outside top-5 kept context),
    // loadConversationInbound and verifyInboundBundleMessages must hash the exact same [sourceId, ...contextIds] set (no spurious CONTENT_CHANGED).
    await rows(`UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1`, [o.orgId]);
    const partySix = await o.party('Chị Nga Sáu Tin', 'nga-six@khach.test');
    const identSix = randomUUID();
    const convSix = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'nga-six@khach.test', 'Chị Nga', $3)`,
      [o.orgId, identSix, partySix],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-six-msgs', $4, $5, false, 'pending', 6, now(), now())`,
      [o.orgId, convSix, o.emailConn, identSix, partySix],
    );
    const sixMsgIds = Array.from({ length: 6 }, () => randomUUID());
    for (let i = 0; i < 6; i += 1) {
      await rows(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted)
         VALUES ($1, $2, $3, $4, 'email', $5, 'in', now(), now(), 'contact', $6, true, true)`,
        [o.orgId, sixMsgIds[i], convSix, o.emailConn, i + 1, `Tin nhắn thứ ${i + 1} của khách`],
      );
    }
    const dealSix = await o.deal(partySix, 'Deal Sáu Tin Nhắn', convSix);
    const evalSix = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: { ...basePayload, conversationId: convSix, messageId: sixMsgIds[0]!, partyId: partySix },
      },
    );
    expect(evalSix).toEqual({ outcome: 'queued_ai', staged: 0, queued: 1, woken: 0 });
    const genSixEvent = (
      await rows<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = 'crm.dy_bundle.generate_requested' AND payload ->> 'sourceId' = $2
         ORDER BY created_at DESC LIMIT 1`,
        [o.orgId, sixMsgIds[0]!],
      )
    )[0]!;
    const sixWriter = new DyBundleWriter(AI_CONFIG, async () => ({
      output: {
        dealNoteSummary: 'Tổng hợp trao đổi mới nhất từ khách hàng.',
        dealNextStep: 'Phản hồi khách hàng',
        replySubject: null,
        replyBody: 'Chào anh/chị, bên em đã nhận đủ thông tin và sẽ phản hồi sớm ạ.',
        taskTitle: 'Theo dõi phản hồi khách hàng',
        taskDescription: null,
      },
      usage: { inputTokens: 90, outputTokens: 40 },
    }));
    const genSix = await runDyBundleGenerate(
      { runtime: worker, dyBundleWriter: sixWriter, meter: systemMeter(worker, {}) },
      { orgId: o.orgId, ...(genSixEvent.payload as Record<string, unknown>) } as Parameters<typeof runDyBundleGenerate>[1],
    );
    expect(genSix).toEqual({ outcome: 'staged_ai', created: true });
    const listedSix = await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: dealSix.id, status: 'pending' });
    expect(listedSix.bundles).toHaveLength(1);
    const approvedSix = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: listedSix.bundles[0]!.id,
      applyItems: ['deal_note'],
    });
    expect(approvedSix.bundle.status).toBe('partially_applied');
  });

  it('dispatches real-time zero-PII wake and suppresses duplicate built-in LLM generation when external sales wake grant is active', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Anh Dũng External', 'dung@partner.test');
    const identId = randomUUID();
    const convId = randomUUID();
    const msgId = randomUUID();

    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'dung@partner.test', 'Anh Dũng', $3)`,
      [o.orgId, identId, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at, subject)
       VALUES ($1, $2, $3, 'email', 'th-ext-1', $4, $5, false, 'new', 1, now(), now(), 'Bí mật báo giá')`,
      [o.orgId, convId, o.emailConn, identId, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (
         org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted
       ) VALUES ($1, $2, $3, $4, 'email', 1, 'in', now() - interval '20 minutes', now() - interval '20 minutes', 'contact', 'CANARY_PII_0901234567 xin báo giá', true, true)`,
      [o.orgId, msgId, convId, o.emailConn],
    );
    await o.deal(partyId, 'Deal External Dy', convId);

    // Non-sales ('marketing') and unassigned (NULL) company grants holding wake + engage.write MUST NOT match mcp_sales_wake_targets or suppress built-in Dy bundles.
    const marketingGrantId = randomUUID();
    const unassignedGrantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, coworker)
       VALUES ($1, $2, $3, $4, 'External Uy', 'uy.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', 'marketing'),
              ($1, $6, $3, $7, 'Unassigned Grant', 'unassigned.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $8, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [o.orgId, marketingGrantId, o.owner, `client-${marketingGrantId}`, `oauth-${marketingGrantId}`, unassignedGrantId, `client-${unassignedGrantId}`, `oauth-${unassignedGrantId}`],
    );
    for (const nonSalesGrant of [marketingGrantId, unassignedGrantId]) {
      const m = makeWakeSecret(vault, o.orgId, nonSalesGrant);
      await o.exec(o.owner, 'kernel.mcp.wake.set', {
        grantId: nonSalesGrant,
        url: 'https://hooks.example.com/other-wake',
        credential: m.credential,
        schedule: 'off',
        enabled: true,
      });
    }
    const salesTargetsBefore = await worker.query<string[]>(
      'kernel.mcp.wake.sales_targets',
      {},
      { actor: { type: 'system', component: 'crm.dy_bundle.eval' }, orgId: o.orgId },
    );
    expect(salesTargetsBefore).toEqual([]);

    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, coworker)
       VALUES ($1, $2, $3, $4, 'External Dy', 'ext.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', 'sales')`,
      [o.orgId, grantId, o.owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const made = makeWakeSecret(vault, o.orgId, grantId);
    await o.exec(o.owner, 'kernel.mcp.wake.set', {
      grantId,
      url: 'https://hooks.example.com/dy-wake',
      credential: made.credential,
      schedule: 'off',
      enabled: true,
    });

    const dispatched: Array<{ orgId: string; id: string }> = [];
    const res = await runDyBundleEval(
      {
        runtime: worker,
        hasAiWriter: true,
        wakeEnabled: true,
        sendWake: async (job) => {
          dispatched.push(job);
        },
      },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: {
          conversationId: convId,
          messageId: msgId,
          kind: 'email',
          provider: 'email',
          partyId,
          occurredAt: new Date(Date.now() - 20 * 60_000).toISOString(),
          isAutoReply: false,
          fromBot: false,
          senderVerified: true,
          isHistorySync: false,
        },
      },
    );

    expect(res).toEqual({ outcome: 'external_wake_dispatched', staged: 0, queued: 0, woken: 1 });
    expect(dispatched).toHaveLength(1);
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id IN ($2, $3)`, [o.orgId, marketingGrantId, unassignedGrantId]))[0]?.n).toBe(0);

    // Same-day subsequent inbound message (different messageId) still dispatches its own real-time wake cleanly.
    const msgId2 = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (
         org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted
       ) VALUES ($1, $2, $3, $4, 'email', 2, 'in', now(), now(), 'contact', 'Cho anh hỏi thêm tiến độ', true, true)`,
      [o.orgId, msgId2, convId, o.emailConn],
    );
    const res2 = await runDyBundleEval(
      {
        runtime: worker,
        hasAiWriter: true,
        wakeEnabled: true,
        sendWake: async (job) => {
          dispatched.push(job);
        },
      },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: {
          conversationId: convId,
          messageId: msgId2,
          kind: 'email',
          provider: 'email',
          partyId,
          occurredAt: new Date().toISOString(),
          isAutoReply: false,
          fromBot: false,
          senderVerified: true,
          isHistorySync: false,
        },
      },
    );
    expect(res2).toEqual({ outcome: 'external_wake_dispatched', staged: 0, queued: 0, woken: 1 });
    expect(dispatched).toHaveLength(2);
    // Suppressed built-in LLM generation: 0 bundles staged and 0 generate events queued.
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_crm.dy_action_bundle WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'crm.dy_bundle.generate_requested'`, [o.orgId]))[0]?.n).toBe(0);

    const deliveries = await rows<{ type: string; body: Record<string, unknown> }>(
      `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 ORDER BY created_at ASC`,
      [o.orgId, grantId],
    );
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]?.type).toBe('engage.conversation_new');
    expect(deliveries[0]?.body.data).toEqual({
      conversation_id: convId,
      kind: 'email',
      since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(JSON.stringify(deliveries[0]?.body)).not.toContain('CANARY_PII');
    expect(JSON.stringify(deliveries[0]?.body)).not.toContain('dung@partner.test');

    // Periodic engageWakeFeed sweep shares the initial conversation_new key so it never double-wakes the same thread.
    const feedItems = await engageWakeFeed(worker).read(
      { orgId: o.orgId, grantId, userId: o.owner },
      { kind: 'company', scopes: ['ludy.read', 'ludy.engage.write'], appsOff: ['email', 'ads'], unansweredHours: 4, replyWindowHours: 3, quoteDays: 5 },
    );
    const convNewItem = feedItems.find((i) => i.type === 'engage.conversation_new' && i.data.conversation_id === convId);
    expect(convNewItem).toBeDefined();
    const dupWakeId = randomUUID();
    const dupEnqueue = await worker.execute<{ stored: boolean }>(
      'kernel.mcp.wake.enqueue',
      {
        id: dupWakeId,
        grantId,
        type: convNewItem!.type,
        body: wakeEvent({
          id: dupWakeId,
          type: convNewItem!.type,
          created_at: new Date().toISOString(),
          org: o.orgId,
          grant: grantId,
          data: convNewItem!.data,
        }),
        keys: [convNewItem!.key],
      },
      { actor: { type: 'system', component: 'kernel.mcp.wake' }, orgId: o.orgId },
    );
    expect(dupEnqueue.stored).toBe(false);

    // When engageWakeFeed has already woken a thread today, re-evaluating msgId reports suppressed_external_wake without double-drafting.
    const alreadyWokenRes = await runDyBundleEval(
      {
        runtime: worker,
        hasAiWriter: true,
        wakeEnabled: true,
        sendWake: async () => undefined,
      },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: {
          conversationId: convId,
          messageId: msgId,
          kind: 'email',
          provider: 'email',
          partyId,
          occurredAt: new Date(Date.now() - 20 * 60_000).toISOString(),
          isAutoReply: false,
          fromBot: false,
          senderVerified: true,
          isHistorySync: false,
        },
      },
    );
    expect(alreadyWokenRes).toEqual({ outcome: 'suppressed_external_wake', staged: 0, queued: 0, woken: 0 });
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_crm.dy_action_bundle WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);

    // Meeting published also suppresses duplicate built-in LLM generation when external sales grant is active.
    const meetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Demo External', 'vi', now() - interval '2 hours', now() - interval '1 hour', 1200, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, meetingId, o.owner],
    );
    const dealOpen = await rows<{ id: string }>(`SELECT id FROM ludy_crm.deal WHERE org_id = $1 LIMIT 1`, [o.orgId]);
    await rows(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`, [
      o.orgId,
      meetingId,
      dealOpen[0]!.id,
      o.owner,
    ]);
    await o.exec(o.owner, 'meetings.summary.save', {
      meetingId,
      summary: 'Tóm tắt họp với khách.',
      decisions: ['Chốt thử nghiệm'],
    });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId, confirmed: true });
    const pubEv = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2 LIMIT 1`,
      [o.orgId, MINUTES_PUBLISHED_EVENT],
    );
    const meetingSuppressed = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: true, sendWake: async () => undefined },
      { orgId: o.orgId, eventId: pubEv[0]!.id, sourceKind: 'meeting_published' },
    );
    expect(meetingSuppressed).toEqual({ outcome: 'suppressed_external_wake', staged: 0, queued: 0, woken: 1 });
  });

  it('supports MCP ludy_propose_bundle, hidden-thread ACL, dismiss, SQL immutability, TTL expiry, and PDPL erasure', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Chị Thảo', 'thao9313@khach.test');
    const identId = randomUUID();
    const convVisible = randomUUID();
    const convHidden = randomUUID();
    const connRestricted = randomUUID();

    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, 'Restricted Direct Page', $4)`,
      [o.orgId, connRestricted, `restricted-${o.orgId.slice(0, 8)}`, o.owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by)
       VALUES ($1, $2, 'desk.agent', $3)`,
      [o.orgId, o.member, o.owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.channel_access (org_id, channel_connection_id, user_id, created_by)
       VALUES ($1, $2, $3, $4)`,
      [o.orgId, o.emailConn, o.member, o.owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'thao9313@khach.test', 'Chị Thảo', $3)`,
      [o.orgId, identId, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-vis', $4, $5, false, 'pending', 1, now(), now()),
              ($1, $6, $7, 'direct', 'th-hid', $4, $5, false, 'pending', 1, now(), now())`,
      [o.orgId, convVisible, o.emailConn, identId, partyId, convHidden, connRestricted],
    );
    const deal = await o.deal(partyId, 'Cơ hội Chị Thảo', convVisible);

    const engageGrant = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, coworker)
       VALUES ($1, $2, $3, $4, 'External Dy', 'ext.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', 'sales')`,
      [o.orgId, engageGrant, o.owner, `client-eng-${engageGrant}`, `oauth-eng-${engageGrant}`],
    );
    const engageActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: {
        grantId: engageGrant,
        clientId: `client-eng-${engageGrant}`,
        clientName: 'External Dy',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company',
      },
    };

    // MCP proposes bundle on visible conversation -> created: true, then idempotent created: false.
    const sourceId = randomUUID();
    const visibleSnapToken = await convSnapToken(o.orgId, engageActor, convVisible);
    const firstMcp = await rt.execute<{ id: string; dealId: string; status: string; created: boolean }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convVisible,
        sourceKind: 'deal_inbound',
        sourceId,
        sourceSnapshotToken: visibleSnapToken,
        idempotencyKey: 'ext-run-key-1',
        agent_run_ref: 'run-ext-1',
        wake_event_id: 'wake-ext-1',
        dealNote: {
          summary: 'Khách thao9313@khach.test yêu cầu gửi hợp đồng mẫu.',
          nextStep: 'Gửi hợp đồng mẫu cho Chị Thảo',
          dueOn: '2030-07-01',
        },
        replyDraft: {
          subject: 'Hợp đồng mẫu',
          body: 'Em gửi Chị Thảo bản hợp đồng mẫu tham khảo ạ.',
          conversationId: convVisible,
        },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    expect(firstMcp).toMatchObject({ dealId: deal.id, status: 'pending', created: true });

    const secondMcp = await rt.execute<{ id: string; created: boolean }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convVisible,
        sourceKind: 'deal_inbound',
        sourceId,
        sourceSnapshotToken: visibleSnapToken,
        idempotencyKey: 'ext-run-key-1',
        dealNote: {
          summary: 'Duplicate retry',
          nextStep: null,
          dueOn: null,
        },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    expect(secondMcp).toEqual({ id: firstMcp.id, dealId: deal.id, status: 'pending', created: false });

    // Stage a hidden direct-thread bundle -> owner sees both; member lacking direct.read only sees visible email bundle.
    const hiddenSnapToken = await convSnapToken(o.orgId, engageActor, convHidden);
    // Forged or cross-conversation snapshot tokens fail closed with 409 CONTENT_CHANGED.
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: deal.id,
          conversationId: convVisible,
          sourceKind: 'deal_inbound',
          sourceId,
          sourceSnapshotToken: `dy_snap_v1:${'f'.repeat(64)}`,
          idempotencyKey: 'ext-forged-conv-token',
          dealNote: { summary: 'Forged token rejected', nextStep: null, dueOn: null },
        },
        { actor: engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: deal.id,
          conversationId: convVisible,
          sourceKind: 'deal_inbound',
          sourceId,
          sourceSnapshotToken: hiddenSnapToken,
          idempotencyKey: 'ext-cross-conv-token',
          dealNote: { summary: 'Cross-conversation token rejected', nextStep: null, dueOn: null },
        },
        { actor: engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });
    await rt.execute(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convHidden,
        sourceKind: 'deal_inbound',
        sourceId: randomUUID(),
        sourceSnapshotToken: hiddenSnapToken,
        idempotencyKey: 'ext-run-hidden',
        proposedTask: { title: 'Kiểm tra tin nhắn riêng', description: null, dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );

    // MCP meeting_published gating: private/attendees-only or unpublished meetings return 404; org-visible published linked meetings pass.
    const privateMeetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Private Meeting', 'vi', now() - interval '2 hours', now() - interval '1 hour', 900, $3,
                 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, privateMeetingId, o.owner],
    );
    await rows(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`, [
      o.orgId,
      privateMeetingId,
      deal.id,
      o.owner,
    ]);
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: privateMeetingId, summary: 'Private summary', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: privateMeetingId, confirmed: true });
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: deal.id,
          sourceKind: 'meeting_published',
          sourceId: privateMeetingId,
          sourceSnapshotToken: await meetingSnapToken(o.orgId, engageActor, deal.id, privateMeetingId),
          idempotencyKey: 'ext-private-meeting',
          proposedTask: { title: 'Should fail on attendees meeting', description: null, dueOn: null },
        },
        { actor: engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    const ownerBundles = await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: deal.id });
    const memberBundles = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: deal.id });
    expect(ownerBundles.bundles).toHaveLength(2);
    expect(memberBundles.bundles).toHaveLength(1);
    expect(memberBundles.bundles[0]?.id).toBe(firstMcp.id);

    // Provenance stored cleanly in DB as tainted + ai_grant_id stamped.
    const storedRow = (
      await rows<{ origin: string; coworker: string; tainted: boolean; ai_grant_id: string; agent_run_ref: string; wake_event_id: string }>(
        `SELECT origin, coworker, tainted, ai_grant_id, agent_run_ref, wake_event_id
         FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, firstMcp.id],
      )
    )[0]!;
    expect(storedRow).toEqual({
      origin: 'mcp',
      coworker: 'sales',
      tainted: true,
      ai_grant_id: engageGrant,
      agent_run_ref: 'run-ext-1',
      wake_event_id: 'wake-ext-1',
    });

    // Dismiss hidden bundle; re-approving fails.
    const hiddenId = ownerBundles.bundles.find((b) => b.id !== firstMcp.id)!.id;
    const dismissed = await o.exec<{ bundle: { status: string } }>(o.owner, 'crm.dy_bundle.dismiss', { bundleId: hiddenId });
    expect(dismissed.bundle.status).toBe('dismissed');
    await expect(o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: hiddenId })).rejects.toMatchObject({ status: 409 });

    // Approving with mismatched edits.replyDraft.conversationId rejects with CONVERSATION_MISMATCH (409).
    await expect(
      o.exec(o.owner, 'crm.dy_bundle.approve', {
        bundleId: firstMcp.id,
        applyItems: ['reply_draft'],
        edits: {
          replyDraft: {
            subject: 'Hợp đồng mẫu',
            body: 'Đổi hội thoại đích',
            conversationId: convHidden,
          },
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONVERSATION_MISMATCH' });

    // Reassigning a deal's customer before approval fails closed with DEAL_PARTY_CHANGED (409).
    const otherParty = await o.party('Khách Khác', 'other9313@khach.test');
    const convReassign = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-reassign', $4, $5, false, 'pending', 1, now(), now())`,
      [o.orgId, convReassign, o.emailConn, identId, partyId],
    );
    const reassignDeal = await o.deal(partyId, 'Deal Reassign Check', convReassign);
    const reassignStage = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: reassignDeal.id,
        conversationId: convReassign,
        sourceKind: 'deal_inbound',
        sourceId: randomUUID(),
        sourceSnapshotToken: await convSnapToken(o.orgId, engageActor, convReassign),
        idempotencyKey: 'ext-reassign-check',
        proposedTask: { title: 'Gọi khách cũ', description: null, dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.deal.update', {
      dealId: reassignDeal.id,
      version: reassignDeal.version,
      partyId: otherParty,
      title: reassignDeal.title,
      amount: reassignDeal.amount,
      expectedClose: reassignDeal.expectedClose,
      ownerUserId: reassignDeal.ownerUserId,
    });
    await expect(
      o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: reassignStage.id }),
    ).rejects.toMatchObject({ status: 409, code: 'DEAL_PARTY_CHANGED' });

    // Deleting a conversation scrubs derived deal_inbound bundle items to [đã xóa] and dismisses it automatically via FK cascade trigger.
    const fkConv = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-fk-delete', $4, $5, false, 'pending', 1, now(), now())`,
      [o.orgId, fkConv, o.emailConn, identId, partyId],
    );
    const fkBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: fkConv,
        sourceKind: 'deal_inbound',
        sourceId: randomUUID(),
        sourceSnapshotToken: await convSnapToken(o.orgId, engageActor, fkConv),
        idempotencyKey: 'ext-fk-scrub-check',
        dealNote: { summary: 'Thông tin nhạy cảm khách hàng từ email', nextStep: null, dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    await rows(`DELETE FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`, [o.orgId, fkConv]);
    const afterFkDelete = (
      await rows<{ status: string; conversation_id: string | null; items: unknown }>(
        `SELECT status, conversation_id, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, fkBundle.id],
      )
    )[0]!;
    expect(afterFkDelete.status).toBe('dismissed');
    expect(afterFkDelete.conversation_id).toBeNull();
    expect(JSON.stringify(afterFkDelete.items)).toContain('[đã xóa]');
    expect(JSON.stringify(afterFkDelete.items)).not.toContain('Thông tin nhạy cảm');

    // TTL expiry pass marks expired pending bundles without touching fresh ones.
    const ttlMeetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Expired Bundle Meeting', 'vi', now() - interval '16 days', now() - interval '15 days', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, ttlMeetingId, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, ttlMeetingId, deal.id, o.owner],
    );
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: ttlMeetingId, summary: 'Biên bản họp kiểm tra TTL', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: ttlMeetingId, confirmed: true });

    const expiredStage = await worker.execute<{ bundle: { id: string } }>(
      'crm.dy_bundle.stage',
      {
        dealId: deal.id,
        partyId,
        conversationId: null,
        sourceKind: 'meeting_published',
        sourceId: ttlMeetingId,
        sourceOccurredAt: new Date(Date.now() - 15 * DAY_MS).toISOString(),
        idempotencyKey: 'ttl-expire-test',
        items: {
          dealNote: { summary: 'Bundle quá hạn', nextStep: null, dueOn: null },
          replyDraft: null,
          proposedTask: null,
        },
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.test' }, orgId: o.orgId },
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `UPDATE ludy_crm.dy_action_bundle
            SET expires_at = now() - interval '1 day',
                created_at = now() - interval '15 days',
                updated_at = now() - interval '15 days'
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, expiredStage.bundle.id],
      );
      await c.query('COMMIT');
    });

    const sweepRes = await sweepExpiredDyBundles({ runtime: worker, workerDb });
    expect(sweepRes.expired).toBeGreaterThanOrEqual(1);
    const expiredStatus = (
      await rows<{ status: string }>(`SELECT status FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        expiredStage.bundle.id,
      ])
    )[0]?.status;
    expect(expiredStatus).toBe('expired');
    const stillPending = (
      await rows<{ status: string }>(`SELECT status FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        firstMcp.id,
      ])
    )[0]?.status;
    expect(stillPending).toBe('pending');

    // PDPL erasure redacts and dismisses remaining pending bundle for Chị Thảo and unlinks conversation_id.
    const erased = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: 'thao9313@khach.test' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.some((e) => e.column === 'ludy_crm.dy_action_bundle.items' && e.rows >= 1)).toBe(true);
    const afterErase = (
      await rows<{ status: string; conversation_id: string | null; items: unknown }>(
        `SELECT status, conversation_id, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, firstMcp.id],
      )
    )[0]!;
    expect(afterErase.status).toBe('dismissed');
    expect(afterErase.conversation_id).toBeNull();
    expect(JSON.stringify(afterErase.items)).toContain('[đã xóa]');
  });

  it('paginates crm.dy_bundle.list past hidden meetings and applies admin/owner PDPL Pass 1 and Pass 2 bundle erasure (#9313)', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Chị Lan 9313', 'lan9313@khach.test');
    const identId = randomUUID();
    const convEmail = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'lan9313@khach.test', 'Chị Lan', $3)`,
      [o.orgId, identId, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'th-page-vis', $4, $5, false, 'pending', 1, now(), now())`,
      [o.orgId, convEmail, o.emailConn, identId, partyId],
    );
    const deal = await o.deal(partyId, 'Deal Pagination & ACL', convEmail);

    const orgMeetingId = randomUUID();
    const privMeetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Org Meeting', 'vi', now() - interval '3 hours', now() - interval '2 hours', 900, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365),
                ($1, $4, 'Private Meeting', 'vi', now() - interval '2 hours', now() - interval '1 hour', 900, $3,
                 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, orgMeetingId, o.owner, privMeetingId],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by)
       VALUES ($1, $2, $3, $4), ($1, $5, $3, $4)`,
      [o.orgId, orgMeetingId, deal.id, o.owner, privMeetingId],
    );
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: orgMeetingId, summary: 'Org public meeting summary', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: orgMeetingId, confirmed: true });
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: privMeetingId, summary: 'Confidential attendees summary', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: privMeetingId, confirmed: true });

    const engageGrant = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, coworker)
       VALUES ($1, $2, $3, $4, 'External Dy', 'ext.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', 'sales')`,
      [o.orgId, engageGrant, o.owner, `client-pg-${engageGrant}`, `oauth-pg-${engageGrant}`],
    );
    const engageActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: {
        grantId: engageGrant,
        clientId: `client-pg-${engageGrant}`,
        clientName: 'External Dy',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company',
      },
    };

    // crm.mcp.deal_context returns publishedMeetings: [] unless optional org-visible meetingId is passed.
    const dealCtxNoMeeting = await rt.query<{ publishedMeetings: unknown[] }>(
      'crm.mcp.deal_context',
      { dealId: deal.id },
      { actor: engageActor, orgId: o.orgId },
    );
    expect(dealCtxNoMeeting.publishedMeetings).toEqual([]);
    const dealCtxPrivMeeting = await rt.query<{ publishedMeetings: unknown[] }>(
      'crm.mcp.deal_context',
      { dealId: deal.id, meetingId: privMeetingId },
      { actor: engageActor, orgId: o.orgId },
    );
    expect(dealCtxPrivMeeting.publishedMeetings).toEqual([]);
    const orgMeetingSnap = await meetingSnapToken(o.orgId, engageActor, deal.id, orgMeetingId);
    expect(orgMeetingSnap).toMatch(/^dy_snap_v1:[0-9a-f]{64}$/);
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: deal.id,
          sourceKind: 'meeting_published',
          sourceId: orgMeetingId,
          sourceSnapshotToken: `dy_snap_v1:${'f'.repeat(64)}`,
          idempotencyKey: 'ext-forged-meeting-token',
          dealNote: { summary: 'Forged meeting token rejected', nextStep: null, dueOn: null },
        },
        { actor: engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });
    // Org-visible published meeting succeeds via crm.mcp.dy_bundle_stage.
    const orgMeetingBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        sourceKind: 'meeting_published',
        sourceId: orgMeetingId,
        sourceSnapshotToken: orgMeetingSnap,
        idempotencyKey: 'ext-org-meeting-ok',
        dealNote: { summary: 'Ghi chú công khai sau họp công ty', nextStep: 'Gửi đề xuất công khai', dueOn: null },
        proposedTask: { title: 'Chuẩn bị tài liệu họp công khai', description: 'Tài liệu công khai cho khách', dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );

    const emailConvToken = await convSnapToken(o.orgId, engageActor, convEmail);
    const inboundBundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convEmail,
        sourceKind: 'deal_inbound',
        sourceId: randomUUID(),
        sourceSnapshotToken: emailConvToken,
        idempotencyKey: 'ext-inbound-acl-secret',
        dealNote: { summary: 'SECRET_THREAD_BODY_9313 cần bảo mật', nextStep: 'SECRET_NEXT_STEP_9313', dueOn: null },
        replyDraft: { subject: 'SECRET_SUBJECT_9313', body: 'SECRET_REPLY_9313', conversationId: convEmail },
        proposedTask: { title: 'SECRET_TASK_TITLE_9313', description: 'SECRET_TASK_DESC_9313', dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );

    // Backdate visible bundles behind 55 newer hidden attendees-only meeting bundles.
    await rows(
      `UPDATE ludy_crm.dy_action_bundle SET created_at = now() - interval '2 hours' WHERE org_id = $1 AND id = $2`,
      [o.orgId, orgMeetingBundle.id],
    );
    await rows(
      `UPDATE ludy_crm.dy_action_bundle SET created_at = now() - interval '3 hours' WHERE org_id = $1 AND id = $2`,
      [o.orgId, inboundBundle.id],
    );
    for (let i = 0; i < 55; i += 1) {
      const hid = randomUUID();
      await rows(
        `INSERT INTO ludy_crm.dy_action_bundle (
           org_id, id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at,
           idempotency_key, origin, coworker, tainted, status, items, created_at, updated_at, expires_at
         ) VALUES ($1, $2, $3, $4, NULL, 'meeting_published', $5, now(), $6, 'builtin', 'sales', true, 'pending', $7::jsonb,
                   now() - make_interval(mins => $8), now() - make_interval(mins => $8), now() + interval '7 days')`,
        [
          o.orgId,
          hid,
          deal.id,
          partyId,
          privMeetingId,
          `priv-hidden-${i}`,
          JSON.stringify({
            dealNote: { summary: `SECRET_MEETING_SUMMARY_${i}`, nextStep: `SECRET_MEETING_NEXT_${i}`, dueOn: null },
            replyDraft: null,
            proposedTask: { title: `SECRET_MEETING_TASK_${i}`, description: `SECRET_MEETING_DESC_${i}`, dueOn: null },
          }),
          i + 1,
        ],
      );
    }

    // o.admin (email-readable, non-attendee of privMeetingId) paginates past all 55 hidden rows and receives both visible bundles;
    // o.member (without email channel access and non-attendee of privMeetingId) paginates past all 55 hidden rows and receives only orgMeetingBundle.
    const adminListed = await o.query<DyBundleListOutput>(o.admin, 'crm.dy_bundle.list', { dealId: deal.id, limit: 20 });
    expect(adminListed.bundles.map((b) => b.id)).toEqual([orgMeetingBundle.id, inboundBundle.id]);
    const memberListed = await o.query<DyBundleListOutput>(o.member, 'crm.dy_bundle.list', { dealId: deal.id, limit: 20 });
    expect(memberListed.bundles.map((b) => b.id)).toEqual([orgMeetingBundle.id]);

    // Product flow: approve inboundBundle & orgMeetingBundle before PDPL erasure pass (restricted SQL RLS, export ACL & task withholding live in test/invariant/crm-dy-bundle-security.db.test.ts).
    const approvedInbound = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: inboundBundle.id,
      applyItems: ['deal_note', 'reply_draft', 'proposed_task'],
    });
    expect(approvedInbound.replyDraft?.body).toBe('SECRET_REPLY_9313');
    const approvedOrg = await o.exec<DyBundleApproveOutput>(o.owner, 'crm.dy_bundle.approve', {
      bundleId: orgMeetingBundle.id,
      applyItems: ['deal_note', 'proposed_task'],
    });
    expect(approvedOrg.dealNoteTaskId).toBeTruthy();

    // Direct admin PDPL redaction SQL (without RETURNING) succeeds under dy_action_bundle_read + dy_action_bundle_guard(),
    // and owner kernel.personal_data.erase cleanly redacts & unlinks all remaining lan9313 bundles.
    const adminPendingInbound = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convEmail,
        sourceKind: 'deal_inbound',
        sourceId: randomUUID(),
        sourceSnapshotToken: emailConvToken,
        idempotencyKey: 'ext-admin-guard-redact',
        dealNote: { summary: 'Pending inbound kiểm tra admin guard', nextStep: null, dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    const adminAppClient = new pg.Client({ connectionString: appUrl });
    await adminAppClient.connect();
    try {
      await adminAppClient.query('BEGIN');
      await adminAppClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        o.orgId,
        contextToken(o.admin, o.orgId),
      ]);
      await adminAppClient.query(
        `UPDATE ludy_crm.dy_action_bundle
            SET items = '{"dealNote":{"summary":"[đã xóa]","nextStep":null,"dueOn":null},"replyDraft":null,"proposedTask":null}'::jsonb,
                conversation_id = NULL,
                status = 'dismissed',
                decided_at = now(),
                updated_at = now()
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, adminPendingInbound.id],
      );
      await adminAppClient.query('COMMIT');
    } finally {
      await adminAppClient.end();
    }
    const adminErasedRow = (
      await rows<{ status: string; conversation_id: string | null; items: unknown }>(
        `SELECT status, conversation_id, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, adminPendingInbound.id],
      )
    )[0]!;
    expect(adminErasedRow.status).toBe('dismissed');
    expect(adminErasedRow.conversation_id).toBeNull();
    expect(JSON.stringify(adminErasedRow.items)).toContain('[đã xóa]');

    const secondInbound = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: convEmail,
        sourceKind: 'deal_inbound',
        sourceId: randomUUID(),
        sourceSnapshotToken: emailConvToken,
        idempotencyKey: 'ext-owner-erase-pending',
        dealNote: { summary: 'Pending inbound trước khi owner xóa PDPL', nextStep: null, dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    const otherPartyId = await o.party('Anh Bình 9313', 'binh9313@khach.test');
    const otherDeal = await o.deal(otherPartyId, 'Deal Pass 2 PDPL');
    const otherMeetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'Other Org Meeting', 'vi', now() - interval '2 hours', now() - interval '1 hour', 600, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, otherMeetingId, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, otherMeetingId, otherDeal.id, o.owner],
    );
    await o.exec(o.owner, 'meetings.summary.save', { meetingId: otherMeetingId, summary: 'Trao đổi nội bộ cho deal thứ hai', decisions: [] });
    await o.exec(o.owner, 'meetings.result.publish', { meetingId: otherMeetingId, confirmed: true });
    const otherMeetingSnap = await meetingSnapToken(o.orgId, engageActor, otherDeal.id, otherMeetingId);
    // Cross-meeting snapshot token fails closed with 409 CONTENT_CHANGED.
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: otherDeal.id,
          sourceKind: 'meeting_published',
          sourceId: otherMeetingId,
          sourceSnapshotToken: orgMeetingSnap,
          idempotencyKey: 'ext-cross-meeting-token',
          dealNote: { summary: 'Cross-meeting token rejected', nextStep: null, dueOn: null },
        },
        { actor: engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });
    const otherPartyPass2Bundle = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: otherDeal.id,
        sourceKind: 'meeting_published',
        sourceId: otherMeetingId,
        sourceSnapshotToken: otherMeetingSnap,
        idempotencyKey: 'ext-pass2-other-party-mention',
        dealNote: { summary: 'Phối hợp với lan9313@khach.test về tiến độ', nextStep: null, dueOn: null },
        proposedTask: { title: 'Rà soát điều khoản chung', description: 'Không chứa thông tin riêng tư', dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    const ownerErased = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: 'lan9313@khach.test' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(ownerErased.erased.some((e) => e.column === 'ludy_crm.dy_action_bundle.items' && e.rows >= 2)).toBe(true);
    const erasedRow = (
      await rows<{
        status: string;
        conversation_id: string | null;
        source_id: string;
        source_version: string | null;
        context_message_ids: string[];
        idempotency_key: string | null;
        items: unknown;
      }>(
        `SELECT status, conversation_id, source_id, source_version, context_message_ids, idempotency_key, items
           FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, secondInbound.id],
      )
    )[0]!;
    expect(erasedRow.status).toBe('dismissed');
    expect(erasedRow.conversation_id).toBeNull();
    expect(erasedRow.source_id).toBe(DY_BUNDLE_ERASED_SOURCE_ID);
    expect(erasedRow.source_version).toBeNull();
    expect(erasedRow.context_message_ids).toEqual([]);
    expect(erasedRow.idempotency_key).toBeNull();
    expect(JSON.stringify(erasedRow.items)).toContain('[đã xóa]');
    const erasedAppliedRow = (
      await rows<{
        status: string;
        conversation_id: string | null;
        source_id: string;
        source_version: string | null;
        context_message_ids: string[];
        idempotency_key: string | null;
        items: unknown;
      }>(
        `SELECT status, conversation_id, source_id, source_version, context_message_ids, idempotency_key, items
           FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, inboundBundle.id],
      )
    )[0]!;
    expect(erasedAppliedRow.status).toBe('applied');
    expect(erasedAppliedRow.conversation_id).toBeNull();
    expect(erasedAppliedRow.source_id).toBe(DY_BUNDLE_ERASED_SOURCE_ID);
    expect(erasedAppliedRow.source_version).toBeNull();
    expect(erasedAppliedRow.context_message_ids).toEqual([]);
    expect(erasedAppliedRow.idempotency_key).toBeNull();
    expect(JSON.stringify(erasedAppliedRow.items)).toContain('[đã xóa]');
    const pass2Row = (
      await rows<{
        status: string;
        source_id: string;
        idempotency_key: string | null;
        items: { dealNote?: { summary?: string }; proposedTask?: { title?: string } };
      }>(
        `SELECT status, source_id, idempotency_key, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = $2`,
        [o.orgId, otherPartyPass2Bundle.id],
      )
    )[0]!;
    expect(pass2Row.status).toBe('pending');
    expect(pass2Row.source_id).toBe(otherMeetingId);
    expect(pass2Row.idempotency_key).not.toBeNull();
    expect(pass2Row.items.dealNote?.summary).toContain('[đã xóa]');
    expect(pass2Row.items.dealNote?.summary).not.toContain('lan9313@khach.test');
    expect(pass2Row.items.proposedTask?.title).toBe('Rà soát điều khoản chung');
  });

  it('invalidates superseded pending bundles on new customer inbound message, keeps AI debounce, and blocks mid-AI stale staging', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Chị Thảo Đổi Yêu Cầu', 'thao-supersede@khach.test');
    const nowMs = Date.now();
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fbConn,
        events: [
          {
            kind: 'direct',
            threadId: 'th-sup-1',
            messageId: 'ext-sup-a',
            direction: 'in',
            contact: { id: 'fb-sup-thao', name: 'Chị Thảo' },
            text: 'Đặt giúp chị 500 hộp gói tiêu chuẩn nhé.',
            at: new Date(nowMs - 180_000).toISOString(),
            verified: true,
          },
          {
            kind: 'direct',
            threadId: 'th-sup-race',
            messageId: 'ext-sup-race-1',
            direction: 'in',
            contact: { id: 'fb-sup-race', name: 'Chị Thảo Race' },
            text: 'Báo giá giúp chị 300 hộp gói tiêu chuẩn nhé.',
            at: new Date(nowMs - 180_000).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: { type: 'system', component: 'test-sup-ingest-init' }, orgId: o.orgId },
    );

    const msgs = await rows<{ id: string; conversation_id: string; external_message_id: string }>(
      `SELECT id, conversation_id, external_message_id
         FROM ludy_kernel.conversation_message
        WHERE org_id = $1 AND external_message_id = ANY($2::text[])`,
      [o.orgId, ['ext-sup-a', 'ext-sup-race-1']],
    );
    const msgA = msgs.find((r) => r.external_message_id === 'ext-sup-a')!;
    const msgRace1 = msgs.find((r) => r.external_message_id === 'ext-sup-race-1')!;
    await rows(
      `UPDATE ludy_kernel.conversation
          SET id = id, party_id = $2, party_linked_by = 'person', sender_unverified = false
        WHERE org_id = $1 AND id = ANY($3::uuid[])`,
      [o.orgId, partyId, [msgA.conversation_id, msgRace1.conversation_id]],
    );
    const deal = await o.deal(partyId, 'Deal Superseded Inbound', msgA.conversation_id);
    const dealRace = await o.deal(partyId, 'Deal Mid-AI Race Inbound', msgRace1.conversation_id);

    const engageGrant = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, coworker)
       VALUES ($1, $2, $3, $4, 'External Dy', 'ext.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', 'sales')`,
      [o.orgId, engageGrant, o.owner, `client-sup-${engageGrant}`, `oauth-sup-${engageGrant}`],
    );
    const engageActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: {
        grantId: engageGrant,
        clientId: `client-sup-${engageGrant}`,
        clientName: 'External Dy',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company',
      },
    };

    // 1. Stage 1 already-applied MCP bundle (must stay applied) + 1 pending builtin bundle + 1 pending MCP bundle on th-sup-1.
    const supAToken = await convSnapToken(o.orgId, engageActor, msgA.conversation_id);
    const preRaceToken = await convSnapToken(o.orgId, engageActor, msgRace1.conversation_id);
    const appliedRes = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: msgA.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: msgA.id,
        sourceSnapshotToken: supAToken,
        idempotencyKey: 'sup-applied-stays',
        dealNote: { summary: 'Đã ghi nhận yêu cầu ban đầu 500 hộp', nextStep: null, dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    await o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: appliedRes.id, applyItems: ['deal_note'] });

    const evalA = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: {
          conversationId: msgA.conversation_id,
          messageId: msgA.id,
          kind: 'direct',
          provider: 'facebook_page',
          partyId,
          occurredAt: new Date(nowMs - 180_000).toISOString(),
          isAutoReply: false,
          fromBot: false,
          senderVerified: true,
          isHistorySync: false,
        },
      },
    );
    expect(evalA).toEqual({ outcome: 'queued_ai', staged: 0, queued: 1, woken: 0 });
    const genEventA = (
      await rows<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'crm.dy_bundle.generate_requested' AND payload ->> 'sourceId' = $2
          ORDER BY created_at DESC LIMIT 1`,
        [o.orgId, msgA.id],
      )
    )[0]!;
    let writerCalls = 0;
    const writer = new DyBundleWriter(AI_CONFIG, async () => {
      writerCalls += 1;
      return {
        output: {
          dealNoteSummary: 'Khách đặt 500 hộp gói tiêu chuẩn.',
          dealNextStep: 'Chốt đơn 500 hộp',
          replySubject: null,
          replyBody: 'Em xác nhận đơn 500 hộp gói tiêu chuẩn của Chị Thảo ạ.',
          taskTitle: 'Đóng gói 500 hộp cho Chị Thảo',
          taskDescription: 'Chuẩn bị đơn 500 hộp.',
        },
        usage: { inputTokens: 80, outputTokens: 60 },
      };
    });
    const genResA = await runDyBundleGenerate(
      { runtime: worker, dyBundleWriter: writer, meter: systemMeter(worker, {}) },
      { orgId: o.orgId, ...(genEventA.payload as Record<string, unknown>) } as Parameters<typeof runDyBundleGenerate>[1],
    );
    expect(genResA).toEqual({ outcome: 'staged_ai', created: true });
    expect(writerCalls).toBe(1);

    const mcpPendingRes = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: deal.id,
        conversationId: msgA.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: msgA.id,
        sourceSnapshotToken: supAToken,
        idempotencyKey: 'sup-mcp-pending',
        proposedTask: { title: 'Gọi xác nhận đơn 500 hộp', description: null, dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );

    const pendingBefore = await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: deal.id, status: 'pending' });
    expect(pendingBefore.bundles).toHaveLength(2);
    const builtinBundleId = pendingBefore.bundles.find((b) => b.origin === 'builtin')!.id;

    // 2. Bot noise, unverified direct message, and old history-sync backfill MUST NOT invalidate valid pending bundles.
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fbConn,
        observedAt: new Date(nowMs - 5_000).toISOString(),
        events: [
          {
            kind: 'direct',
            threadId: 'th-sup-1',
            messageId: 'ext-sup-old-backfill',
            direction: 'in',
            contact: { id: 'fb-sup-thao', name: 'Chị Thảo' },
            text: 'Tin nhắn lịch sử từ hôm qua.',
            at: new Date(nowMs - DAY_MS).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: { type: 'system', component: 'test-sup-backfill' }, orgId: o.orgId },
    );
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fbConn,
        events: [
          {
            kind: 'direct',
            threadId: 'th-sup-1',
            messageId: 'ext-sup-bot-noise',
            direction: 'in',
            contact: { id: 'fb-sup-thao', name: 'Chị Thảo' },
            text: 'Tin nhắn tự động từ bot.',
            at: new Date(nowMs - 120_000).toISOString(),
            fromBot: true,
            verified: true,
          },
          {
            kind: 'direct',
            threadId: 'th-sup-1',
            messageId: 'ext-sup-unverified-noise',
            direction: 'in',
            contact: { id: 'fb-sup-thao', name: 'Chị Thảo' },
            text: 'Tin chưa xác minh.',
            at: new Date(nowMs - 110_000).toISOString(),
            verified: false,
          },
        ],
      },
      { actor: { type: 'system', component: 'test-sup-noise' }, orgId: o.orgId },
    );
    expect((await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: deal.id, status: 'pending' })).bundles).toHaveLength(2);

    // 3. New real customer inbound message B arrives within 10 minutes cancelling the 500-box order:
    //    both pending bundles (builtin + MCP) immediately become dismissed + scrubbed, applied bundle survives,
    //    list returns empty, approve rejects, and evaluating msgB keeps 10m AI debounce (0 extra LLM calls).
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fbConn,
        events: [
          {
            kind: 'direct',
            threadId: 'th-sup-1',
            messageId: 'ext-sup-b',
            direction: 'in',
            contact: { id: 'fb-sup-thao', name: 'Chị Thảo' },
            text: 'Khoan đã em ơi, hủy đơn 500 hộp giúp chị nhé!',
            at: new Date(nowMs - 60_000).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: { type: 'system', component: 'test-sup-ingest-b' }, orgId: o.orgId },
    );
    const msgB = (
      await rows<{ id: string }>(
        `SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = 'ext-sup-b'`,
        [o.orgId],
      )
    )[0]!;

    const afterMsgB = await rows<{ id: string; status: string; items: unknown }>(
      `SELECT id, status, items FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [appliedRes.id, builtinBundleId, mcpPendingRes.id]],
    );
    expect(afterMsgB.find((r) => r.id === appliedRes.id)?.status).toBe('applied');
    expect(JSON.stringify(afterMsgB.find((r) => r.id === appliedRes.id)?.items)).toContain('Đã ghi nhận yêu cầu ban đầu 500 hộp');
    for (const staleId of [builtinBundleId, mcpPendingRes.id]) {
      const row = afterMsgB.find((r) => r.id === staleId)!;
      expect(row.status).toBe('dismissed');
      expect(JSON.stringify(row.items)).not.toContain('500 hộp');
      expect(JSON.stringify(row.items)).toContain('[đã xóa]');
    }
    expect((await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: deal.id, status: 'pending' })).bundles).toEqual([]);
    await expect(o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: builtinBundleId })).rejects.toMatchObject({
      status: 409,
      code: 'BUNDLE_NOT_PENDING',
    });

    const evalB = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: {
          conversationId: msgA.conversation_id,
          messageId: msgB.id,
          kind: 'direct',
          provider: 'facebook_page',
          partyId,
          occurredAt: new Date(nowMs - 60_000).toISOString(),
          isAutoReply: false,
          fromBot: false,
          senderVerified: true,
          isHistorySync: false,
        },
      },
    );
    expect(evalB.outcome).toBe('skip_debounced');
    expect(writerCalls).toBe(1);

    // 4. Mid-AI generation race: msgRace2 arrives while DyBundleWriter is running on msgRace1 -> stage blocks saving cleanly.
    const evalRace1 = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      {
        orgId: o.orgId,
        eventId: randomUUID(),
        sourceKind: 'deal_inbound',
        payload: {
          conversationId: msgRace1.conversation_id,
          messageId: msgRace1.id,
          kind: 'direct',
          provider: 'facebook_page',
          partyId,
          occurredAt: new Date(nowMs - 180_000).toISOString(),
          isAutoReply: false,
          fromBot: false,
          senderVerified: true,
          isHistorySync: false,
        },
      },
    );
    expect(evalRace1).toEqual({ outcome: 'queued_ai', staged: 0, queued: 1, woken: 0 });
    const genRaceEvent = (
      await rows<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'crm.dy_bundle.generate_requested' AND payload ->> 'sourceId' = $2
          ORDER BY created_at DESC LIMIT 1`,
        [o.orgId, msgRace1.id],
      )
    )[0]!;
    const midAiWriter = new DyBundleWriter(AI_CONFIG, async (prompt) => {
      // Simulate customer msgRace2 arriving while AI is thinking.
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId: o.fbConn,
          events: [
            {
              kind: 'direct',
              threadId: 'th-sup-race',
              messageId: 'ext-sup-race-2',
              direction: 'in',
              contact: { id: 'fb-sup-race', name: 'Chị Thảo Race' },
              text: 'Hủy báo giá 300 hộp giúp chị nhé!',
              at: new Date(nowMs - 30_000).toISOString(),
              verified: true,
            },
          ],
        },
        { actor: { type: 'system', component: 'test-sup-mid-ai' }, orgId: o.orgId },
      );
      expect(prompt.prompt).toContain('300 hộp');
      return {
        output: {
          dealNoteSummary: 'Khách hỏi báo giá 300 hộp.',
          dealNextStep: 'Gửi báo giá 300 hộp',
          replySubject: null,
          replyBody: 'Em gửi báo giá 300 hộp ạ.',
          taskTitle: 'Gửi báo giá 300 hộp',
          taskDescription: null,
        },
        usage: { inputTokens: 80, outputTokens: 60 },
      };
    });
    const genRaceRes = await runDyBundleGenerate(
      { runtime: worker, dyBundleWriter: midAiWriter, meter: systemMeter(worker, {}) },
      { orgId: o.orgId, ...(genRaceEvent.payload as Record<string, unknown>) } as Parameters<typeof runDyBundleGenerate>[1],
    );
    expect(genRaceRes).toEqual({ outcome: 'skip_source_changed', created: false });
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND deal_id = $2`, [o.orgId, dealRace.id]))[0]?.n).toBe(0);

    // Stale sourceSnapshotToken (from before msgRace2) AND explicit stale sourceOccurredAt reject CONTENT_CHANGED (409),
    // while fresh sourceSnapshotToken + current trigger timestamp (even with sourceId=conversationId) succeeds.
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealRace.id,
          conversationId: msgRace1.conversation_id,
          sourceKind: 'deal_inbound',
          sourceId: msgRace1.id,
          sourceSnapshotToken: preRaceToken,
          idempotencyKey: 'sup-mcp-stale-snap-token',
          dealNote: { summary: 'Stale preRaceToken proposal', nextStep: null, dueOn: null },
        },
        { actor: engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });
    const postRaceToken = await convSnapToken(o.orgId, engageActor, msgRace1.conversation_id);
    await expect(
      rt.execute(
        'crm.mcp.dy_bundle_stage',
        {
          dealId: dealRace.id,
          conversationId: msgRace1.conversation_id,
          sourceKind: 'deal_inbound',
          sourceId: msgRace1.id,
          sourceOccurredAt: new Date(nowMs - 180_000).toISOString(),
          sourceSnapshotToken: postRaceToken,
          idempotencyKey: 'sup-mcp-stale-occurred-at',
          dealNote: { summary: 'Stale 300 hộp proposal', nextStep: null, dueOn: null },
        },
        { actor: engageActor, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONTENT_CHANGED' });
    const mcpCurrentConvStage = await rt.execute<{ created: boolean }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealRace.id,
        conversationId: msgRace1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: msgRace1.conversation_id,
        sourceOccurredAt: new Date(nowMs - 30_000).toISOString(),
        sourceSnapshotToken: postRaceToken,
        idempotencyKey: 'sup-mcp-current-conv-trigger',
        dealNote: { summary: 'Khách đã hủy báo giá 300 hộp', nextStep: null, dueOn: null },
      },
      { actor: engageActor, orgId: o.orgId },
    );
    expect(mcpCurrentConvStage.created).toBe(true);

    // 5. Belt-and-suspenders live check on list + approve if an out-of-band inbound message has higher seq than bundle context.
    const msgRace2 = (
      await rows<{ id: string }>(
        `SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = 'ext-sup-race-2'`,
        [o.orgId],
      )
    )[0]!;
    const raceStage2 = await worker.execute<{ created: boolean; bundle: { id: string } }>(
      'crm.dy_bundle.stage',
      {
        dealId: dealRace.id,
        partyId,
        conversationId: msgRace1.conversation_id,
        sourceKind: 'deal_inbound',
        sourceId: msgRace2.id,
        sourceOccurredAt: new Date().toISOString(),
        idempotencyKey: 'sup-race-2-fresh',
        contextMessageIds: [msgRace1.id, msgRace2.id],
        items: buildFallbackDyBundle({
          sourceKind: 'deal_inbound',
          deal: { title: dealRace.title, stage: o.openStage.name, amount: dealRace.amount, expectedClose: null, contactName: 'Chị Thảo Race' },
          conversationId: msgRace1.conversation_id,
          meeting: null,
          inbound: { channel: 'facebook_page', subject: null, messages: ['Hủy báo giá 300 hộp giúp chị nhé!'] },
          quote: null,
        }),
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.test' }, orgId: o.orgId },
    );
    expect(raceStage2.created).toBe(true);
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (
         org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted
       ) VALUES ($1, $2, $3, $4, 'direct', 99, 'in', now(), now(), 'contact', 'Cho chị đổi sang 50 hộp thôi nhé.', true)`,
      [o.orgId, randomUUID(), msgRace1.conversation_id, o.fbConn],
    );
    expect((await o.query<DyBundleListOutput>(o.owner, 'crm.dy_bundle.list', { dealId: dealRace.id, status: 'pending' })).bundles).toEqual([]);
    await expect(o.exec(o.owner, 'crm.dy_bundle.approve', { bundleId: raceStage2.bundle.id })).rejects.toMatchObject({
      status: 409,
      code: 'CONTENT_CHANGED',
    });
  });

  it('propagates email auto-reply headers to kernel.conversation.inbound_recorded, suppresses Dy staging, and creates org-wide list index (#9691)', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Anh Dũng OOO', 'dung-ooo@khach.test');
    const deal = await o.deal(partyId, 'Deal Auto-Reply Header');

    const mailConv = conversationEventOf(
      {
        messageId: '<ooo-9691@khach.test>',
        from: 'dung-ooo@khach.test',
        fromName: 'Anh Dũng',
        subject: 'Tự động phản hồi: Nghỉ phép',
        text: 'Tôi đang nghỉ phép đến thứ Hai.',
        deliveredTo: 'sales@in.test',
        to: ['sales@in.test'],
        attachments: [],
        sentAt: new Date().toISOString(),
        automated: false,
        authResults: ['mx.in.test; dmarc=pass header.from=khach.test'],
        autoReplyHeaders: [{ key: 'x-auto-response-suppress', value: 'OOF, DR' }],
      },
      'a'.repeat(64),
      'in.test',
      new Date(),
      'mx.in.test',
    );
    expect('event' in mailConv).toBe(true);
    if (!('event' in mailConv)) throw new Error('expected mail event');
    expect(mailConv.event.isAutoReply).toBe(true);
    expect(mailConv.event.autoReplyHeaders).toEqual([{ key: 'x-auto-response-suppress', value: 'OOF, DR' }]);

    await worker.execute(
      'kernel.conversation.email_ingest',
      { events: [mailConv.event] },
      { actor: { type: 'system', component: 'inbound.conversation' }, orgId: o.orgId },
    );

    const outboxRows = await rows<{ payload: ConversationInboundRecordedEvent }>(
      `SELECT payload
         FROM ludy_kernel.outbox_event
        WHERE org_id = $1
          AND type = $2
        ORDER BY created_at DESC
        LIMIT 1`,
      [o.orgId, CONVERSATION_INBOUND_RECORDED_EVENT],
    );
    const emitted = outboxRows[0]?.payload;
    expect(emitted).toBeDefined();
    expect(emitted?.isAutoReply).toBe(true);

    // Link party to the conversation so only the auto-reply flag blocks Dy staging.
    await rows(
      `UPDATE ludy_kernel.conversation SET id = id, party_id = $2, party_linked_by = 'person', sender_unverified = false WHERE org_id = $1 AND id = $3`,
      [o.orgId, partyId, emitted!.conversationId],
    );
    expect(deal.id).toBeTruthy();
    const evalRes = await runDyBundleEval(
      { runtime: worker, hasAiWriter: true, wakeEnabled: false },
      { orgId: o.orgId, eventId: randomUUID(), sourceKind: 'deal_inbound', payload: { ...emitted!, partyId } },
    );
    expect(evalRes.outcome).toBe('skip_filtered_auto_or_kind');
    expect((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.ai_step WHERE org_id = $1`, [o.orgId]))[0]?.n).toBe(0);

    // Org-wide composite index backs crm.dy_bundle.list (#9691).
    const idx = await rows<{ indexname: string }>(
      `SELECT indexname
         FROM pg_catalog.pg_indexes
        WHERE schemaname = 'ludy_crm'
          AND tablename = 'dy_action_bundle'
          AND indexname = 'dy_action_bundle_org_status_created_idx'`,
    );
    expect(idx).toHaveLength(1);
  });

  it('propagates deal.currency and quote.currency through dyBundleEvaluate and dyBundleGenerateSource on meeting_published and deal_inbound paths (#11656)', async () => {
    const o = await setupOrg();
    const customerId = await o.party('Anh Khoa Global', 'khoa-usd@khach.test');
    const usdDeal = await o.exec<Deal>(o.owner, 'crm.deal.create', {
      partyId: customerId,
      title: 'US Advisory Retainer',
      amount: '1250.50',
      currency: 'USD',
      expectedClose: '2027-01-31',
    });
    expect(usdDeal.currency).toBe('USD');

    const usdQuoteId = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.quote (
         org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via,
         currency, subtotal, vat_amount, total, sent_pdf_sha256
       ) VALUES ($1, $2, $3, $4, '2027-01-31', $5, 'sent', 'BG-2026-USD1', now(), 'link', 'USD', 500.00, 0, 500.00, $6)`,
      [o.orgId, usdQuoteId, usdDeal.id, customerId, o.owner, 'a'.repeat(64)],
    );

    const meetingId = randomUUID();
    await rows(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
         visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
         consent_notice_version, audio_retention_date, text_retention_date
       ) VALUES ($1, $2, 'US Scope Review', 'vi', now() - interval '2 hours', now() - interval '1 hour', 900, $3,
                 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [o.orgId, meetingId, o.owner],
    );
    await rows(
      `INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`,
      [o.orgId, meetingId, usdDeal.id, o.owner],
    );

    const nowIso = new Date().toISOString();
    const evalMeeting = await worker.query<{
      outcome: string;
      candidates: Array<{ bundleKey: string; facts: DyBundleFacts }>;
    }>(
      'crm.dy_bundle.evaluate',
      {
        sourceKind: 'meeting_published',
        meetingId,
        sourceOccurredAt: nowIso,
        dealIds: [usdDeal.id],
        title: 'US Scope Review',
        heldOn: '2026-12-20',
        summary: 'Agreed to follow up on the USD quote.',
        decisions: ['Send updated scope'],
        actionItems: ['Follow up on quote'],
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.eval' }, orgId: o.orgId },
    );
    expect(evalMeeting.outcome).toBe('ready');
    expect(evalMeeting.candidates).toHaveLength(1);
    expect(evalMeeting.candidates[0]!.facts.deal.currency).toBe('USD');
    expect(evalMeeting.candidates[0]!.facts.quote?.currency).toBe('USD');

    const genSourceMeeting = await worker.query<{ ready: boolean; facts: DyBundleFacts | null }>(
      'crm.dy_bundle.generate_source',
      {
        bundleKey: evalMeeting.candidates[0]!.bundleKey,
        sourceKind: 'meeting_published',
        sourceId: meetingId,
        dealId: usdDeal.id,
        partyId: customerId,
        conversationId: null,
        sourceOccurredAt: nowIso,
        meeting: {
          title: 'US Scope Review',
          heldOn: '2026-12-20',
          summary: 'Agreed to follow up on the USD quote.',
          decisions: ['Send updated scope'],
          actionItems: ['Follow up on quote'],
        },
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
    );
    expect(genSourceMeeting.ready).toBe(true);
    expect(genSourceMeeting.facts?.deal.currency).toBe('USD');
    expect(genSourceMeeting.facts?.quote?.currency).toBe('USD');

    // Inbound path: create verified direct thread linked to customerId + usdDeal.
    const convId = randomUUID();
    const identId = randomUUID();
    const msgId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook_page', 'fb-khoa-usd', 'Anh Khoa Global')`,
      [o.orgId, identId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, status)
       VALUES ($1, $2, $3, 'direct', 'th-khoa-usd', $4, $5, 'person', false, 'open')`,
      [o.orgId, convId, o.fbConn, identId, customerId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted)
       VALUES ($1, $2, $3, $4, 'direct', 1, 'in', now(), now(), 'contact', 'Cho anh xem lai bao gia BG-2026-USD1 nhe.', true, true)`,
      [o.orgId, msgId, convId, o.fbConn],
    );

    const evalInbound = await worker.query<{
      outcome: string;
      candidates: Array<{ bundleKey: string; facts: DyBundleFacts }>;
    }>(
      'crm.dy_bundle.evaluate',
      {
        sourceKind: 'deal_inbound',
        conversationId: convId,
        messageId: msgId,
        kind: 'direct',
        provider: 'facebook_page',
        partyId: customerId,
        occurredAt: nowIso,
        isAutoReply: false,
        fromBot: false,
        senderVerified: true,
        isHistorySync: false,
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.eval' }, orgId: o.orgId },
    );
    expect(evalInbound.outcome).toBe('ready');
    expect(evalInbound.candidates).toHaveLength(1);
    expect(evalInbound.candidates[0]!.facts.deal.currency).toBe('USD');
    expect(evalInbound.candidates[0]!.facts.quote?.currency).toBe('USD');

    const genSourceInbound = await worker.query<{ ready: boolean; facts: DyBundleFacts | null }>(
      'crm.dy_bundle.generate_source',
      {
        bundleKey: evalInbound.candidates[0]!.bundleKey,
        sourceKind: 'deal_inbound',
        sourceId: msgId,
        dealId: usdDeal.id,
        partyId: customerId,
        conversationId: convId,
        sourceOccurredAt: nowIso,
      },
      { actor: { type: 'system', component: 'crm.dy_bundle.generate' }, orgId: o.orgId },
    );
    expect(genSourceInbound.ready).toBe(true);
    expect(genSourceInbound.facts?.deal.currency).toBe('USD');
    expect(genSourceInbound.facts?.quote?.currency).toBe('USD');

    // End-to-end worker generation: model outputting "500 đồng" for USD quote fails closed to fallback;
    // model outputting "500 USD" / "1,250.50 USD" passes grounding and stages AI bundle.
    const wrongUnitWriter = new DyBundleWriter(AI_CONFIG, async () => ({
      output: {
        dealNoteSummary: 'Bao gia BG-2026-USD1 tong 500 đồng cho Anh Khoa Global.',
        dealNextStep: 'Gui lai bao gia',
        replySubject: null,
        replyBody: 'Chao Anh Khoa Global, bao gia BG-2026-USD1 tong 500 đồng nhe.',
        taskTitle: 'Gui bao gia BG-2026-USD1',
        taskDescription: null,
      },
      usage: { inputTokens: 80, outputTokens: 40 },
    }));
    const fallbackRes = await runDyBundleGenerate(
      { runtime: worker, dyBundleWriter: wrongUnitWriter, meter: systemMeter(worker, {}) },
      {
        orgId: o.orgId,
        bundleKey: `builtin:deal_inbound:${msgId}:${usdDeal.id}:wrong-unit`,
        sourceKind: 'deal_inbound',
        sourceId: msgId,
        dealId: usdDeal.id,
        partyId: customerId,
        conversationId: convId,
        sourceOccurredAt: nowIso,
      },
    );
    expect(fallbackRes).toEqual({ outcome: 'staged_fallback', created: true });

    // Clear debounce row so a fresh AI run with valid USD units stages cleanly.
    await rows(`DELETE FROM ludy_crm.dy_action_bundle WHERE org_id = $1 AND deal_id = $2`, [o.orgId, usdDeal.id]);
    const validUsdWriter = new DyBundleWriter(AI_CONFIG, async () => ({
      output: {
        dealNoteSummary: 'Co hoi 1,250.50 USD va bao gia BG-2026-USD1 tong 500 USD cho Anh Khoa Global.',
        dealNextStep: 'Gui lai bao gia BG-2026-USD1 cho khach',
        replySubject: null,
        replyBody: 'Chao Anh Khoa Global, ben minh gui lai bao gia BG-2026-USD1 tong 500 USD de anh xem qua nhe.',
        taskTitle: 'Gui bao gia BG-2026-USD1 cho Anh Khoa Global',
        taskDescription: 'Dinh kem bao gia BG-2026-USD1 gia tri 500 USD.',
      },
      usage: { inputTokens: 80, outputTokens: 40 },
    }));
    const aiRes = await runDyBundleGenerate(
      { runtime: worker, dyBundleWriter: validUsdWriter, meter: systemMeter(worker, {}) },
      {
        orgId: o.orgId,
        bundleKey: `builtin:deal_inbound:${msgId}:${usdDeal.id}:valid-usd`,
        sourceKind: 'deal_inbound',
        sourceId: msgId,
        dealId: usdDeal.id,
        partyId: customerId,
        conversationId: convId,
        sourceOccurredAt: nowIso,
      },
    );
    expect(aiRes).toEqual({ outcome: 'staged_ai', created: true });
  });
});
