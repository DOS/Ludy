// SPDX-License-Identifier: AGPL-3.0-only
// The posts an automatic Boost rule may boost (ads W6 slice 2, #6539) on PostgreSQL 17: social.autoboost.candidates answers, from what Social already stores, which published posts of ONE Page did
// at least the rule's threshold times better than that Page's usual within the rule's window, with the words each was published with. Another Page's posts, a Story, an archived post, a post with
// no counts, a Page with fewer than 10 earlier posts, a post outside the window and a post the caller names as dealt with are never offered; a person (not the system) cannot ask.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Candidate {
  postId: string;
  variantId: string;
  headline: string;
  primaryText: string;
  linkUrl: string | null;
  skip?: 'no_own_link';
  ratio: string;
  publishedAt: string;
}

suite('social autoboost candidates on PostgreSQL (#6539)', () => {
  const dbName = `ludy_test_social_autoboost_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerPool: pg.Pool;
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'test' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  type Org = { orgId: string; owner: string; page: string; other: string };
  async function connection(orgId: string, owner: string, name: string) {
    const id = randomUUID();
    await admin((c) =>
      c.query('INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)', [orgId, id, 'sandbox', `acct-${id.slice(0, 8)}`, name, owner]),
    );
    return id;
  }
  async function org(): Promise<Org> {
    const owner = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@social.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner, page: await connection(orgId, owner, 'Trang chính'), other: await connection(orgId, owner, 'Trang khác') };
  }

  // A post of the org on a connection, published hoursAgo, with the body and an optional link, and a capture with these counts (none when null).
  async function published(
    o: Org,
    conn: string,
    hoursAgo: number,
    metrics: Record<string, number> | null,
    opts: { body?: string; url?: string; story?: boolean; archived?: boolean; postLink?: string; variantLink?: string; frozen?: boolean } = {},
  ): Promise<{ postId: string; variantId: string }> {
    const body = opts.body ?? `Bài ${hoursAgo} giờ trước\nPhần còn lại của bài`;
    const { postId } = await rt.execute<{ postId: string }>('social.post.create', { body, channels: [{ connectionId: conn }] }, { actor: asUser(o.owner), orgId: o.orgId });
    return admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `UPDATE ludy_social.post_variant SET status = 'published', published_at = now() - make_interval(hours => $2::int), external_post_id = $3, external_url = $4,
           settings = CASE WHEN $5::boolean THEN coalesce(settings, '{}'::jsonb) || '{"postType": "story"}'::jsonb ELSE settings END
         WHERE post_id = $1 RETURNING id`,
        [postId, hoursAgo, `ext-${randomUUID().slice(0, 8)}`, opts.url ?? null, opts.story === true],
      );
      const variantId = rows[0]?.id as string;
      if (metrics) {
        await c.query('INSERT INTO ludy_social.metric_snapshot (org_id, variant_id, capture_key, metrics, captured_at) VALUES ($1, $2, $3, $4, now())', [o.orgId, variantId, `k-${randomUUID().slice(0, 8)}`, JSON.stringify(metrics)]);
      }
      // The post's own link (the shop's page) is the post's or its variant's, never the permalink (external_url).
      if (opts.postLink) await c.query('UPDATE ludy_social.post SET link_url = $2 WHERE id = $1', [postId, opts.postLink]);
      if (opts.variantLink || opts.frozen) await c.query('UPDATE ludy_social.post_variant SET link_url = $2, content_frozen = $3 WHERE id = $1', [variantId, opts.variantLink ?? null, opts.frozen === true]);
      if (opts.archived) await c.query('UPDATE ludy_social.post SET archived_at = now(), archived_by = $2 WHERE id = $1', [postId, o.owner]);
      return { postId, variantId };
    });
  }
  // n earlier posts on the connection, a day or more before a week ago, each with this engagement.
  async function history(o: Org, conn: string, n: number, reactions: number) {
    for (let i = 0; i < n; i++) await published(o, conn, 24 * 20 + 24 * i, { reactions });
  }
  const ask = (o: Org, input: Record<string, unknown>, actor: typeof system | ReturnType<typeof asUser> = system) =>
    (actor === system ? worker : rt).query<Candidate[]>('social.autoboost.candidates', { pageConnectionId: o.page, threshold: '2', withinDays: 7, ...input }, { actor, orgId: o.orgId });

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const registry = { commands: [...kernelCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    const asWorker = new URL(adminUrl);
    asWorker.username = 'ludy_worker';
    asWorker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: asWorker.toString(), max: 4 });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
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

  it('offers a post at the threshold or more with the words and link it was published with, the best first', async () => {
    const o = await org();
    await history(o, o.page, 10, 10);
    const good = await published(o, o.page, 30, { reactions: 15, comments: 5 }, { body: 'Khuyến mãi tháng mười\nGiảm giá cho mọi đơn hàng', url: 'https://example.com/khuyen-mai' });
    const better = await published(o, o.page, 50, { reactions: 40 }, { body: 'Mẫu mới ra mắt' });
    await published(o, o.page, 20, { reactions: 15 });
    const found = await ask(o, {});
    expect(found.map((c) => ({ postId: c.postId, ratio: c.ratio, headline: c.headline, linkUrl: c.linkUrl }))).toEqual([
      { postId: better.postId, ratio: '4.00', headline: 'Mẫu mới ra mắt', linkUrl: null },
      { postId: good.postId, ratio: '2.00', headline: 'Khuyến mãi tháng mười', linkUrl: 'https://example.com/khuyen-mai' },
    ]);
    expect(found[1]?.primaryText).toBe('Khuyến mãi tháng mười\nGiảm giá cho mọi đơn hàng');
    // A higher threshold keeps only the better post.
    expect((await ask(o, { threshold: '3.5' })).map((c) => c.postId)).toEqual([better.postId]);
  });

  it('offers nothing for another Page, a Story, an archived post, a post with no counts or an older one than the window, nor for a Page with too few earlier posts', async () => {
    const o = await org();
    await history(o, o.page, 10, 10);
    await history(o, o.other, 10, 10);
    await published(o, o.other, 30, { reactions: 90 });
    await published(o, o.page, 30, { reactions: 90 }, { story: true });
    await published(o, o.page, 31, { reactions: 90 }, { archived: true });
    await published(o, o.page, 32, null);
    await published(o, o.page, 24 * 10, { reactions: 90 });
    expect(await ask(o, {})).toEqual([]);
    // Another Page's post is offered for that Page, and only for it.
    expect((await ask(o, { pageConnectionId: o.other })).length).toBe(1);
    const few = await org();
    await history(few, few.page, 9, 10);
    await published(few, few.page, 30, { reactions: 90 });
    expect(await ask(few, {})).toEqual([]);
  });

  it('does not offer a post the platform says is gone, nor one with a takedown asked or planned, and leaves out a post with no link when the goal needs one', async () => {
    const o = await org();
    await history(o, o.page, 10, 10);
    const live = await published(o, o.page, 30, { reactions: 30 }, { url: 'https://example.com/live', postLink: 'https://shop.example.com/live' });
    const gone = await published(o, o.page, 31, { reactions: 30 }, { url: 'https://example.com/gone', postLink: 'https://shop.example.com/gone' });
    const asked = await published(o, o.page, 32, { reactions: 30 }, { url: 'https://example.com/asked', postLink: 'https://shop.example.com/asked' });
    const planned = await published(o, o.page, 33, { reactions: 30 }, { url: 'https://example.com/planned', postLink: 'https://shop.example.com/planned' });
    const noLink = await published(o, o.page, 34, { reactions: 30 });
    await admin(async (c) => {
      // The platform's answer that the post is gone is an empty capture marked so, newer than the counts.
      await c.query("INSERT INTO ludy_social.metric_snapshot (org_id, variant_id, capture_key, metrics, extra, captured_at) VALUES ($1, $2, $3, '{}'::jsonb, '{\"gone\": true}'::jsonb, now() + interval '1 minute')", [o.orgId, gone.variantId, `g-${randomUUID().slice(0, 8)}`]);
      await c.query('UPDATE ludy_social.post_variant SET remove_requested_at = now() WHERE id = $1', [asked.variantId]);
      await c.query(`UPDATE ludy_social.post_variant SET settings = coalesce(settings, '{}'::jsonb) || '{"removeAt": "2030-01-01T00:00:00Z"}'::jsonb WHERE id = $1`, [planned.variantId]);
    });
    expect((await ask(o, {})).map((x) => x.postId).sort()).toEqual([live.postId, noLink.postId].sort());
    // A link goal launches only the post with its own link; the post with none is reported back marked, never offered to launch.
    const linked = await ask(o, { requireLink: true });
    expect(linked.filter((x) => x.skip === undefined).map((x) => x.postId)).toEqual([live.postId]);
    expect(linked.filter((x) => x.skip === 'no_own_link').map((x) => x.postId)).toEqual([noLink.postId]);
  });

  it("sends a link goal to the post's own link, never to its permalink on the platform (#8196)", async () => {
    const o = await org();
    await history(o, o.page, 10, 10);
    const permalink = 'https://www.facebook.com/page/posts/';
    // Each is far above the Page's usual and the posts before it, so every one qualifies whatever the order.
    const postOwn = await published(o, o.page, 30, { reactions: 300 }, { url: `${permalink}1`, postLink: 'https://shop.example.com/ao-123' });
    const variantOwn = await published(o, o.page, 31, { reactions: 250 }, { url: `${permalink}2`, postLink: 'https://shop.example.com/post-level', variantLink: 'https://shop.example.com/variant-level' });
    const frozen = await published(o, o.page, 32, { reactions: 200 }, { url: `${permalink}3`, postLink: 'https://shop.example.com/changed-later', variantLink: 'https://shop.example.com/as-published', frozen: true });
    const frozenBare = await published(o, o.page, 33, { reactions: 150 }, { url: `${permalink}4`, postLink: 'https://shop.example.com/changed-later', frozen: true });
    const onlyPermalink = await published(o, o.page, 34, { reactions: 120 }, { url: `${permalink}5` });
    const insecure = await published(o, o.page, 35, { reactions: 100 }, { url: `${permalink}6`, postLink: 'http://shop.example.com/khong-bao-mat' });
    const pairs = (list: Candidate[]) => list.map((x) => [x.postId, x.linkUrl]).sort((l, r) => String(l[0]).localeCompare(String(r[0])));
    const sorted = (list: Array<[string, string | null]>) => [...list].sort((l, r) => l[0].localeCompare(r[0]));
    const traffic = await ask(o, { limit: 20, requireLink: true });
    expect(pairs(traffic.filter((x) => x.skip === undefined))).toEqual(
      sorted([
        [postOwn.postId, 'https://shop.example.com/ao-123'],
        [variantOwn.postId, 'https://shop.example.com/variant-level'],
        [frozen.postId, 'https://shop.example.com/as-published'],
      ]),
    );
    // A permalink, an http link or the post's link on a frozen variant that has none is never a destination for a link goal: those posts come back marked, unlinked, to be skipped and logged.
    expect(pairs(traffic.filter((x) => x.skip === 'no_own_link'))).toEqual(sorted([[frozenBare.postId, null], [onlyPermalink.postId, null], [insecure.postId, null]]));
    expect(traffic.some((x) => x.linkUrl !== null && new URL(x.linkUrl).hostname === new URL(permalink).hostname)).toBe(false);
    // The answer never exceeds the limit: marked posts only fill the room the launchable ones leave, the newest first.
    const tight = await ask(o, { limit: 4, requireLink: true });
    expect(tight.length).toBe(4);
    expect(tight.filter((x) => x.skip === 'no_own_link').map((x) => x.postId)).toEqual([frozenBare.postId]);
    expect((await ask(o, { limit: 2, requireLink: true })).filter((x) => x.skip !== undefined)).toEqual([]);
    // The Messages goal needs no link: nothing is marked, the post's own link still goes first, and the permalink stands in only where there is none.
    const messages = await ask(o, { limit: 20, requireLink: false });
    expect(messages.every((x) => x.skip === undefined)).toBe(true);
    expect(pairs(messages)).toEqual(
      sorted([
        [postOwn.postId, 'https://shop.example.com/ao-123'],
        [variantOwn.postId, 'https://shop.example.com/variant-level'],
        [frozen.postId, 'https://shop.example.com/as-published'],
        [frozenBare.postId, `${permalink}4`],
        [onlyPermalink.postId, `${permalink}5`],
        [insecure.postId, `${permalink}6`],
      ]),
    );
  });

  it('does not offer a post the caller names as dealt with, and offers at most the limit', async () => {
    const o = await org();
    await history(o, o.page, 10, 10);
    const a = await published(o, o.page, 30, { reactions: 30 });
    const b = await published(o, o.page, 31, { reactions: 40 });
    const c = await published(o, o.page, 32, { reactions: 50 });
    expect((await ask(o, { excludePostIds: [c.postId] })).map((x) => x.postId)).toEqual([b.postId, a.postId]);
    expect((await ask(o, { limit: 1 })).map((x) => x.postId)).toEqual([c.postId]);
  });

  it('cuts a long text to the ad limits and keeps only an https link', async () => {
    const o = await org();
    await history(o, o.page, 10, 10);
    await published(o, o.page, 30, { reactions: 30 }, { body: `${'a'.repeat(150)}\n${'b'.repeat(2500)}`, url: 'http://example.com/khong-bao-mat' });
    const [found] = await ask(o, {});
    expect([...(found?.headline ?? '')].length).toBeLessThanOrEqual(100);
    expect([...(found?.primaryText ?? '')].length).toBeLessThanOrEqual(2000);
    expect(found?.linkUrl).toBeNull();
  });

  it('is the system only: a person asking is refused', async () => {
    const o = await org();
    await expect(ask(o, {}, asUser(o.owner))).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
