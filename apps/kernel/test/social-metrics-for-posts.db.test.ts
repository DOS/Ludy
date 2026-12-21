// SPDX-License-Identifier: AGPL-3.0-only
// Batched per-post performance preview query (social.metrics.for_posts) and VariantView.outperforming (#10272)
// on PostgreSQL 17: latest non-empty snapshot vs empty {} snapshot, short-link click merge, engagement rate bases,
// outperforming flag, channelScope enforcement, cross-org isolation, and 200-ID cap validation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { SOCIAL_POST_METRICS_MAX, type SocialPostPerformance } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries, type PostView } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('social per-post metrics preview and outperforming flag (#10272)', () => {
  const dbName = `ludy_test_social_for_posts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function createTestOrg() {
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@social.test`,
      name: 'Owner',
    });
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `member-${randomUUID().slice(0, 8)}@social.test`,
      name: 'Member',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Cua hang ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]));
    return { orgId, owner, member };
  }

  async function createChannel(orgId: string, owner: string, provider: string, name: string) {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [orgId, id, provider, `acct-${id.slice(0, 8)}`, name, owner],
      ),
    );
    return id;
  }

  const exec = <O>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.execute<O>(name, input, { actor: asUser(userId), orgId });
  const query = <O>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<O>(name, input, { actor: asUser(userId), orgId });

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('exposes VariantView.outperforming and batches latest non-empty snapshots, short-link clicks, and engagement rate', async () => {
    const o = await createTestOrg();
    const fb = await createChannel(o.orgId, o.owner, 'sandbox', 'Fanpage Chinh');
    const yt = await createChannel(o.orgId, o.owner, 'sandbox', 'Kenh Video');

    const { postId: multiPost, variants } = await exec<{ postId: string; variants: Array<{ variantId: string; connectionId: string }> }>(
      o.orgId,
      o.owner,
      'social.post.create',
      { body: 'Bai quang ba san pham moi', channels: [{ connectionId: fb }, { connectionId: yt }] },
    );
    const fbVariantId = variants.find((v) => v.connectionId === fb)!.variantId;
    const ytVariantId = variants.find((v) => v.connectionId === yt)!.variantId;

    const { postId: emptyMetricsPost, variants: emptyVars } = await exec<{ postId: string; variants: Array<{ variantId: string }> }>(
      o.orgId,
      o.owner,
      'social.post.create',
      { body: 'Bai moi dang chua co so lieu', channels: [{ connectionId: fb }] },
    );
    const emptyVariantId = emptyVars[0]!.variantId;

    const { postId: draftPost } = await exec<{ postId: string }>(o.orgId, o.owner, 'social.post.create', {
      body: 'Ban nhap chua dang',
      channels: [{ connectionId: fb }],
    });

    const olderAt = new Date('2026-12-01T06:00:00.000Z');
    const fbRealAt = new Date('2026-12-01T12:00:00.000Z');
    const fbFailedAt = new Date('2026-12-01T18:00:00.000Z');
    const ytRealAt = new Date('2026-12-02T00:00:00.000Z');

    await admin(async (c) => {
      // Publish multiPost on both channels; mark fbVariant as outperforming.
      await c.query("UPDATE ludy_social.post SET status = 'published' WHERE id = $1", [multiPost]);
      await c.query(
        "UPDATE ludy_social.post_variant SET status = 'published', published_at = '2026-12-01T00:00:00Z', outperform_notified_at = CASE WHEN id = $1 THEN '2026-12-02T01:00:00Z'::timestamptz ELSE NULL END WHERE post_id = $2",
        [fbVariantId, multiPost],
      );
      // Older real capture, latest real capture, then a newer empty {} failed capture on fbVariant.
      await c.query(
        "INSERT INTO ludy_social.metric_snapshot (org_id, variant_id, capture_key, metrics, captured_at) VALUES ($1, $2, 'k1', $3, $4), ($1, $2, 'k2', $5, $6), ($1, $2, 'k3', '{}'::jsonb, $7)",
        [
          o.orgId,
          fbVariantId,
          JSON.stringify({ reach: 100, reactions: 5 }),
          olderAt,
          JSON.stringify({ impressions: 1500, reach: 1000, reactions: 30, comments: 10, shares: 5, saves: 3, clicks: 2, ignored_text: 'x' }),
          fbRealAt,
          fbFailedAt,
        ],
      );
      // ytVariant reports views + reactions (no reach/impressions) so rate denominator stays strictly 1000 from fbVariant.
      await c.query(
        "INSERT INTO ludy_social.metric_snapshot (org_id, variant_id, capture_key, metrics, captured_at) VALUES ($1, $2, 'k1', $3, $4)",
        [o.orgId, ytVariantId, JSON.stringify({ views: 400, reactions: 20 }), ytRealAt],
      );
      // Short links on both variants across multiple days.
      const linkFb = await c.query<{ id: string }>(
        "INSERT INTO ludy_social.short_link (org_id, code, variant_id, revision, post_id, target_url) VALUES ($1, $2, $3, 1, $4, 'https://shop.example/a') RETURNING id",
        [o.orgId, randomUUID().replace(/-/g, '').slice(0, 12), fbVariantId, multiPost],
      );
      await c.query(
        'INSERT INTO ludy_social.short_link_click (org_id, short_link_id, day, clicks) VALUES ($1, $2, current_date - 2, 7), ($1, $2, current_date - 1, 5)',
        [o.orgId, linkFb.rows[0]!.id],
      );
      const linkYt = await c.query<{ id: string }>(
        "INSERT INTO ludy_social.short_link (org_id, code, variant_id, revision, post_id, target_url) VALUES ($1, $2, $3, 1, $4, 'https://shop.example/b') RETURNING id",
        [o.orgId, randomUUID().replace(/-/g, '').slice(0, 12), ytVariantId, multiPost],
      );
      await c.query(
        'INSERT INTO ludy_social.short_link_click (org_id, short_link_id, day, clicks) VALUES ($1, $2, current_date - 1, 4)',
        [o.orgId, linkYt.rows[0]!.id],
      );

      // Publish emptyMetricsPost with only an empty {} snapshot.
      await c.query("UPDATE ludy_social.post SET status = 'published' WHERE id = $1", [emptyMetricsPost]);
      await c.query("UPDATE ludy_social.post_variant SET status = 'published', published_at = now() WHERE id = $1", [emptyVariantId]);
      await c.query(
        "INSERT INTO ludy_social.metric_snapshot (org_id, variant_id, capture_key, metrics, captured_at) VALUES ($1, $2, 'fail1', '{}'::jsonb, now())",
        [o.orgId, emptyVariantId],
      );
    });

    // 1. VariantView exposes outperforming derived from outperform_notified_at !== null.
    const postView = await query<PostView>(o.orgId, o.owner, 'social.post.get', { postId: multiPost });
    expect(postView.variants.find((v) => v.id === fbVariantId)?.outperforming).toBe(true);
    expect(postView.variants.find((v) => v.id === ytVariantId)?.outperforming).toBe(false);
    const listed = await query<PostView[]>(o.orgId, o.owner, 'social.post.list', { stage: 'done' });
    const listedMulti = listed.find((p) => p.id === multiPost);
    expect(listedMulti?.variants.find((v) => v.id === fbVariantId)?.outperforming).toBe(true);
    expect(listedMulti?.variants.find((v) => v.id === ytVariantId)?.outperforming).toBe(false);

    // 2. Batched social.metrics.for_posts (including duplicate ID and draft post).
    const rows = await query<SocialPostPerformance[]>(o.orgId, o.owner, 'social.metrics.for_posts', {
      postIds: [multiPost, emptyMetricsPost, draftPost, multiPost],
    });
    expect(rows.map((r) => r.postId)).toEqual([multiPost, emptyMetricsPost]);

    const multi = rows[0]!;
    expect(multi).toMatchObject({
      postId: multiPost,
      impressions: 1500,
      reach: 1000,
      views: 400,
      reactions: 50,
      comments: 10,
      shares: 5,
      saves: 3,
      clicks: 2,
      shortLinkClicks: 16,
      engagement: 70,
      outperforming: true,
      capturedAt: ytRealAt.toISOString(),
      hasMetrics: true,
    });
    // Engagement rate must use only fbVariant (50 engagement / 1000 reach = 0.05), never inflated by ytVariant's 20 reactions.
    expect(multi.engagementRate).toEqual({ rate: 0.05, basis: 'reach', engagement: 50, denominator: 1000 });
    expect(multi.variants).toEqual([
      {
        variantId: fbVariantId,
        connectionId: fb,
        provider: 'sandbox',
        channelName: 'Fanpage Chinh',
        outperforming: true,
        metrics: { impressions: 1500, reach: 1000, reactions: 30, comments: 10, shares: 5, saves: 3, clicks: 2 },
        shortLinkClicks: 12,
        capturedAt: fbRealAt.toISOString(),
      },
      {
        variantId: ytVariantId,
        connectionId: yt,
        provider: 'sandbox',
        channelName: 'Kenh Video',
        outperforming: false,
        metrics: { views: 400, reactions: 20 },
        shortLinkClicks: 4,
        capturedAt: ytRealAt.toISOString(),
      },
    ]);

    const empty = rows[1]!;
    expect(empty).toMatchObject({
      postId: emptyMetricsPost,
      impressions: null,
      reach: null,
      views: null,
      reactions: null,
      comments: null,
      shares: null,
      saves: null,
      clicks: null,
      shortLinkClicks: null,
      engagement: null,
      engagementRate: null,
      outperforming: false,
      capturedAt: null,
      hasMetrics: false,
    });
    expect(empty.variants).toHaveLength(1);
    expect(empty.variants[0]?.metrics).toEqual({});
  });

  it('strictly enforces channelScope and cross-org isolation, and validates the 200-ID cap', async () => {
    const o = await createTestOrg();
    const otherOrg = await createTestOrg();
    const chA = await createChannel(o.orgId, o.owner, 'sandbox', 'Kenh A');
    const chB = await createChannel(o.orgId, o.owner, 'sandbox', 'Kenh B');
    const otherCh = await createChannel(otherOrg.orgId, otherOrg.owner, 'sandbox', 'Kenh Khac');

    // Restrict member strictly to chA.
    await exec(o.orgId, o.owner, 'social.channel_access.set', { userId: o.member, channelConnectionIds: [chA] });

    const { postId: sharedPost, variants: sharedVars } = await exec<{ postId: string; variants: Array<{ variantId: string; connectionId: string }> }>(
      o.orgId,
      o.owner,
      'social.post.create',
      { body: 'Bai hai kenh', channels: [{ connectionId: chA }, { connectionId: chB }] },
    );
    const vA = sharedVars.find((v) => v.connectionId === chA)!.variantId;
    const vB = sharedVars.find((v) => v.connectionId === chB)!.variantId;

    const { postId: onlyBPost, variants: bVars } = await exec<{ postId: string; variants: Array<{ variantId: string }> }>(
      o.orgId,
      o.owner,
      'social.post.create',
      { body: 'Bai chi tren B', channels: [{ connectionId: chB }] },
    );
    const vOnlyB = bVars[0]!.variantId;

    const { postId: strangerPost, variants: strangerVars } = await exec<{ postId: string; variants: Array<{ variantId: string }> }>(
      otherOrg.orgId,
      otherOrg.owner,
      'social.post.create',
      { body: 'Bai cua to chuc khac', channels: [{ connectionId: otherCh }] },
    );
    const vStranger = strangerVars[0]!.variantId;

    await admin(async (c) => {
      await c.query(
        "UPDATE ludy_social.post_variant SET status = 'published', published_at = now(), outperform_notified_at = CASE WHEN id = $1 THEN now() ELSE NULL END WHERE id IN ($1, $2, $3)",
        [vB, vA, vOnlyB],
      );
      await c.query(
        "INSERT INTO ludy_social.metric_snapshot (org_id, variant_id, capture_key, metrics) VALUES ($1, $2, 'k1', '{\"reach\": 200, \"reactions\": 10}'::jsonb), ($1, $3, 'k1', '{\"reach\": 9000, \"reactions\": 900}'::jsonb), ($1, $4, 'k1', '{\"reach\": 5000}'::jsonb)",
        [o.orgId, vA, vB, vOnlyB],
      );
      // Short links on both A and B: member must only see A's 3 clicks, never B's 77 clicks.
      const linkA = await c.query<{ id: string }>(
        "INSERT INTO ludy_social.short_link (org_id, code, variant_id, revision, post_id, target_url) VALUES ($1, $2, $3, 1, $4, 'https://shop.example/a') RETURNING id",
        [o.orgId, randomUUID().replace(/-/g, '').slice(0, 12), vA, sharedPost],
      );
      await c.query('INSERT INTO ludy_social.short_link_click (org_id, short_link_id, day, clicks) VALUES ($1, $2, current_date, 3)', [o.orgId, linkA.rows[0]!.id]);
      const linkB = await c.query<{ id: string }>(
        "INSERT INTO ludy_social.short_link (org_id, code, variant_id, revision, post_id, target_url) VALUES ($1, $2, $3, 1, $4, 'https://shop.example/b') RETURNING id",
        [o.orgId, randomUUID().replace(/-/g, '').slice(0, 12), vB, sharedPost],
      );
      await c.query('INSERT INTO ludy_social.short_link_click (org_id, short_link_id, day, clicks) VALUES ($1, $2, current_date, 77)', [o.orgId, linkB.rows[0]!.id]);

      await c.query("UPDATE ludy_social.post_variant SET status = 'published', published_at = now(), outperform_notified_at = now() WHERE id = $1", [vStranger]);
      await c.query(
        "INSERT INTO ludy_social.metric_snapshot (org_id, variant_id, capture_key, metrics) VALUES ($1, $2, 'k1', '{\"reach\": 4444, \"reactions\": 444}'::jsonb)",
        [otherOrg.orgId, vStranger],
      );
    });

    // Member restricted to chA sees only chA's metrics, clicks, and outperforming=false on sharedPost; never sees onlyBPost or strangerPost.
    const memberRows = await query<SocialPostPerformance[]>(o.orgId, o.member, 'social.metrics.for_posts', {
      postIds: [sharedPost, onlyBPost, strangerPost],
    });
    expect(memberRows).toHaveLength(1);
    expect(memberRows[0]).toMatchObject({
      postId: sharedPost,
      reach: 200,
      reactions: 10,
      shortLinkClicks: 3,
      outperforming: false,
      hasMetrics: true,
    });
    expect(memberRows[0]?.variants.map((v) => v.variantId)).toEqual([vA]);

    // Owner sees both channels on sharedPost and onlyBPost, but NEVER strangerPost from otherOrg.
    const ownerRows = await query<SocialPostPerformance[]>(o.orgId, o.owner, 'social.metrics.for_posts', {
      postIds: [sharedPost, onlyBPost, strangerPost],
    });
    expect(ownerRows.map((r) => r.postId)).toEqual([sharedPost, onlyBPost]);
    expect(ownerRows[0]).toMatchObject({ reach: 9200, reactions: 910, shortLinkClicks: 80, outperforming: true });

    // Input validation: empty array rejected, > 200 IDs rejected, exactly 200 IDs accepted.
    await expect(query(o.orgId, o.owner, 'social.metrics.for_posts', { postIds: [] })).rejects.toThrow();
    const overCap = Array.from({ length: SOCIAL_POST_METRICS_MAX + 1 }, () => randomUUID());
    await expect(query(o.orgId, o.owner, 'social.metrics.for_posts', { postIds: overCap })).rejects.toThrow();
    const atCap = [sharedPost, ...Array.from({ length: SOCIAL_POST_METRICS_MAX - 1 }, () => randomUUID())];
    const atCapRows = await query<SocialPostPerformance[]>(o.orgId, o.owner, 'social.metrics.for_posts', { postIds: atCap });
    expect(atCapRows.map((r) => r.postId)).toEqual([sharedPost]);
  });
});
