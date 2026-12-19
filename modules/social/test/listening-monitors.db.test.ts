// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL DB tests for OSS-safe RSS & owned-channel listening monitors (#9894 Slice 2):
// - Keyword & negative-keyword filtering, deterministic VN+EN sentiment classification, idempotency;
// - Urgent & spike threshold crossing alert emission without alert storms;
// - RSS 5-failure auto-pause and recovery on scanNow;
// - Owned-channel public comment_thread scanning with conversation_id linking (excluding private direct DMs);
// - Strict admin RBAC on social.listening.source.load_for_scan.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { SocialListeningItem, SocialListeningSource } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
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
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const sysActor = { type: 'system' as const, component: 'social.listening' };

  const identity = (name: string) =>
    upsertIdentity(db, {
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
    db = createDb(appPool);

    rt = new Runtime(db, { manifests: [kernelManifest, socialManifest] }).register({
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [dbName]);
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await rootPool.end();
  });

  it('filters RSS items by keywords, stays idempotent, emits spike alerts once at threshold, and auto-pauses after 5 failures', async () => {
    const owner = await identity('owner');
    const member = await identity('member');
    const { orgId } = await createOrg(rt, asUser(owner), `RSS Org ${randomUUID().slice(0, 6)}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, member],
    );

    const { source } = await rt.execute<{ source: SocialListeningSource }>(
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

    // Member cannot call admin scan loader.
    await expect(
      rt.query('social.listening.source.load_for_scan', { id: source.id }, { actor: asUser(member), orgId }),
    ).rejects.toThrow();

    // Owner can load for scan.
    const scanTarget = await rt.query<{ id: string; kind: string }>(
      'social.listening.source.load_for_scan',
      { id: source.id },
      { actor: asUser(owner), orgId },
    );
    expect(scanTarget.id).toBe(source.id);
    expect(scanTarget.kind).toBe('rss');

    const batchItems = [
      {
        key: 'unrelated-1',
        title: 'Weather forecast',
        link: 'https://news.example.com/weather',
        summary: 'Sunny skies all week.',
        publishedAt: '2026-12-19T00:00:00.000Z',
      },
      {
        key: 'neg-1',
        title: 'Bánh Mì A giao chậm',
        link: 'https://news.example.com/slow',
        summary: 'Khách phản ánh Bánh Mì A giao chậm và phục vụ tệ.',
        publishedAt: '2026-12-19T00:01:00.000Z',
      },
      {
        key: 'neg-2',
        title: 'Bánh Mì A chất lượng kém',
        link: 'https://news.example.com/poor',
        summary: 'Bài đánh giá chê Bánh Mì A giao chậm, hàng hư hỏng.',
        publishedAt: '2026-12-19T00:02:00.000Z',
      },
      {
        key: 'urgent-1',
        title: 'Cảnh báo Bánh Mì A',
        link: 'https://news.example.com/urgent',
        summary: 'Khách nghi ngờ ngộ độc sau khi ăn tại Bánh Mì A.',
        publishedAt: '2026-12-19T00:03:00.000Z',
      },
    ];

    const firstRun = await rt.execute<ListeningMonitorRunResult>(
      'social.listening.rss_record',
      { sourceId: source.id, result: { ok: true, title: 'Daily News', items: batchItems } },
      { actor: sysActor, orgId },
    );
    expect(firstRun.inserted).toBe(3);
    expect(firstRun.paused).toBe(false);
    // neg-2 crosses spikeThreshold=2 (+1 alert), urgent-1 is urgent_complaint (+1 alert) -> 2 urgent alerts.
    expect(firstRun.urgent).toBe(2);

    // Re-running the same feed payload inserts 0 duplicates.
    const dupRun = await rt.execute<ListeningMonitorRunResult>(
      'social.listening.rss_record',
      { sourceId: source.id, result: { ok: true, title: 'Daily News', items: batchItems } },
      { actor: sysActor, orgId },
    );
    expect(dupRun.inserted).toBe(0);
    expect(dupRun.urgent).toBe(0);

    // Verify outbox contains 2 social.listening.urgent_alert events.
    const alerts = await adminPool.query<{ payload: { spiked?: boolean; sentiment?: string } }>(
      `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND event_type = 'social.listening.urgent_alert' ORDER BY created_at`,
      [orgId],
    );
    expect(alerts.rows).toHaveLength(2);
    expect(alerts.rows.some((r) => r.payload.spiked === true)).toBe(true);
    expect(alerts.rows.some((r) => r.payload.sentiment === 'urgent_complaint')).toBe(true);

    // 5 consecutive failures auto-pause the RSS source.
    for (let i = 1; i <= LISTENING_PAUSE_AFTER_FAILURES; i += 1) {
      const failRes = await rt.execute<ListeningMonitorRunResult>(
        'social.listening.rss_record',
        { sourceId: source.id, result: { ok: false, error: 'timeout' } },
        { actor: sysActor, orgId },
      );
      expect(failRes.error).toBe('timeout');
      expect(failRes.paused).toBe(i >= LISTENING_PAUSE_AFTER_FAILURES);
    }

    // Worker load skips paused sources.
    const workerLoaded = await rt.query('social.listening.source.load_for_worker', { sourceId: source.id }, { actor: sysActor, orgId });
    expect(workerLoaded).toBeNull();

    // Recovery scan with allowPaused=true clears failures and unpauses an auto-paused RSS source.
    const recovered = await rt.execute<ListeningMonitorRunResult>(
      'social.listening.rss_record',
      { sourceId: source.id, allowPaused: true, result: { ok: true, title: 'Daily News', items: [] } },
      { actor: sysActor, orgId },
    );
    expect(recovered.paused).toBe(false);
    expect(recovered.error).toBeNull();
  });

  it('scans owned public comment_thread messages, links conversation_id, skips private direct DMs, and stays idempotent', async () => {
    const owner = await identity('owner-owned');
    const { orgId } = await createOrg(rt, asUser(owner), `Owned Org ${randomUUID().slice(0, 6)}`);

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
       (org_id, id, channel_connection_id, external_user_id, display_name)
       VALUES ($1, $2, $3, 'cust-42', 'Nguyễn An')`,
      [orgId, identityId, channelId],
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

    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation_message
       (org_id, id, conversation_id, external_message_id, direction, author_kind, author_identity_id, body, received_at)
       VALUES
       ($1, $2, $6, 'msg-pub-in', 'in', 'contact', $9, 'Shop lừa đảo à, giao hàng hỏng hoàn tiền ngay!', now()),
       ($1, $3, $6, 'msg-pub-out', 'out', 'member', NULL, 'Shop xin lỗi và hỗ trợ đổi ngay ạ', now()),
       ($1, $4, $7, 'msg-dm-in', 'in', 'contact', $9, 'Tin nhắn riêng: shop lừa đảo quá!', now()),
       ($1, $5, $8, 'msg-other-in', 'in', 'contact', NULL, 'Kênh IG khác cũng bình luận lừa đảo', now())`,
      [orgId, randomUUID(), randomUUID(), randomUUID(), randomUUID(), publicConvId, dmConvId, otherChanConvId, identityId],
    );

    const { source } = await rt.execute<{ source: SocialListeningSource }>(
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

    const first = await rt.execute<ListeningMonitorRunResult>(
      'social.listening.owned_scan_record',
      { sourceId: source.id },
      { actor: sysActor, orgId },
    );
    expect(first.inserted).toBe(1);
    expect(first.urgent).toBe(1);

    const listed = await rt.query<{ items: SocialListeningItem[] }>(
      'social.listening.item.list',
      { sourceId: source.id },
      { actor: asUser(owner), orgId },
    );
    expect(listed.items).toHaveLength(1);
    const item = listed.items[0]!;
    expect(item.ingestChannel).toBe('owned_scan');
    expect(item.itemKind).toBe('owned_comment');
    expect(item.conversationId).toBe(publicConvId);
    expect(item.authorName).toBe('Nguyễn An');
    expect(item.sentiment).toBe('urgent_complaint');
    expect(item.tainted).toBe(true);

    // Second run with overlapping window inserts 0 duplicates.
    const second = await rt.execute<ListeningMonitorRunResult>(
      'social.listening.owned_scan_record',
      { sourceId: source.id },
      { actor: sysActor, orgId },
    );
    expect(second.inserted).toBe(0);
  });
});
