// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL DB tests for OSS-safe RSS & owned-channel listening monitors (#9894 Slice 2):
// - Keyword & negative-keyword filtering, deterministic VN+EN sentiment classification, idempotency;
// - Urgent & spike threshold crossing alert emission without alert storms;
// - RSS 5-failure auto-pause and recovery via admin social.listening.source.request_scan;
// - Owned-channel public comment_thread scanning with conversation_id linking (excluding private direct DMs);
// - Burst pagination (> 50 messages) preserving cursor so no messages are lost across runs;
// - Strict admin RBAC on social.listening.source.request_scan under the app database role.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { SocialListeningItem, SocialListeningSource } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  LISTENING_ITEMS_PER_RUN,
  LISTENING_PAUSE_AFTER_FAILURES,
  socialCommands,
  socialManifest,
  socialQueries,
  type ListeningMonitorRunResult,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('social listening RSS & owned-channel monitors on PostgreSQL (#9894 Slice 2)', () => {
  const dbName = `ludy_test_social_listening_mon_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let appDb: Db;
  let workerDb: Db;
  let appRt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const sysActor = { type: 'system' as const, component: 'social.listening' };

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@listening-mon.test`,
      name: null,
    });

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });

    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    appDb = createDb(appPool);

    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 4 });
    workerDb = createDb(workerPool);

    const reg = {
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    };
    appRt = new Runtime(appDb, { manifests: [kernelManifest.tables, socialManifest.tables] }).register(reg);
    workerRt = new Runtime(workerDb, { manifests: [kernelManifest.tables, socialManifest.tables] }).register(reg);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [dbName]);
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await rootPool.end();
  });

  it('filters RSS items by keywords, stays idempotent, emits spike alerts once at threshold, auto-pauses after 5 failures, and resets via admin request_scan', async () => {
    const owner = await identity('owner');
    const member = await identity('member');
    const { orgId } = await createOrg(appRt, asUser(owner), `RSS Org ${randomUUID().slice(0, 6)}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, member],
    );

    const { source } = await appRt.execute<{ source: SocialListeningSource }>(
      'social.listening.source.create',
      {
        kind: 'rss',
        name: 'Industry News RSS',
        feedUrl: 'https://news.example.com/rss.xml',
        keywords: ['Bánh Mì A'],
        negativeKeywords: ['ngộ độc'],
        spikeThreshold: 2,
      },
      { actor: asUser(owner), orgId },
    );

    // Member cannot call admin request_scan.
    await expect(
      appRt.execute('social.listening.source.request_scan', { id: source.id }, { actor: asUser(member), orgId }),
    ).rejects.toThrow();

    const batchItems = [
      {
        key: 'unrelated-1',
        title: 'Weather forecast',
        link: 'https://news.example.com/weather',
        summary: 'Sunny skies all week.',
        publishedAt: '2026-12-19T00:00:00.000Z',
        image: null,
      },
      {
        key: 'neg-1',
        title: 'Bánh Mì A giao chậm',
        link: 'https://news.example.com/slow',
        summary: 'Khách phản ánh Bánh Mì A giao chậm và phục vụ tệ.',
        publishedAt: '2026-12-19T00:01:00.000Z',
        image: null,
      },
      {
        key: 'neg-2',
        title: 'Bánh Mì A chất lượng kém',
        link: 'https://news.example.com/poor',
        summary: 'Bài đánh giá chê Bánh Mì A giao chậm, hàng hư hỏng.',
        publishedAt: '2026-12-19T00:02:00.000Z',
        image: null,
      },
      {
        key: 'urgent-1',
        title: 'Cảnh báo Bánh Mì A',
        link: 'https://news.example.com/urgent',
        summary: 'Khách nghi ngờ ngộ độc sau khi ăn tại Bánh Mì A.',
        publishedAt: '2026-12-19T00:03:00.000Z',
        image: null,
      },
    ];

    const firstRun = await workerRt.execute<ListeningMonitorRunResult>(
      'social.listening.rss_record',
      { sourceId: source.id, result: { ok: true, title: 'Daily News', items: batchItems } },
      { actor: sysActor, orgId },
    );
    expect(firstRun.inserted).toBe(3);
    expect(firstRun.paused).toBe(false);
    // neg-2 crosses spikeThreshold=2 (+1 alert), urgent-1 is urgent_complaint (+1 alert) -> 2 urgent alerts.
    expect(firstRun.urgent).toBe(2);

    // Re-running the same feed payload inserts 0 duplicates.
    const dupRun = await workerRt.execute<ListeningMonitorRunResult>(
      'social.listening.rss_record',
      { sourceId: source.id, result: { ok: true, title: 'Daily News', items: batchItems } },
      { actor: sysActor, orgId },
    );
    expect(dupRun.inserted).toBe(0);
    expect(dupRun.urgent).toBe(0);

    // Verify outbox contains 2 social.listening.urgent_alert events.
    const alerts = await adminPool.query<{ payload: { spiked?: boolean; sentiment?: string } }>(
      `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'social.listening.urgent_alert' ORDER BY created_at`,
      [orgId],
    );
    expect(alerts.rows).toHaveLength(2);
    expect(alerts.rows.some((r) => r.payload.spiked === true)).toBe(true);
    expect(alerts.rows.some((r) => r.payload.sentiment === 'urgent_complaint')).toBe(true);

    // 5 consecutive failures auto-pause the RSS source.
    for (let i = 1; i <= LISTENING_PAUSE_AFTER_FAILURES; i += 1) {
      const failRes = await workerRt.execute<ListeningMonitorRunResult>(
        'social.listening.rss_record',
        { sourceId: source.id, result: { ok: false, error: 'timeout' } },
        { actor: sysActor, orgId },
      );
      expect(failRes.error).toBe('timeout');
      expect(failRes.paused).toBe(i >= LISTENING_PAUSE_AFTER_FAILURES);
    }

    // Worker load skips paused sources.
    const workerLoaded = await workerRt.query(
      'social.listening.source.load_for_worker',
      { sourceId: source.id },
      { actor: sysActor, orgId },
    );
    expect(workerLoaded).toBeNull();

    // Owner requests an immediate scan via ludy_app user actor: unpauses, resets failures & last_checked_at, emits event.
    const queued = await appRt.execute<{ queued: true; paused: boolean }>(
      'social.listening.source.request_scan',
      { id: source.id },
      { actor: asUser(owner), orgId },
    );
    expect(queued).toEqual({ queued: true, paused: false });

    const reloaded = await workerRt.query<{ id: string; paused: boolean } | null>(
      'social.listening.source.load_for_worker',
      { sourceId: source.id },
      { actor: sysActor, orgId },
    );
    expect(reloaded?.id).toBe(source.id);
    expect(reloaded?.paused).toBe(false);
  });

  it('scans owned public comment_thread messages, links conversation_id, skips private direct DMs, and paginates bursts > 50 without losing messages', async () => {
    const owner = await identity('owner-owned');
    const { orgId } = await createOrg(appRt, asUser(owner), `Owned Org ${randomUUID().slice(0, 6)}`);

    const channelId = randomUUID();
    const otherChannelId = randomUUID();
    const identityId = randomUUID();
    const publicConvId = randomUUID();
    const dmConvId = randomUUID();
    const otherChanConvId = randomUUID();

    await adminPool.query(
      `INSERT INTO ludy_kernel.channel_connection
       (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES
       ($1, $2, 'facebook', 'fb-page-1', 'Tiệm Bánh FB', 'active', $4),
       ($1, $3, 'instagram', 'ig-page-2', 'Tiệm Bánh IG', 'active', $4)`,
      [orgId, channelId, otherChannelId, owner],
    );

    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation_identity
       (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'cust-42', 'Nguyễn An')`,
      [orgId, identityId],
    );

    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation
       (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, subject)
       VALUES
       ($1, $2, $5, 'comment_thread', 'thread-pub-1', $7, 'Bài ra mắt sản phẩm'),
       ($1, $3, $5, 'direct', 'thread-dm-1', $7, 'Tin nhắn riêng'),
       ($1, $4, $6, 'comment_thread', 'thread-other-1', NULL, 'Bài kênh khác')`,
      [orgId, publicConvId, dmConvId, otherChanConvId, channelId, otherChannelId, identityId],
    );

    // Seed 55 inbound public comment messages (> LISTENING_ITEMS_PER_RUN=50) plus 1 outbound reply, 1 private DM, 1 other-channel comment.
    const totalPublicComments = LISTENING_ITEMS_PER_RUN + 5;
    const baseMs = Date.now() - 2 * 3_600_000;
    for (let i = 1; i <= totalPublicComments; i += 1) {
      const ts = new Date(baseMs + i * 60_000);
      const body = i === 1 ? 'Shop lừa đảo à, giao hàng hỏng hoàn tiền ngay!' : `Bình luận khách hàng số ${i}`;
      await adminPool.query(
        `INSERT INTO ludy_kernel.conversation_message
         (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, received_at, author_kind, author_identity_id, body, send_state)
         VALUES ($1, $2, $3, $4, 'comment_thread', $5, 'in', $6, $7, $7, 'contact', $8, $9, NULL)`,
        [orgId, randomUUID(), publicConvId, channelId, i, `msg-pub-in-${i}`, ts, identityId, body],
      );
    }

    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation_message
       (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, received_at, author_kind, author_identity_id, body, send_state)
       VALUES
       ($1, $2, $5, $8, 'comment_thread', $10, 'out', 'msg-pub-out', now(), now(), 'member', NULL, 'Shop xin lỗi và hỗ trợ đổi ngay ạ', 'sent'),
       ($1, $3, $6, $8, 'direct', 1, 'in', 'msg-dm-in', now(), now(), 'contact', $11, 'Tin nhắn riêng: shop lừa đảo quá!', NULL),
       ($1, $4, $7, $9, 'comment_thread', 1, 'in', 'msg-other-in', now(), now(), 'contact', NULL, 'Kênh IG khác cũng bình luận lừa đảo', NULL)`,
      [
        orgId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        publicConvId,
        dmConvId,
        otherChanConvId,
        channelId,
        otherChannelId,
        totalPublicComments + 1,
        identityId,
      ],
    );

    const { source } = await appRt.execute<{ source: SocialListeningSource }>(
      'social.listening.source.create',
      {
        kind: 'owned_mentions',
        name: 'Facebook Comments Monitor',
        connectionIds: [channelId],
        keywords: [],
        negativeKeywords: [],
        spikeThreshold: 3,
      },
      { actor: asUser(owner), orgId },
    );

    // First run inserts first 50 (oldest-first) and holds cursor at the 50th message's received_at.
    const first = await workerRt.execute<ListeningMonitorRunResult>(
      'social.listening.owned_scan_record',
      { sourceId: source.id },
      { actor: sysActor, orgId },
    );
    expect(first.inserted).toBe(LISTENING_ITEMS_PER_RUN);
    expect(first.urgent).toBe(1);

    // Second run picks up the remaining 5 newer comments without skipping any.
    const second = await workerRt.execute<ListeningMonitorRunResult>(
      'social.listening.owned_scan_record',
      { sourceId: source.id },
      { actor: sysActor, orgId },
    );
    expect(second.inserted).toBe(5);

    // Third run inserts 0 duplicates.
    const third = await workerRt.execute<ListeningMonitorRunResult>(
      'social.listening.owned_scan_record',
      { sourceId: source.id },
      { actor: sysActor, orgId },
    );
    expect(third.inserted).toBe(0);

    const listed = await appRt.query<{ items: SocialListeningItem[] }>(
      'social.listening.item.list',
      { sourceId: source.id, limit: 100 },
      { actor: asUser(owner), orgId },
    );
    expect(listed.items).toHaveLength(totalPublicComments);
    const urgentItem = listed.items.find((x) => x.sentiment === 'urgent_complaint');
    expect(urgentItem).toBeDefined();
    expect(urgentItem?.ingestChannel).toBe('owned_scan');
    expect(urgentItem?.itemKind).toBe('owned_comment');
    expect(urgentItem?.conversationId).toBe(publicConvId);
    expect(urgentItem?.authorName).toBe('Nguyễn An');
    expect(urgentItem?.tainted).toBe(true);
  });
});
