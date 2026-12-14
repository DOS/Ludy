// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL 17 integration tests for Engage AI reply-draft outcomes (#7951):
// coarse edit bands, discard/retry/manual_reply/system_none outcomes, bounded active vs elapsed timing,
// comparable manual vs AI-assisted medians by channel and intent, low-sample gating, AI cost visibility,
// AI-off empty safety, and customer erasure cleanup.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered, type AiUsage, type ReplyDraftRequest, type ReplyDraftResult } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationDraftOutcomes, ConversationEvent } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { runConversationDraft, type ConversationDraftJob } from '../src/conversations-worker.ts';
import { systemMeter } from '../src/ai-meter.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };

const DRAFT_BODY = 'Dạ áo thun cotton giá 150.000đ ạ, bạn cần size nào ạ?';

suite('Engage AI reply-draft outcomes on PostgreSQL (#7951)', () => {
  const dbName = `ludy_test_draft_outcomes_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; zaloConn: string; fbConn: string };
  const person = async (name: string) =>
    (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@outcomes.test`, name: null })) as string;

  async function seedOrg(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const [adm, member, viewer] = [await person('admin'), await person('member'), await person('viewer')];
    await rows(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, adm, member, viewer],
    );
    const zaloConn = randomUUID();
    const fbConn = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'zalo_oa', $3, 'Zalo Shop', $4), ($1, $5, 'facebook_page', $6, 'FB Shop', $4)",
      [orgId, zaloConn, `zalo-${randomUUID().slice(0, 8)}`, owner, fbConn, `fb-${randomUUID().slice(0, 8)}`],
    );
    return { orgId, owner, admin: adm, member, viewer, zaloConn, fbConn };
  }

  let tick = 0;
  async function openThread(o: Org, connId: string, kind: 'direct' | 'comment_thread', threadKey: string, text = 'Áo này còn hàng không shop?'): Promise<string> {
    const ev: ConversationEvent = {
      kind,
      threadId: threadKey,
      messageId: `m-${threadKey}-${tick++}`,
      direction: 'in',
      contact: { id: `u-${threadKey}`, name: `Khách ${threadKey}` },
      text,
      at: new Date(Date.now() - 600_000 + tick * 100).toISOString(),
    };
    await worker.execute('kernel.conversation.ingest', { connectionId: connId, events: [ev] }, { actor: SYSTEM, orgId: o.orgId });
    const found = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [o.orgId, threadKey]);
    return (found[0] as { id: string }).id;
  }

  const PRICE = { inputPerMTok: '1000', outputPerMTok: '3000' };
  async function writeDraft(o: Org, draftId: string, conversationId: string, answer: ReplyDraftResult = { kind: 'draft', body: DRAFT_BODY }, usage: AiUsage = { inputTokens: 1000, outputTokens: 200 }) {
    const writer = {
      draft: async (_req: ReplyDraftRequest, onUsage?: (u: AiUsage) => void): Promise<ReplyDraftResult> => {
        await metered('conversation.draft', async () => ({ usage }));
        onUsage?.(usage);
        return answer;
      },
    };
    const job: ConversationDraftJob = { orgId: o.orgId, draftId, conversationId };
    return runConversationDraft({ runtime: worker, writer, meter: systemMeter(worker, { price: PRICE }) }, job);
  }

  const outcomes = (o: Org, input: Record<string, unknown> = {}, user = o.owner) =>
    rt.query<ConversationDraftOutcomes>('kernel.conversation.draft_outcomes', input, { actor: asUser(user), orgId: o.orgId });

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
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('classifies coarse edit bands, records retry/discard/manual/saved outcomes, hides costs from members, and cleans up on erasure', async () => {
    const o = await seedOrg();
    const saved = await rt.execute<{ id: string }>('kernel.conversation.saved_reply_create', { title: 'Giờ mở cửa', body: 'Shop mở 8h-21h ạ', keywords: ['giờ'] }, { actor: asUser(o.owner), orgId: o.orgId });

    // 1. Unchanged AI draft reply on Zalo OA (intent: order_or_price)
    const tUnchanged = await openThread(o, o.zaloConn, 'direct', 't-unchanged');
    await rt.execute('kernel.conversation.set_intent', { conversationId: tUnchanged, intent: 'order_or_price' }, { actor: asUser(o.owner), orgId: o.orgId });
    const d1 = await rt.execute<{ draftId: string; queued: boolean }>('kernel.conversation.draft_request', { conversationId: tUnchanged }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await writeDraft(o, d1.draftId, tUnchanged)).toBe('written');
    await rt.execute(
      'kernel.conversation.reply',
      { conversationId: tUnchanged, body: DRAFT_BODY, lastSeenSeq: 1, draftId: d1.draftId, activeMs: 12_000, elapsedMs: 30_000 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // 2. Minor-edit AI draft reply on Zalo OA (replace 5 chars in 53-char body -> <= 25%)
    const tMinor = await openThread(o, o.zaloConn, 'direct', 't-minor');
    await rt.execute('kernel.conversation.set_intent', { conversationId: tMinor, intent: 'order_or_price' }, { actor: asUser(o.owner), orgId: o.orgId });
    const d2 = await rt.execute<{ draftId: string; queued: boolean }>('kernel.conversation.draft_request', { conversationId: tMinor }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await writeDraft(o, d2.draftId, tMinor)).toBe('written');
    await rt.execute(
      'kernel.conversation.reply',
      { conversationId: tMinor, body: 'Dạ áo thun cotton giá 160.000đ ạ, bạn cần size nào ạ?', lastSeenSeq: 1, draftId: d2.draftId, activeMs: 18_000, elapsedMs: 40_000 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // 3. Retry a live draft then send a major-edit reply on Facebook comment thread
    const tMajor = await openThread(o, o.fbConn, 'comment_thread', 't-major');
    const d3a = await rt.execute<{ draftId: string; queued: boolean }>('kernel.conversation.draft_request', { conversationId: tMajor }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await writeDraft(o, d3a.draftId, tMajor)).toBe('written');
    const d3b = await rt.execute<{ draftId: string; queued: boolean }>(
      'kernel.conversation.draft_request',
      { conversationId: tMajor, retry: true, activeMs: 5_000, elapsedMs: 9_000 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(d3b.queued).toBe(true);
    expect(d3b.draftId).not.toBe(d3a.draftId);
    expect(await writeDraft(o, d3b.draftId, tMajor)).toBe('written');
    await rt.execute(
      'kernel.conversation.reply',
      { conversationId: tMajor, body: 'Cảm ơn bạn quan tâm, hiện mẫu này shop đang tạm hết và sẽ về thêm thứ Hai tuần sau ạ.', lastSeenSeq: 1, draftId: d3b.draftId, activeMs: 24_000, elapsedMs: 45_000 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // 4. Dismissed draft + manual reply on Zalo OA
    const tDismiss = await openThread(o, o.zaloConn, 'direct', 't-dismiss');
    const d4 = await rt.execute<{ draftId: string; queued: boolean }>('kernel.conversation.draft_request', { conversationId: tDismiss }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await writeDraft(o, d4.draftId, tDismiss)).toBe('written');
    await rt.execute('kernel.conversation.draft_discard', { draftId: d4.draftId, activeMs: 4_000, elapsedMs: 8_000 }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute(
      'kernel.conversation.reply',
      { conversationId: tDismiss, body: 'Shop nhắn lại ngay cho bạn nhé.', lastSeenSeq: 1, activeMs: 32_000, elapsedMs: 60_000 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // 5. Live draft ignored when human sends a saved reply (discard_reason = 'manual_reply')
    const tSaved = await openThread(o, o.fbConn, 'comment_thread', 't-saved');
    const d5 = await rt.execute<{ draftId: string; queued: boolean }>('kernel.conversation.draft_request', { conversationId: tSaved }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await writeDraft(o, d5.draftId, tSaved)).toBe('written');
    await rt.execute(
      'kernel.conversation.reply',
      { conversationId: tSaved, body: 'Shop mở 8h-21h ạ', lastSeenSeq: 1, savedReplyId: saved.id, activeMs: 8_000, elapsedMs: 12_000 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );

    // 6. System refusal (FIGURES -> system_none) must not inflate human rejection denominator
    const tNone = await openThread(o, o.fbConn, 'comment_thread', 't-none');
    const d6 = await rt.execute<{ draftId: string; queued: boolean }>('kernel.conversation.draft_request', { conversationId: tNone }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await writeDraft(o, d6.draftId, tNone, { kind: 'none', code: 'FIGURES' })).toBe('none');

    // Verify stored draft rows contain zero message text and exact edit bands / discard reasons / retry flags.
    const storedDrafts = await rows<{ id: string; state: string; edit_band: string | null; discard_reason: string | null; is_retry: boolean; body: string | null }>(
      'SELECT id, state, edit_band, discard_reason, is_retry, body FROM ludy_kernel.conversation_draft WHERE org_id = $1',
      [o.orgId],
    );
    const byId = Object.fromEntries(storedDrafts.map((d) => [d.id, d]));
    expect(byId[d1.draftId]).toMatchObject({ state: 'used', edit_band: 'unchanged', discard_reason: null, is_retry: false, body: null });
    expect(byId[d2.draftId]).toMatchObject({ state: 'used', edit_band: 'minor_edit', discard_reason: null, is_retry: false, body: null });
    expect(byId[d3a.draftId]).toMatchObject({ state: 'discarded', edit_band: null, discard_reason: 'retried', is_retry: false, body: null });
    expect(byId[d3b.draftId]).toMatchObject({ state: 'used', edit_band: 'major_edit', discard_reason: null, is_retry: true, body: null });
    expect(byId[d4.draftId]).toMatchObject({ state: 'discarded', edit_band: null, discard_reason: 'dismissed', is_retry: false, body: null });
    expect(byId[d5.draftId]).toMatchObject({ state: 'discarded', edit_band: null, discard_reason: 'manual_reply', is_retry: false, body: null });
    expect(byId[d6.draftId]).toMatchObject({ state: 'discarded', edit_band: null, discard_reason: 'system_none', is_retry: false, body: null });

    // Owner report: full denominators, coverage, edit bands, low-sample flag, and decimal AI cost.
    const report = await outcomes(o, { days: 30 }, o.owner);
    expect(report.totals).toEqual({
      totalReplies: 5,
      aiAssistedReplies: 3,
      savedReplyReplies: 1,
      manualReplies: 1,
      unattributedReplies: 0,
      coveragePct: 60,
    });
    expect(report.drafts).toEqual({
      written: 6,
      decided: 6,
      used: 3,
      unchanged: 1,
      minorEdit: 1,
      majorEdit: 1,
      discardedDismissed: 1,
      discardedManualReply: 1,
      retried: 1,
      stale: 0,
      systemNone: 1,
      useRatePct: 50,
      retryRatePct: 16.7,
    });
    expect(report.timing.comparable).toBe(false);
    expect(report.timing.netActiveDeltaMs).toBeNull();
    expect(report.meta).toEqual({ minSampleSize: 10, activeCapMs: 1_800_000, humanApprovedOnly: true, lowSample: true });
    expect(report.availableProviders).toEqual(['facebook_page', 'zalo_oa']);
    expect(report.byChannel.map((c) => c.key).sort()).toEqual(['facebook_page', 'zalo_oa']);
    expect(report.byIntent.map((i) => i.key).sort()).toEqual(['order_or_price', 'unclassified']);
    // 7 metered calls * 1.6 = 11.200000; 11.2 / 3 = 3.733333
    expect(report.aiCost).toEqual({
      costVisible: true,
      calls: 7,
      inputTokens: 7000,
      outputTokens: 1400,
      totalCost: '11.200000',
      costPerUsedDraft: '3.733333',
    });

    // Provider filter scopes metrics cleanly and sets costPerUsedDraft to null so org-wide cost is never misattributed.
    const zaloOnly = await outcomes(o, { days: 30, provider: 'zalo_oa' }, o.owner);
    expect(zaloOnly.providerFilter).toBe('zalo_oa');
    expect(zaloOnly.totals.totalReplies).toBe(3);
    expect(zaloOnly.totals.aiAssistedReplies).toBe(2);
    expect(zaloOnly.aiCost.costVisible).toBe(true);
    expect(zaloOnly.aiCost.costPerUsedDraft).toBeNull();

    // Plain member sees only comment_thread (FB) via RLS and NEVER sees AI costs!
    const memberReport = await outcomes(o, { days: 30 }, o.member);
    expect(memberReport.aiCost).toEqual({ costVisible: false, calls: null, inputTokens: null, outputTokens: null, totalCost: null, costPerUsedDraft: null });
    expect(memberReport.byChannel.map((c) => c.key)).toEqual(['facebook_page']);
    expect(memberReport.totals.totalReplies).toBe(2);

    // Customer erasure cascades and removes that customer's reply and draft from outcomes.
    await rt.execute(
      'kernel.conversation.erase_contact',
      { conversationId: tUnchanged, confirm: true },
      { actor: { ...asUser(o.owner), aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) }, orgId: o.orgId },
    );
    const afterErase = await outcomes(o, { days: 30 }, o.owner);
    expect(afterErase.totals.totalReplies).toBe(4);
    expect(afterErase.drafts.unchanged).toBe(0);
  });

  it('computes net active handling time savings once both AI-assisted and manual groups reach 10 timed replies, and works cleanly with zero drafts (AI off)', async () => {
    const emptyOrg = await seedOrg();
    const emptyReport = await outcomes(emptyOrg, { days: 7 });
    expect(emptyReport.totals.totalReplies).toBe(0);
    expect(emptyReport.drafts.written).toBe(0);
    expect(emptyReport.drafts.useRatePct).toBeNull();
    expect(emptyReport.meta.lowSample).toBe(true);

    const o = await seedOrg();
    // 10 AI-assisted replies (activeMs = 15_000, elapsedMs = 40_000) and 10 manual replies (activeMs = 25_000, elapsedMs = 50_000)
    for (let i = 0; i < 10; i++) {
      const tAi = await openThread(o, o.zaloConn, 'direct', `cmp-ai-${i}`);
      const d = await rt.execute<{ draftId: string; queued: boolean }>('kernel.conversation.draft_request', { conversationId: tAi }, { actor: asUser(o.owner), orgId: o.orgId });
      expect(await writeDraft(o, d.draftId, tAi)).toBe('written');
      await rt.execute(
        'kernel.conversation.reply',
        { conversationId: tAi, body: DRAFT_BODY, lastSeenSeq: 1, draftId: d.draftId, activeMs: 15_000, elapsedMs: 40_000 },
        { actor: asUser(o.owner), orgId: o.orgId },
      );

      const tManual = await openThread(o, o.zaloConn, 'direct', `cmp-man-${i}`);
      await rt.execute(
        'kernel.conversation.reply',
        { conversationId: tManual, body: 'Dạ shop đã nhận tin của bạn ạ.', lastSeenSeq: 1, activeMs: 25_000, elapsedMs: 50_000 },
        { actor: asUser(o.owner), orgId: o.orgId },
      );
    }

    const report = await outcomes(o, { days: 30 });
    expect(report.meta.lowSample).toBe(false);
    expect(report.timing.comparable).toBe(true);
    expect(report.timing.aiAssisted).toEqual({ count: 10, medianActiveMs: 15_000, avgActiveMs: 15_000, medianElapsedMs: 40_000, avgElapsedMs: 40_000 });
    expect(report.timing.manual).toEqual({ count: 10, medianActiveMs: 25_000, avgActiveMs: 25_000, medianElapsedMs: 50_000, avgElapsedMs: 50_000 });
    expect(report.timing.netActiveDeltaMs).toBe(10_000);
    expect(report.timing.netActiveSavedPct).toBe(40);
  });
});
