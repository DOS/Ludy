// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave E4 fixed keyword/FAQ auto-replies and Uy/Dy weekly repeated-question mining (#12306):
// - Settings default OFF; owner/admin CRUD & approval lifecycle (editing replyText resets approval and disables rule).
// - Live test-match preview (normalized Vietnamese/ASCII).
// - Worker ingest: FAQ auto-reply takes precedence over #6830 away auto-reply so customer never gets both.
// - Message timeline metadata (`is_auto_reply = true, auto_reply_kind = 'faq', auto_reply_rule_id = rule.id`).
// - Uy/Dy weekly & on-demand mining: 100% deterministic parity when AI is off, metered AI refinement when AI is on,
//   and explicit owner approval converting a tainted suggestion into an active fixed FAQ rule.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ConversationAwayReply,
  ConversationDetail,
  ConversationFaqRuleList,
  ConversationFaqRuleView,
  ConversationFaqSettings,
  ConversationFaqSuggestionList,
  ConversationFaqTestMatchResult,
  ConversationIngested,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { runConversationFaqMiningForOrg, sweepConversationFaqMining } from '../src/inbox-faq-mining.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('inbox fixed FAQ auto-replies & Uy/Dy mining on PostgreSQL (#12306)', () => {
  const dbName = `ludy_test_conv_faq_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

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
        email: `${tag}-${randomUUID().slice(0, 8)}@faq.test`,
        name: null,
      })) as string;
    const [owner, adm, member, viewer] = [await makeUser('owner'), await makeUser('admin'), await makeUser('member'), await makeUser('viewer')];
    const { orgId } = await createOrg(rt, asUser(owner), `FAQ Org ${randomUUID().slice(0, 6)}`);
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

  async function ingestWithAutoReplies(orgId: string, input: Record<string, unknown>): Promise<ConversationIngested> {
    const res = await worker.execute<ConversationIngested>('kernel.conversation.ingest', input, { actor: SYSTEM, orgId });
    const faqSent = new Set<string>();
    for (const candidate of res.faqReplyCandidates ?? []) {
      const out = await worker.execute<{ queued: boolean }>('kernel.conversation.faq_reply_enqueue', candidate, { actor: SYSTEM, orgId });
      if (out.queued) faqSent.add(candidate.conversationId);
    }
    for (const candidate of res.awayReplyCandidates ?? []) {
      if (faqSent.has(candidate.conversationId)) continue;
      await worker.execute('kernel.conversation.away_reply_enqueue', candidate, { actor: SYSTEM, orgId });
    }
    return res;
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

  it('defaults OFF, enforces approval reset on replyText edit, and previews matches deterministically', async () => {
    const o = await seedOrg();
    const initial = await rt.query<ConversationFaqSettings>('kernel.conversation.faq_settings', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(initial).toMatchObject({ enabled: false, cooldownMinutes: 15, humanSilenceMinutes: 60 });

    // Create unapproved rule (starter draft).
    const draftRule = await rt.execute<ConversationFaqRuleView>(
      'kernel.conversation.faq_rule_create',
      {
        name: 'Giờ mở cửa',
        keywords: ['giờ mở cửa', 'mấy giờ mở'],
        matchMode: 'contains',
        replyText: 'Cửa hàng mở từ 08:30 đến 17:30 mỗi ngày.',
        channels: ['facebook_page', 'zalo_oa'],
        approveNow: false,
        enabled: false,
        templateKey: 'hours',
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(draftRule.approved).toBe(false);
    expect(draftRule.enabled).toBe(false);

    // Enabling without approval is refused 409.
    await expect(
      rt.execute(
        'kernel.conversation.faq_rule_update',
        {
          id: draftRule.id,
          name: draftRule.name,
          priority: draftRule.priority,
          matchMode: draftRule.matchMode,
          keywords: draftRule.keywords,
          replyText: draftRule.replyText,
          channels: draftRule.channels,
          enabled: true,
        },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FAQ_APPROVAL_REQUIRED', status: 409 });

    // Approving a rule with an unfilled [placeholder] is refused 422.
    await expect(
      rt.execute(
        'kernel.conversation.faq_rule_create',
        {
          name: 'Mẫu chưa điền',
          keywords: ['địa chỉ'],
          matchMode: 'contains',
          replyText: 'Cửa hàng ở [địa chỉ cửa hàng].',
          channels: ['facebook_page', 'zalo_oa'],
          approveNow: true,
          enabled: true,
        },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FAQ_PLACEHOLDER_UNFILLED', status: 422 });

    // Approving with mismatched text is refused 409.
    await expect(
      rt.execute(
        'kernel.conversation.faq_rule_approve',
        { id: draftRule.id, replyText: 'Nội dung khác', enabled: true },
        { actor: asUser(o.admin), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FAQ_REPLY_TEXT_CHANGED', status: 409 });

    // Approving with stale expectedUpdatedAt is refused 409 CONFLICT.
    await expect(
      rt.execute(
        'kernel.conversation.faq_rule_approve',
        { id: draftRule.id, replyText: draftRule.replyText, enabled: true, expectedUpdatedAt: '2020-01-01T00:00:00.000Z' },
        { actor: asUser(o.admin), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });

    // Admin approves exact text with matching expectedUpdatedAt -> enabled=true, approved=true.
    const approved = await rt.execute<ConversationFaqRuleView>(
      'kernel.conversation.faq_rule_approve',
      { id: draftRule.id, replyText: draftRule.replyText, enabled: true, expectedUpdatedAt: draftRule.updatedAt },
      { actor: asUser(o.admin), orgId: o.orgId },
    );
    expect(approved.approved).toBe(true);
    expect(approved.enabled).toBe(true);
    expect(approved.approvedBy).toBe(o.admin);

    // Live test-match reports wouldSend=false while global FAQ toggle is OFF, then true once ON.
    const previewOff = await rt.query<ConversationFaqTestMatchResult>(
      'kernel.conversation.faq_test_match',
      { messageText: 'Shop may gio mo cua vay?', channel: 'facebook_page' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(previewOff).toMatchObject({ matched: true, wouldSend: false, skipReason: 'faq_disabled', ruleId: draftRule.id });

    await rt.execute(
      'kernel.conversation.faq_settings_set',
      { enabled: true, cooldownMinutes: 15, humanSilenceMinutes: 60 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const previewOn = await rt.query<ConversationFaqTestMatchResult>(
      'kernel.conversation.faq_test_match',
      { messageText: 'Shop may gio mo cua vay?', channel: 'facebook_page' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(previewOn).toMatchObject({ matched: true, wouldSend: true, skipReason: null, ruleId: draftRule.id });

    // Editing replyText without approveNow resets approval and disables rule.
    const edited = await rt.execute<ConversationFaqRuleView>(
      'kernel.conversation.faq_rule_update',
      {
        id: draftRule.id,
        name: draftRule.name,
        priority: draftRule.priority,
        matchMode: draftRule.matchMode,
        keywords: draftRule.keywords,
        replyText: 'Cửa hàng mở từ 09:00 đến 18:00 mỗi ngày.',
        channels: draftRule.channels,
        enabled: false,
        approveNow: false,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(edited.approved).toBe(false);
    expect(edited.enabled).toBe(false);
    expect(edited.approvedAt).toBeNull();

    // Stale expectedUpdatedAt is refused 409 CONFLICT so concurrent admins never overwrite newer edits.
    await expect(
      rt.execute(
        'kernel.conversation.faq_rule_update',
        {
          id: draftRule.id,
          name: draftRule.name,
          priority: draftRule.priority,
          matchMode: draftRule.matchMode,
          keywords: draftRule.keywords,
          replyText: draftRule.replyText,
          channels: draftRule.channels,
          enabled: false,
          expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
  });

  it('queues fixed FAQ reply before away auto-reply so customer never gets both, and stamps conversationGet badges', async () => {
    const o = await seedOrg();
    await rt.execute(
      'kernel.conversation.faq_settings_set',
      { enabled: true, cooldownMinutes: 15, humanSilenceMinutes: 60 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const rule = await rt.execute<ConversationFaqRuleView>(
      'kernel.conversation.faq_rule_create',
      {
        name: 'Phí giao hàng',
        keywords: ['phí ship', 'giao hàng'],
        matchMode: 'contains',
        replyText: 'Nội thành giao trong ngày, nhân viên sẽ báo phí ship chính xác ngay ạ.',
        channels: ['facebook_page', 'zalo_oa'],
        approveNow: true,
        enabled: true,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    // Also turn on approved #6830 away auto-reply (workDays: [] = always outside hours).
    await rt.execute<ConversationAwayReply>(
      'kernel.conversation.away_reply_set',
      { enabled: true, text: 'Ngoài giờ làm việc, shop sẽ phản hồi sáng mai.', workDays: [] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute<ConversationAwayReply>(
      'kernel.conversation.away_reply_approve',
      { text: 'Ngoài giờ làm việc, shop sẽ phản hồi sáng mai.' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    const nowIso = new Date().toISOString();
    await ingestWithAutoReplies(o.orgId, {
      connectionId: o.fb,
      events: [{ kind: 'direct', threadId: 'fb-faq-1', messageId: 'm-f1', direction: 'in', contact: { id: 'fb-faq-1' }, text: 'Cho mình hỏi phi ship nội thành?', at: nowIso }],
    });

    const [conv] = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'fb-faq-1'",
      [o.orgId],
    );
    const detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: conv!.id }, { actor: asUser(o.owner), orgId: o.orgId });
    // Exactly 1 outbound auto-reply (FAQ), NOT 2 (away auto-reply was suppressed).
    const autoMsgs = detail.messages.filter((m) => m.isAutoReply);
    expect(autoMsgs).toHaveLength(1);
    expect(autoMsgs[0]).toMatchObject({
      direction: 'out',
      body: rule.replyText,
      isAutoReply: true,
      autoReplyKind: 'faq',
      autoReplyRuleId: rule.id,
    });

    // Unmatched message in another thread still receives #6830 away auto-reply with autoReplyKind='away'.
    await ingestWithAutoReplies(o.orgId, {
      connectionId: o.zalo,
      events: [{ kind: 'direct', threadId: 'zalo-away-1', messageId: 'm-a1', direction: 'in', contact: { id: 'zalo-away-1' }, text: 'Mình cần tư vấn combo quà tặng', at: nowIso }],
    });
    const [awayConv] = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'zalo-away-1'",
      [o.orgId],
    );
    const awayDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: awayConv!.id }, { actor: asUser(o.owner), orgId: o.orgId });
    const awayAuto = awayDetail.messages.filter((m) => m.isAutoReply);
    expect(awayAuto).toHaveLength(1);
    expect(awayAuto[0]).toMatchObject({
      isAutoReply: true,
      autoReplyKind: 'away',
      autoReplyRuleId: null,
    });

    // Disable #6830 away auto-reply so we isolate FAQ humanSilenceMinutes suppression cleanly.
    await rt.execute<ConversationAwayReply>(
      'kernel.conversation.away_reply_set',
      { enabled: false, text: 'Ngoài giờ làm việc, shop sẽ phản hồi sáng mai.', workDays: [] },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // Platform-side human reply (direction='out', author_kind='system', is_auto_reply=false) suppresses FAQ auto-reply inside humanSilenceMinutes.
    await ingestWithAutoReplies(o.orgId, {
      connectionId: o.fb,
      events: [
        { kind: 'direct', threadId: 'fb-human-silence', messageId: 'm-hs-out', direction: 'out', contact: { id: 'fb-human-silence' }, text: 'Chào anh/chị, shop đang hỗ trợ đây ạ.', at: nowIso },
      ],
    });
    await ingestWithAutoReplies(o.orgId, {
      connectionId: o.fb,
      events: [
        { kind: 'direct', threadId: 'fb-human-silence', messageId: 'm-hs-in', direction: 'in', contact: { id: 'fb-human-silence' }, text: 'Cho mình hỏi phí ship ạ?', at: nowIso },
      ],
    });
    const [hsConv] = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'fb-human-silence'",
      [o.orgId],
    );
    const hsDetail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: hsConv!.id }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(hsDetail.messages.filter((m) => m.isAutoReply)).toHaveLength(0);

    // Deleting a rule that already fired cleanly sets conversation_message.auto_reply_rule_id = NULL without touching org_id.
    await rt.execute('kernel.conversation.faq_rule_delete', { id: rule.id }, { actor: asUser(o.owner), orgId: o.orgId });
    const detailAfterDelete = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: conv!.id }, { actor: asUser(o.owner), orgId: o.orgId });
    const autoAfterDelete = detailAfterDelete.messages.filter((m) => m.isAutoReply);
    expect(autoAfterDelete).toHaveLength(1);
    expect(autoAfterDelete[0]?.autoReplyRuleId).toBeNull();
    expect(autoAfterDelete[0]?.autoReplyKind).toBe('faq');
  });

  it('mines repeated questions deterministically with AI off, supports AI refinement, and converts approved suggestion into an active rule', async () => {
    const o = await seedOrg();
    const nowIso = new Date().toISOString();
    // Seed 3 distinct conversations with repeated questions about warranty, then resolve them.
    for (const [idx, text] of [
      'Chính sách bảo hành sản phẩm mấy tháng vậy shop?',
      'Cho hỏi bảo hành sản phẩm bao lâu ạ?',
      'Sản phẩm có bảo hành mấy tháng vậy?',
    ].entries()) {
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId: o.zalo,
          events: [{ kind: 'direct', threadId: `z-mine-${idx}`, messageId: `m-mine-${idx}`, direction: 'in', contact: { id: `c-mine-${idx}` }, text, at: nowIso }],
        },
        { actor: SYSTEM, orgId: o.orgId },
      );
    }
    await rows("UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now() WHERE org_id = $1", [o.orgId]);

    // 1. Deterministic run with AI off (miner: null)
    const detRes = await runConversationFaqMiningForOrg({
      runtime: rt,
      orgId: o.orgId,
      actor: asUser(o.owner),
      days: 14,
      miner: null,
    });
    expect(detRes.status).toBe('ai_off_deterministic');
    expect(detRes.source).toBe('deterministic');
    expect(detRes.createdCount).toBeGreaterThanOrEqual(1);
    expect(detRes.suggestions[0]?.tainted).toBe(true);
    expect(detRes.suggestions[0]?.status).toBe('pending');

    // 2. Approving a suggestion with an unfilled [placeholder] is refused 422.
    const suggestion = detRes.suggestions[0]!;
    await expect(
      rt.execute(
        'kernel.conversation.faq_suggestion_approve',
        {
          id: suggestion.id,
          name: 'Chính sách bảo hành',
          keywords: ['bảo hành', 'bao hanh'],
          matchMode: 'contains',
          replyText: 'Sản phẩm được bảo hành [thời gian bảo hành].',
          channels: ['facebook_page', 'zalo_oa'],
          enabled: true,
        },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FAQ_PLACEHOLDER_UNFILLED', status: 422 });

    // Owner replaces placeholder and approves suggestion -> creates approved enabled FAQ rule.
    const approvedRule = await rt.execute<ConversationFaqRuleView>(
      'kernel.conversation.faq_suggestion_approve',
      {
        id: suggestion.id,
        name: 'Chính sách bảo hành',
        keywords: ['bảo hành', 'bao hanh'],
        matchMode: 'contains',
        replyText: 'Sản phẩm được bảo hành 12 tháng chính hãng theo hóa đơn mua hàng.',
        channels: ['facebook_page', 'zalo_oa'],
        enabled: true,
      },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(approvedRule.approved).toBe(true);
    expect(approvedRule.enabled).toBe(true);

    const pendingAfter = await rt.query<ConversationFaqSuggestionList>('kernel.conversation.faq_suggestions', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(pendingAfter.suggestions.some((s) => s.id === suggestion.id)).toBe(false);
    // Approving a suggestion clears stored customer sample_questions and source_conversation_ids.
    const [approvedSugRow] = await rows<{ sample_questions: string[]; source_conversation_ids: string[] }>(
      'SELECT sample_questions, source_conversation_ids FROM ludy_kernel.conversation_faq_suggestion WHERE org_id = $1 AND id = $2',
      [o.orgId, suggestion.id],
    );
    expect(approvedSugRow?.sample_questions).toEqual([]);
    expect(approvedSugRow?.source_conversation_ids).toEqual([]);

    const rulesAfter = await rt.query<ConversationFaqRuleList>('kernel.conversation.faq_rules', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(rulesAfter.rules.some((r) => r.id === approvedRule.id)).toBe(true);

    // 3. Respects conversation_setting.auto_draft = false: skips AI refiner while still producing deterministic suggestions,
    // and dismissing a suggestion excludes that cluster from subsequent scans.
    for (const [idx, text] of [
      'Cửa hàng có xuất hóa đơn VAT không shop?',
      'Cho hỏi shop có xuất hóa đơn VAT không ạ?',
    ].entries()) {
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId: o.fb,
          events: [{ kind: 'direct', threadId: `fb-vat-${idx}`, messageId: `m-vat-${idx}`, direction: 'in', contact: { id: `c-vat-${idx}` }, text, at: nowIso }],
        },
        { actor: SYSTEM, orgId: o.orgId },
      );
    }
    await rows("UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now() WHERE org_id = $1", [o.orgId]);
    await rows(
      `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft)
       VALUES ($1, false)
       ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
      [o.orgId],
    );
    let minerCalled = 0;
    const autoDraftOffRes = await runConversationFaqMiningForOrg({
      runtime: rt,
      orgId: o.orgId,
      actor: asUser(o.owner),
      days: 14,
      miner: async () => {
        minerCalled += 1;
        return { kind: 'ok', suggestions: [] };
      },
    });
    expect(minerCalled).toBe(0);
    expect(autoDraftOffRes.status).toBe('ai_off_deterministic');
    expect(autoDraftOffRes.createdCount).toBeGreaterThanOrEqual(1);

    const vatSuggestion = autoDraftOffRes.suggestions[0]!;
    await rt.execute('kernel.conversation.faq_suggestion_dismiss', { id: vatSuggestion.id }, { actor: asUser(o.owner), orgId: o.orgId });
    const [dismissedSugRow] = await rows<{ sample_questions: string[]; source_conversation_ids: string[] }>(
      'SELECT sample_questions, source_conversation_ids FROM ludy_kernel.conversation_faq_suggestion WHERE org_id = $1 AND id = $2',
      [o.orgId, vatSuggestion.id],
    );
    expect(dismissedSugRow?.sample_questions).toEqual([]);
    expect(dismissedSugRow?.source_conversation_ids).toEqual([]);
    const rescanAfterDismiss = await runConversationFaqMiningForOrg({
      runtime: rt,
      orgId: o.orgId,
      actor: asUser(o.owner),
      days: 14,
      miner: null,
    });
    expect(rescanAfterDismiss.suggestions.some((s) => s.clusterKey === vatSuggestion.clusterKey)).toBe(false);

    // 4. Mine -> erase_contact leaves ZERO customer sample text in conversation_faq_suggestion (isolated fresh org).
    const oErase = await seedOrg();
    for (const [idx, text] of [
      'Đổi trả hàng hóa trong bao nhiêu ngày vậy shop?',
      'Cho mình hỏi đổi trả hàng hóa mất phí không ạ?',
    ].entries()) {
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId: oErase.zalo,
          events: [{ kind: 'direct', threadId: `z-erase-${idx}`, messageId: `m-erase-${idx}`, direction: 'in', contact: { id: `c-erase-${idx}` }, text, at: nowIso }],
        },
        { actor: SYSTEM, orgId: oErase.orgId },
      );
    }
    await rows("UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now() WHERE org_id = $1", [oErase.orgId]);
    const eraseMine = await runConversationFaqMiningForOrg({
      runtime: rt,
      orgId: oErase.orgId,
      actor: asUser(oErase.owner),
      days: 14,
      miner: null,
    });
    expect(eraseMine.createdCount).toBeGreaterThanOrEqual(1);
    const [eraseConv] = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'z-erase-0'",
      [oErase.orgId],
    );
    await rt.execute(
      'kernel.conversation.erase_contact',
      { conversationId: eraseConv!.id, confirm: true },
      { actor: asMfa(oErase.owner), orgId: oErase.orgId, idempotencyKey: randomUUID() },
    );
    const survivingSamples = await rows<{ sample_questions: string[] }>(
      `SELECT sample_questions FROM ludy_kernel.conversation_faq_suggestion
       WHERE org_id = $1 AND pg_catalog.cardinality(sample_questions) > 0`,
      [oErase.orgId],
    );
    expect(survivingSamples).toHaveLength(0);

    // 5. Mine -> customer unsends/removes message leaves ZERO surviving sample_questions (isolated fresh org).
    const oRm = await seedOrg();
    for (const [idx, text] of [
      'Cửa hàng có giao hàng hỏa tốc buổi tối không?',
      'Cho hỏi giao hàng hỏa tốc trong bao lâu ạ?',
    ].entries()) {
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId: oRm.fb,
          events: [{ kind: 'direct', threadId: `fb-rm-${idx}`, messageId: `m-rm-${idx}`, direction: 'in', contact: { id: `c-rm-${idx}` }, text, at: nowIso }],
        },
        { actor: SYSTEM, orgId: oRm.orgId },
      );
    }
    await rows("UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now() WHERE org_id = $1", [oRm.orgId]);
    const rmMine = await runConversationFaqMiningForOrg({
      runtime: rt,
      orgId: oRm.orgId,
      actor: asUser(oRm.owner),
      days: 14,
      miner: null,
    });
    expect(rmMine.createdCount).toBeGreaterThanOrEqual(1);
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: oRm.fb,
        events: [{ kind: 'direct', threadId: 'fb-rm-0', messageId: 'm-rm-0', direction: 'in', contact: { id: 'c-rm-0' }, text: '', removed: true, at: nowIso }],
      },
      { actor: SYSTEM, orgId: oRm.orgId },
    );
    const survivingAfterRemove = await rows<{ sample_questions: string[] }>(
      `SELECT sample_questions FROM ludy_kernel.conversation_faq_suggestion
       WHERE org_id = $1 AND pg_catalog.cardinality(sample_questions) > 0`,
      [oRm.orgId],
    );
    expect(survivingAfterRemove).toHaveLength(0);

    // 5b. Unsend or edit landing BETWEEN candidate read and store (during AI refinement) skips the stale cluster
    // so removed or edited customer text is NEVER written back into conversation_faq_suggestion (isolated fresh org).
    const oRace = await seedOrg();
    for (const [idx, text] of [
      'Gói quà sinh nhật miễn phí phải không?',
      'Bên shop có gói quà sinh nhật kèm thiệp?',
    ].entries()) {
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId: oRace.fb,
          events: [{ kind: 'direct', threadId: `fb-race-rm-${idx}`, messageId: `m-race-rm-${idx}`, direction: 'in', contact: { id: `c-race-rm-${idx}` }, text, at: nowIso }],
        },
        { actor: SYSTEM, orgId: oRace.orgId },
      );
    }
    for (const [idx, text] of [
      'Bảo quản lạnh trái cây được mấy ngày?',
      'Nhiệt độ bảo quản lạnh trái cây tươi?',
    ].entries()) {
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId: oRace.zalo,
          events: [{ kind: 'direct', threadId: `z-race-ed-${idx}`, messageId: `m-race-ed-${idx}`, direction: 'in', contact: { id: `c-race-ed-${idx}` }, text, at: nowIso }],
        },
        { actor: SYSTEM, orgId: oRace.orgId },
      );
    }
    await rows("UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now() WHERE org_id = $1", [oRace.orgId]);
    await rows(
      `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft)
       VALUES ($1, true)
       ON CONFLICT (org_id) DO UPDATE SET auto_draft = true`,
      [oRace.orgId],
    );

    let raceMinerCalled = 0;
    const raceRes = await runConversationFaqMiningForOrg({
      runtime: rt,
      orgId: oRace.orgId,
      actor: asUser(oRace.owner),
      days: 14,
      miner: async (input) => {
        raceMinerCalled += 1;
        // Simulate concurrent customer unsend on cluster 1 and message edit on cluster 2 while AI runs outside TX.
        await worker.execute(
          'kernel.conversation.ingest',
          {
            connectionId: oRace.fb,
            events: [{ kind: 'direct', threadId: 'fb-race-rm-0', messageId: 'm-race-rm-0', direction: 'in', contact: { id: 'c-race-rm-0' }, text: '', removed: true, at: nowIso }],
          },
          { actor: SYSTEM, orgId: oRace.orgId },
        );
        await worker.execute(
          'kernel.conversation.ingest',
          {
            connectionId: oRace.zalo,
            events: [{ kind: 'direct', threadId: 'z-race-ed-0', messageId: 'm-race-ed-0', direction: 'in', contact: { id: 'c-race-ed-0' }, text: 'Mình hỏi nhầm rồi ạ', edited: true, at: nowIso }],
          },
          { actor: SYSTEM, orgId: oRace.orgId },
        );
        return {
          kind: 'ok',
          suggestions: input.clusters.map((c) => ({
            clusterKey: c.clusterKey,
            title: 'Đề xuất đang đua xóa/sửa',
            keywords: [...c.seedKeywords],
            suggestedReply: 'Mẫu chờ duyệt [điền nội dung].',
          })),
        };
      },
    });
    expect(raceMinerCalled).toBe(1);
    expect(raceRes.createdCount).toBe(0);
    const survivingAfterRace = await rows<{ sample_questions: string[] }>(
      `SELECT sample_questions FROM ludy_kernel.conversation_faq_suggestion
       WHERE org_id = $1 AND pg_catalog.cardinality(sample_questions) > 0`,
      [oRace.orgId],
    );
    expect(survivingAfterRace).toHaveLength(0);

    // 6. Weekly sweep skips already-stamped orgs (zero duplicate AI spend on retry), then mines cleanly when unstamped.
    for (const [idx, text] of [
      'Cửa hàng có hỗ trợ thanh toán chuyển khoản không?',
      'Cho hỏi thanh toán chuyển khoản ngân hàng nào ạ?',
    ].entries()) {
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId: o.fb,
          events: [{ kind: 'direct', threadId: `fb-sweep-${idx}`, messageId: `m-sweep-${idx}`, direction: 'in', contact: { id: `c-sweep-${idx}` }, text, at: nowIso }],
        },
        { actor: SYSTEM, orgId: o.orgId },
      );
    }
    await rows("UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now() WHERE org_id = $1", [o.orgId]);
    await rows('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [o.orgId]);
    let sweepMinerCalls = 0;
    const skippedSweep = await sweepConversationFaqMining({
      runtime: worker,
      workerDb,
      miner: async () => {
        sweepMinerCalls += 1;
        return { kind: 'ok', suggestions: [] };
      },
    });
    expect(skippedSweep.orgsScanned).toBeGreaterThanOrEqual(1);
    expect(sweepMinerCalls).toBe(0);

    await rows('UPDATE ludy_kernel.conversation_setting SET faq_mining_last_week = NULL WHERE org_id = $1', [o.orgId]);
    const sweepRes = await sweepConversationFaqMining({
      runtime: worker,
      workerDb,
      miner: async (input) => {
        sweepMinerCalls += 1;
        return {
          kind: 'ok',
          suggestions: input.clusters.map((c) => ({
            clusterKey: c.clusterKey,
            title: 'Tiêu đề tinh chỉnh',
            keywords: [...c.seedKeywords],
            suggestedReply: 'Trả lời mẫu có [chỗ điền] chờ chủ duyệt.',
          })),
        };
      },
    });
    expect(sweepRes.orgsScanned).toBeGreaterThanOrEqual(1);
    expect(sweepMinerCalls).toBeGreaterThanOrEqual(1);
  });
});
