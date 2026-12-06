// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for one fixed away message outside working hours (#6830, owner decision 2026-12-06):
// - Text is set and approved once by an owner/admin; any edit resets approval and requires explicit re-approval;
//   members and viewers are refused 403; cross-org settings are isolated.
// - Deterministic gates: outside working hours, inside platform reply window, once per conversation per Vietnam day,
//   allowed channels (facebook_page, zalo_oa only; whatsapp explicitly excluded).
// - No loops: outbound echoes and bot messages (fromBot=true) never trigger an away reply.
// - AI off (auto_draft = false): away reply works identically; Dy still drafts the real reply as a proposal for a person.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type ReplyWork } from '@ludy/kernel';
import type { ConversationAwayReply, ConversationDetail, ConversationUnansweredSignal, EngageWakeConversations } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'conversations' };
const AWAY_TEXT = 'Cảm ơn bạn đã nhắn tin. Hiện đang ngoài giờ làm việc, chúng tôi sẽ phản hồi sớm nhất.';
const AWAY_TEXT_V2 = 'Cảm ơn bạn! Ngoài giờ làm việc, chúng tôi sẽ liên hệ lại vào sáng mai.';

suite('inbox away auto-reply outside working hours on PostgreSQL (#6830)', () => {
  const dbName = `ludy_test_conv_away_reply_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);

  async function seedOrg() {
    const makeUser = async (tag: string) =>
      (await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${tag}-${randomUUID().slice(0, 8)}@away-reply.test`,
        name: null,
      })) as string;
    const [owner, adm, member, viewer] = [await makeUser('owner'), await makeUser('admin'), await makeUser('member'), await makeUser('viewer')];
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [
        orgId,
        adm,
        member,
        viewer,
      ]),
    );
    const makeChannel = async (provider: string) => {
      const id = randomUUID();
      await rows(
        "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [orgId, id, provider, `${provider}-${randomUUID().slice(0, 8)}`, `Kênh ${provider}`, owner],
      );
      return id;
    };
    const fb = await makeChannel('facebook_page');
    const zalo = await makeChannel('zalo_oa');
    const wa = await makeChannel('whatsapp');
    return { orgId, owner, admin: adm, member, viewer, fb, zalo, wa };
  }

  async function enableApprovedAwayReply(
    orgId: string,
    actorId: string,
    opts: { workDays?: number[]; startMinute?: number; endMinute?: number; channels?: Array<'facebook_page' | 'zalo_oa'>; text?: string } = {},
  ) {
    const text = opts.text ?? AWAY_TEXT;
    await rt.execute<ConversationAwayReply>(
      'kernel.conversation.away_reply_set',
      {
        enabled: true,
        text,
        timezone: 'Asia/Ho_Chi_Minh',
        // Default workDays: [] makes every hour "outside working hours" deterministically regardless of test wall clock.
        workDays: opts.workDays ?? [],
        startMinute: opts.startMinute ?? 510,
        endMinute: opts.endMinute ?? 1050,
        channels: opts.channels ?? ['facebook_page', 'zalo_oa'],
      },
      { actor: asUser(actorId), orgId },
    );
    return rt.execute<ConversationAwayReply>('kernel.conversation.away_reply_approve', { text }, { actor: asUser(actorId), orgId });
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
    const login = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    db = createDb(pool);
    workerDb = createDb(workerPool);
    const registry = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces owner/admin RBAC, approval lifecycle, and resets approval on any text edit', async () => {
    const o = await seedOrg();
    // Member and viewer cannot configure or approve away auto-reply.
    for (const actor of [asUser(o.member), asUser(o.viewer)]) {
      await expect(
        rt.execute('kernel.conversation.away_reply_set', { enabled: true, text: AWAY_TEXT }, { actor, orgId: o.orgId }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        rt.execute('kernel.conversation.away_reply_approve', { text: AWAY_TEXT }, { actor, orgId: o.orgId }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Owner saves text -> unapproved; inbound message does NOT trigger away reply.
    const saved = await rt.execute<ConversationAwayReply>(
      'kernel.conversation.away_reply_set',
      { enabled: true, text: AWAY_TEXT, workDays: [] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(saved.approved).toBe(false);

    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        events: [{ kind: 'direct', threadId: 'cust-unapproved', messageId: 'm-u1', direction: 'in', contact: { id: 'cust-unapproved' }, text: 'Chào shop', at: new Date().toISOString() }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const beforeApprove = await rows<{ direction: string; is_auto_reply: boolean }>(
      'SELECT direction, is_auto_reply FROM ludy_kernel.conversation_message WHERE org_id = $1 ORDER BY seq',
      [o.orgId],
    );
    expect(beforeApprove).toEqual([{ direction: 'in', is_auto_reply: false }]);

    // Approving mismatched text is refused 409.
    await expect(
      rt.execute('kernel.conversation.away_reply_approve', { text: 'Khác nội dung' }, { actor: asUser(o.admin), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'AWAY_REPLY_TEXT_CHANGED', status: 409 });

    // Admin approves exact text -> approved becomes true.
    const approved = await rt.execute<ConversationAwayReply>(
      'kernel.conversation.away_reply_approve',
      { text: AWAY_TEXT },
      { actor: asUser(o.admin), orgId: o.orgId },
    );
    expect(approved.approved).toBe(true);
    expect(approved.approvedBy).toBe(o.admin);

    // Editing the text resets approval -> inbound message does NOT trigger away reply until re-approved.
    const edited = await rt.execute<ConversationAwayReply>(
      'kernel.conversation.away_reply_set',
      { enabled: true, text: AWAY_TEXT_V2, workDays: [] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(edited.approved).toBe(false);
    expect(edited.approvedAt).toBeNull();
    expect(edited.approvedBy).toBeNull();

    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        events: [{ kind: 'direct', threadId: 'cust-edited', messageId: 'm-e1', direction: 'in', contact: { id: 'cust-edited' }, text: 'Còn hàng không?', at: new Date().toISOString() }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const afterEdit = await rows<{ is_auto_reply: boolean }>(
      `SELECT m.is_auto_reply FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id = 'cust-edited'`,
      [o.orgId],
    );
    expect(afterEdit).toEqual([{ is_auto_reply: false }]);
  });

  it('fires on Messenger and Zalo OA outside working hours, excludes WhatsApp, enforces once-per-VN-day, window, and no loops', async () => {
    const o = await seedOrg();
    await enableApprovedAwayReply(o.orgId, o.owner);
    const nowIso = new Date().toISOString();

    // 1. Messenger inbound -> queues exactly one away auto-reply, emits REPLY_QUEUED, keeps status = 'new'.
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        events: [{ kind: 'direct', threadId: 'fb-c1', messageId: 'fb-m1', direction: 'in', contact: { id: 'fb-c1' }, text: 'Tư vấn giúp mình', at: nowIso }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const fbMsgs1 = await rows<{ seq: number; direction: string; author_kind: string; body: string; send_state: string | null; is_auto_reply: boolean }>(
      `SELECT m.seq, m.direction, m.author_kind, m.body, m.send_state, m.is_auto_reply
       FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id = 'fb-c1' ORDER BY m.seq`,
      [o.orgId],
    );
    expect(fbMsgs1).toEqual([
      { seq: 1, direction: 'in', author_kind: 'contact', body: 'Tư vấn giúp mình', send_state: null, is_auto_reply: false },
      { seq: 2, direction: 'out', author_kind: 'system', body: AWAY_TEXT, send_state: 'queued', is_auto_reply: true },
    ]);
    const [fbConv] = await rows<{ status: string; away_reply_last_day: string | null }>(
      "SELECT status, away_reply_last_day FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'fb-c1'",
      [o.orgId],
    );
    expect(fbConv?.status).toBe('new');
    expect(fbConv?.away_reply_last_day).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // 2. Second inbound message on the same conversation on the same VN day -> NO second away reply.
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        events: [{ kind: 'direct', threadId: 'fb-c1', messageId: 'fb-m2', direction: 'in', contact: { id: 'fb-c1' }, text: 'Alo?', at: nowIso }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const fbAutoCount = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id = 'fb-c1' AND m.is_auto_reply = true`,
      [o.orgId],
    );
    expect(fbAutoCount[0]?.n).toBe('1');

    // 3. Zalo OA inbound -> queues away auto-reply.
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.zalo,
        events: [{ kind: 'direct', threadId: 'zalo-c1', messageId: 'zalo-m1', direction: 'in', contact: { id: 'zalo-c1' }, text: 'Báo giá nhé', at: nowIso }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const zaloAutoCount = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id = 'zalo-c1' AND m.is_auto_reply = true`,
      [o.orgId],
    );
    expect(zaloAutoCount[0]?.n).toBe('1');

    // 4. WhatsApp inbound -> explicitly excluded, ZERO away auto-reply.
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.wa,
        events: [{ kind: 'direct', threadId: 'wa-c1', messageId: 'wa-m1', direction: 'in', contact: { id: '84901234567' }, text: 'Hello WA', at: nowIso }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const waAutoCount = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id = 'wa-c1' AND m.is_auto_reply = true`,
      [o.orgId],
    );
    expect(waAutoCount[0]?.n).toBe('0');

    // 5. Expired Messenger 24h standard window (25h-old inbound, inside 7d HUMAN_AGENT window) AND history backfill (observedAt set) -> ZERO away replies.
    const past24hIso = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        events: [{ kind: 'direct', threadId: 'fb-old', messageId: 'fb-old-1', direction: 'in', contact: { id: 'fb-old' }, text: 'Tin cũ 25h', at: past24hIso }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        observedAt: nowIso,
        events: [{ kind: 'direct', threadId: 'fb-backfill', messageId: 'fb-bf-1', direction: 'in', contact: { id: 'fb-backfill' }, text: 'Đồng bộ lịch sử', at: nowIso }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const oldAndBackfillAutoCount = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id IN ('fb-old', 'fb-backfill') AND m.is_auto_reply = true`,
      [o.orgId],
    );
    expect(oldAndBackfillAutoCount[0]?.n).toBe('0');

    // 5b. Send-time guard in reply_begin: an auto-reply whose thread's last_inbound_at is > 24h old on Messenger
    // MUST fail cleanly with AWAY_REPLY_WINDOW_CLOSED and never create an external_call (never uses HUMAN_AGENT).
    const [fbAutoMsg] = await rows<{ id: string; conversation_id: string }>(
      `SELECT m.id, m.conversation_id FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id = 'fb-c1' AND m.is_auto_reply = true`,
      [o.orgId],
    );
    await rows("UPDATE ludy_kernel.conversation SET last_inbound_at = now() - interval '25 hours' WHERE org_id = $1 AND id = $2", [o.orgId, fbAutoMsg!.conversation_id]);
    const work = await worker.execute<ReplyWork>('kernel.conversation.reply_begin', { messageId: fbAutoMsg!.id }, { actor: SYSTEM, orgId: o.orgId });
    expect(work).toEqual({ action: 'none', reason: 'settled' });
    const [failedAuto] = await rows<{ send_state: string; send_error_code: string | null }>(
      'SELECT send_state, send_error_code FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2',
      [o.orgId, fbAutoMsg!.id],
    );
    expect(failedAuto).toEqual({ send_state: 'failed', send_error_code: 'AWAY_REPLY_WINDOW_CLOSED' });

    // 6. No loops: bot message (fromBot=true) and outbound echo (direction='out') -> NO away reply.
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        events: [
          { kind: 'direct', threadId: 'fb-bot', messageId: 'fb-bot-1', direction: 'in', fromBot: true, contact: { id: 'fb-bot' }, text: 'Bot hello', at: nowIso },
          { kind: 'direct', threadId: 'fb-echo', messageId: 'fb-echo-1', direction: 'out', contact: { id: 'fb-echo' }, text: AWAY_TEXT, at: nowIso },
        ],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const loopAutoCount = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id IN ('fb-bot', 'fb-echo') AND m.is_auto_reply = true`,
      [o.orgId],
    );
    expect(loopAutoCount[0]?.n).toBe('0');

    // 7. Inside working hours (all 7 days 00:00-24:00) -> NO away reply.
    await enableApprovedAwayReply(o.orgId, o.owner, { workDays: [1, 2, 3, 4, 5, 6, 7], startMinute: 0, endMinute: 1440 });
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        events: [{ kind: 'direct', threadId: 'fb-working', messageId: 'fb-w1', direction: 'in', contact: { id: 'fb-working' }, text: 'Trong giờ', at: nowIso }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const workingAutoCount = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id = 'fb-working' AND m.is_auto_reply = true`,
      [o.orgId],
    );
    expect(workingAutoCount[0]?.n).toBe('0');
  });

  it('works identically with AI off (auto_draft=false) and still lets Dy draft the real reply when AI is on', async () => {
    const o = await seedOrg();
    await enableApprovedAwayReply(o.orgId, o.owner);
    // Turn AI auto_draft OFF.
    await rt.execute('kernel.conversation.auto_draft_set', { autoDraft: false }, { actor: asUser(o.owner), orgId: o.orgId });

    const nowIso = new Date().toISOString();
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.fb,
        events: [{ kind: 'direct', threadId: 'fb-ai-off', messageId: 'fb-aioff-1', direction: 'in', contact: { id: 'fb-ai-off' }, text: 'Nhắn khi tắt AI', at: nowIso }],
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const aiOffMsgs = await rows<{ is_auto_reply: boolean }>(
      `SELECT m.is_auto_reply FROM ludy_kernel.conversation_message m
       JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = $1 AND c.external_thread_id = 'fb-ai-off' ORDER BY m.seq`,
      [o.orgId],
    );
    expect(aiOffMsgs).toEqual([{ is_auto_reply: false }, { is_auto_reply: true }]);

    // Turn AI auto_draft back ON -> Dy can still enqueue a real reply draft even though the away auto-reply is the latest message.
    await rt.execute('kernel.conversation.auto_draft_set', { autoDraft: true }, { actor: asUser(o.owner), orgId: o.orgId });
    const [conv] = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'fb-ai-off'",
      [o.orgId],
    );
    const drafted = await worker.execute<{ draftId: string | null; queued: boolean }>(
      'kernel.conversation.draft_enqueue',
      { conversationId: conv!.id },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(drafted.queued).toBe(true);
    expect(drafted.draftId).toBeTruthy();

    // Unanswered alerts (engage-wake + signals_unanswered) and saved-reply suggestions MUST ignore is_auto_reply rows.
    const [party] = await rows<{ id: string }>(
      "INSERT INTO ludy_kernel.party (org_id, kind, name) VALUES ($1, 'person', 'Khách ngoài giờ') RETURNING id",
      [o.orgId],
    );
    await rows('UPDATE ludy_kernel.conversation SET party_id = $3 WHERE org_id = $1 AND id = $2', [o.orgId, conv!.id, party!.id]);

    const signals = await rt.query<ConversationUnansweredSignal[]>(
      'kernel.conversation.signals_unanswered',
      { partyIds: [party!.id] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(signals.map((s) => s.conversationId)).toContain(conv!.id);

    const wake = await rt.query<EngageWakeConversations>(
      'kernel.wake.conversations',
      { unansweredHours: 4, replyWindowHours: 3, offset: 0 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(wake.newInbound.map((w) => w.id)).toContain(conv!.id);

    await rt.execute(
      'kernel.conversation.saved_reply_create',
      { title: 'Trả lời AI', body: 'Cảm ơn bạn đã nhắn tin!', keywords: ['tắt AI'] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const detail = await rt.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: conv!.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(detail.suggestions.map((s) => s.title)).toContain('Trả lời AI');
  });
});
