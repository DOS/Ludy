// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL DB tests for BYO social listening sources, items, MCP ingest, triage, CRM/task links, and PDPL erasure (#9894).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  SOCIAL_LISTENING_BINDING_PROVIDER,
  SOCIAL_LISTENING_MAX_SOURCES_PER_ORG,
  type SocialListeningItem,
  type SocialListeningItemsSummary,
  type SocialListeningItemsTrends,
  type SocialListeningSource,
  type SocialListeningWeeklyDigest,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { createRpcHandler, type RpcContext } from '../src/rpc.ts';
import { listeningHookKeyHash } from '../src/social-listening-webhook.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('social listening module commands, queries, MCP ingest & PDPL erasure on PostgreSQL (#9894)', () => {
  const dbName = `ludy_test_social_listening_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;

  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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

  async function person(name: string) {
    return upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@social-listening.test`,
      name: null,
    });
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const setup = new pg.Client({ connectionString: base.toString() });
    await setup.connect();
    await setup.query(`CREATE DATABASE "${dbName}"`);
    await setup.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    });
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    const teardown = new pg.Client({ connectionString: base.toString() });
    await teardown.connect();
    await teardown.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [dbName]);
    await teardown.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await teardown.end();
  });

  it('supports source CRUD, secret rotation, test_event urgent alert, item triage, CRM party link, task creation, and viewer restrictions', async () => {
    const owner = await person('owner');
    const member = await person('member');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(api, asUser(owner), `Social Listen ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`, [
        orgId,
        member,
        viewer,
      ]);
    });

    // 1. Create webhook source as owner.
    const sourceId = randomUUID();
    const hookKey = randomBytes(24).toString('base64url');
    const secret = randomBytes(32).toString('hex');
    const sealed = vault.seal(secret, { orgId, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sourceId });
    const created = await api.execute<{ source: SocialListeningSource }>(
      'social.listening.source.create',
      {
        id: sourceId,
        kind: 'webhook',
        name: 'Google Maps Reviews',
        hookKeyHash: listeningHookKeyHash(hookKey),
        secretHint: `...${secret.slice(-4)}`,
        sealedSecret: { keyId: sealed.keyId, envelopeBase64: sealed.envelope.toString('base64') },
        keywords: ['ludy'],
        negativeKeywords: ['lua dao'],
        spikeThreshold: 3,
      },
      { actor: asUser(owner), orgId },
    );
    expect(created.source.id).toBe(sourceId);
    expect(created.source.kind).toBe('webhook');

    // Member and viewer cannot create sources (owner/admin only).
    await expect(
      api.execute('social.listening.source.create', { kind: 'mcp', name: 'Forbidden' }, { actor: asUser(member), orgId }),
    ).rejects.toThrow();

    // 2. Rotate webhook secret.
    const nextHookKey = randomBytes(24).toString('base64url');
    const nextSecret = randomBytes(32).toString('hex');
    const nextSealed = vault.seal(nextSecret, { orgId, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sourceId });
    const rotated = await api.execute<{ source: SocialListeningSource }>(
      'social.listening.source.rotate_secret',
      {
        id: sourceId,
        hookKeyHash: listeningHookKeyHash(nextHookKey),
        secretHint: `...${nextSecret.slice(-4)}`,
        sealedSecret: { keyId: nextSealed.keyId, envelopeBase64: nextSealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId },
    );
    expect(rotated.source.secretHint).toBe(`...${nextSecret.slice(-4)}`);

    // 3. Emit a test event -> creates a tainted item and notifies owners/admins on urgent complaint.
    const testRes = await api.execute<{
      itemId: string;
      sentiment: SocialListeningItem['sentiment'];
      matchedKeywords: string[];
      urgent: boolean;
      spiked: boolean;
    }>('social.listening.source.test_event', { id: sourceId }, { actor: asUser(owner), orgId });
    expect(testRes.itemId).toBeTruthy();
    expect(testRes.urgent).toBe(true);

    const loadedTest = await api.query<{ item: SocialListeningItem }>(
      'social.listening.item.get',
      { id: testRes.itemId },
      { actor: asUser(owner), orgId },
    );
    expect(loadedTest.item.tainted).toBe(true);
    expect(loadedTest.item.status).toBe('open');

    const outboxAlerts = await admin(
      async (c) =>
        (
          await c.query<{ type: string }>(
            `SELECT type FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'social.listening.urgent_alert'`,
            [orgId],
          )
        ).rows,
    );
    expect(outboxAlerts.length).toBeGreaterThanOrEqual(1);

    // 4. List & summary queries.
    const list = await api.query<{ items: SocialListeningItem[]; nextCursor: string | null }>(
      'social.listening.item.list',
      { status: 'open', limit: 20 },
      { actor: asUser(viewer), orgId },
    );
    expect(list.items.some((i) => i.id === testRes.itemId)).toBe(true);

    const summary = await api.query<SocialListeningItemsSummary>(
      'social.listening.item.summary',
      {},
      { actor: asUser(viewer), orgId },
    );
    expect(summary.openCount).toBeGreaterThanOrEqual(1);
    expect(summary.urgentCount).toBeGreaterThanOrEqual(1);

    // 5. Viewer cannot triage; member can triage (and status-preserving note edits keep decided_by intact).
    await expect(
      api.execute('social.listening.item.triage', { id: testRes.itemId, status: 'acknowledged' }, { actor: asUser(viewer), orgId }),
    ).rejects.toThrow();

    const triaged = await api.execute<{ item: SocialListeningItem }>(
      'social.listening.item.triage',
      { id: testRes.itemId, status: 'acknowledged', sentiment: 'negative', triageNote: 'Da lien he khach' },
      { actor: asUser(member), orgId },
    );
    expect(triaged.item.status).toBe('acknowledged');
    expect(triaged.item.triageSource).toBe('human');
    expect(triaged.item.decidedBy).toBe(member);

    const noteUpdated = await api.execute<{ item: SocialListeningItem }>(
      'social.listening.item.triage',
      { id: testRes.itemId, triageNote: 'Da lien he lan 2' },
      { actor: asUser(owner), orgId },
    );
    expect(noteUpdated.item.status).toBe('acknowledged');
    expect(noteUpdated.item.decidedBy).toBe(member);
    expect(noteUpdated.item.triageNote).toBe('Da lien he lan 2');

    // 6. Link CRM party and create follow-up task.
    const party = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Nguyen Van Khach', email: 'khach.listen@example.com', phone: '0901234567' },
      { actor: asUser(owner), orgId },
    );
    const linked = await api.execute<{ item: SocialListeningItem }>(
      'social.listening.item.link_party',
      { id: testRes.itemId, partyId: party.partyId },
      { actor: asUser(member), orgId },
    );
    expect(linked.item.partyId).toBe(party.partyId);

    const followup = await api.execute<{ item: SocialListeningItem; taskId: string }>(
      'social.listening.item.create_followup_task',
      { id: testRes.itemId, title: 'Goi lai khach phan nan' },
      { actor: asUser(member), orgId },
    );
    expect(followup.taskId).toBeTruthy();
    expect(followup.item.taskId).toBe(followup.taskId);

    // 7. Remove source -> item survives with source_id = NULL, secret row cascades away.
    await api.execute('social.listening.source.remove', { id: sourceId }, { actor: asUser(owner), orgId });
    const afterDelete = await api.query<{ item: SocialListeningItem }>(
      'social.listening.item.get',
      { id: testRes.itemId },
      { actor: asUser(owner), orgId },
    );
    expect(afterDelete.item.sourceId).toBeNull();
    const secretsLeft = await admin(
      async (c) => (await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_social.listening_source_secret WHERE org_id = $1`, [orgId])).rows[0]?.n,
    );
    expect(Number(secretsLeft)).toBe(0);

    // 8. Deleting two same-named webhook sources that shared an external_id must both succeed (orphan unique index is MCP-only).
    const dupIds = [randomUUID(), randomUUID()];
    for (const sid of dupIds) {
      const hk = randomBytes(24).toString('base64url');
      const sec = randomBytes(32).toString('hex');
      const s = vault.seal(sec, { orgId, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sid });
      await api.execute(
        'social.listening.source.create',
        {
          id: sid,
          kind: 'webhook',
          name: 'Reused Hook Name',
          hookKeyHash: listeningHookKeyHash(hk),
          secretHint: `...${sec.slice(-4)}`,
          sealedSecret: { keyId: s.keyId, envelopeBase64: s.envelope.toString('base64') },
        },
        { actor: asUser(owner), orgId },
      );
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_social.listening_item
             (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, status)
           VALUES ($1, $2, $3, 'webhook', 'Reused Hook Name', 'shared-ext-1', 'google_reviews', 'review', 'Replay item', now(), 'neutral', true, 'webhook', 'open')`,
          [orgId, randomUUID(), sid],
        ),
      );
      await api.execute('social.listening.source.remove', { id: sid }, { actor: asUser(owner), orgId });
    }
    const orphanedShared = await admin(
      async (c) =>
        (
          await c.query<{ n: string }>(
            `SELECT count(*) AS n FROM ludy_social.listening_item WHERE org_id = $1 AND source_id IS NULL AND external_id = 'shared-ext-1'`,
            [orgId],
          )
        ).rows[0]?.n,
    );
    expect(Number(orphanedShared)).toBe(2);
  });

  it('enforces the 20-source per-org cap and redacts listening_item PII under PDPL erasure', async () => {
    const owner = await person('owner-pdpl');
    const { orgId } = await createOrg(api, asUser(owner), `PDPL Listen ${randomUUID().slice(0, 6)}`);

    // Fill 20 sources -> 21st must fail with LISTENING_SOURCE_LIMIT.
    for (let i = 0; i < SOCIAL_LISTENING_MAX_SOURCES_PER_ORG; i += 1) {
      await api.execute('social.listening.source.create', { kind: 'mcp', name: `Source ${i + 1}` }, { actor: asUser(owner), orgId });
    }
    await expect(
      api.execute('social.listening.source.create', { kind: 'mcp', name: 'Source 21' }, { actor: asUser(owner), orgId }),
    ).rejects.toThrow(/LISTENING_SOURCE_LIMIT|tối đa 20/);

    // Insert a listening item containing an email + linked person, then run PDPL find & erase.
    const targetEmail = 'pdpl.reviewer@example.com';
    const party = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Tran Thi Review', email: targetEmail },
      { actor: asUser(owner), orgId },
    );

    const itemId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_social.listening_item
           (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind,
            author_name, author_handle, title, body, external_url, published_at, sentiment,
            triage_note, ai_reason, ai_reply_draft, status, decided_by, decided_at, party_id, tainted, actor_origin, created_by)
         VALUES
           ($1, $2, NULL, 'manual', 'Google Reviews', $3, 'google_reviews', 'review',
            'Tran Thi Review', '@tranthireview', 'Phan hoi don hang', $4, 'https://example.com/rev/99', now(), 'negative',
            'Lien he qua email pdpl.reviewer@example.com', 'Khach phan nan giao cham', 'Xin loi chi Tran Thi Review',
            'acknowledged', $5, now(), $6, true, 'user', $5)`,
        [orgId, itemId, `pdpl-${itemId}`, `Xin ho tro don hang cho ${targetEmail}`, owner, party.partyId],
      ),
    );

    const found = await api.execute<{ matches: Array<{ column: string; rowId: string | null }> }>(
      'kernel.personal_data.find',
      { value: targetEmail },
      { actor: asUser(owner), orgId },
    );
    expect(found.matches.some((m) => m.column.startsWith('ludy_social.listening_item.') && m.rowId === itemId)).toBe(true);

    await api.execute(
      'kernel.personal_data.erase',
      { value: targetEmail },
      { actor: asMfa(owner), orgId },
    );

    const after = await admin(
      async (c) =>
        (
          await c.query<{
            author_name: string | null;
            author_handle: string | null;
            title: string | null;
            body: string;
            external_url: string | null;
            triage_note: string | null;
            ai_reason: string | null;
            ai_reply_draft: string | null;
            status: string;
            decided_by: string | null;
          }>(
            `SELECT author_name, author_handle, title, body, external_url, triage_note, ai_reason, ai_reply_draft, status, decided_by
               FROM ludy_social.listening_item WHERE org_id = $1 AND id = $2`,
            [orgId, itemId],
          )
        ).rows[0],
    );
    expect(after).toEqual({
      author_name: null,
      author_handle: null,
      title: null,
      body: '[đã xóa]',
      external_url: null,
      triage_note: null,
      ai_reason: null,
      ai_reply_draft: null,
      status: 'acknowledged',
      decided_by: owner,
    });
  });

  it('aggregates social.listening.item.trends across 7d/30d/90d, sourceId filter, ratings, top keywords/platforms, empty org, and cross-org isolation (#10168)', async () => {
    const ownerA = await person('trends-owner-a');
    const viewerA = await person('trends-viewer-a');
    const ownerB = await person('trends-owner-b');
    const { orgId: orgA } = await createOrg(api, asUser(ownerA), `Trends A ${randomUUID().slice(0, 6)}`);
    const { orgId: orgB } = await createOrg(api, asUser(ownerB), `Trends B ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`, [orgA, viewerA]);
    });

    // 1. Empty org returns zeroed dense buckets, average: null, empty keywords/platforms (accessible to viewer).
    const empty7d = await api.query<SocialListeningItemsTrends>(
      'social.listening.item.trends',
      { range: '7d' },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(empty7d.range).toBe('7d');
    expect(empty7d.granularity).toBe('day');
    expect(empty7d.buckets).toHaveLength(7);
    expect(empty7d.buckets.every((b) => b.total === 0)).toBe(true);
    expect(empty7d.totals).toEqual({
      total: 0,
      positive: 0,
      neutral: 0,
      negative: 0,
      urgentComplaint: 0,
      unclassified: 0,
    });
    expect(empty7d.ratings).toEqual({ average: null, count: 0 });
    expect(empty7d.topKeywords).toEqual([]);
    expect(empty7d.topPlatforms).toEqual([]);

    // Default range is 30d.
    const emptyDefault = await api.query<SocialListeningItemsTrends>(
      'social.listening.item.trends',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(emptyDefault.range).toBe('30d');
    expect(emptyDefault.granularity).toBe('day');
    expect(emptyDefault.buckets).toHaveLength(30);

    // 2. Create two sources in Org A so we can verify sourceId filtering.
    const srcA = (
      await api.execute<{ source: SocialListeningSource }>(
        'social.listening.source.create',
        { kind: 'mcp', name: 'Source A' },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).source;
    const srcB = (
      await api.execute<{ source: SocialListeningSource }>(
        'social.listening.source.create',
        { kind: 'mcp', name: 'Source B' },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).source;

    const DAY_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const daysAgo = (d: number) => new Date(now - d * DAY_MS);

    // Seed items across 7d, 30d, 90d, and >90d (excluded) in Org A, plus an item in Org B.
    const rows: Array<{
      orgId: string;
      sourceId: string | null;
      platform: string;
      sentiment: string;
      rating: number | null;
      keywords: string[];
      publishedAt: Date;
    }> = [
      // Within 7d (Source A)
      { orgId: orgA, sourceId: srcA.id, platform: 'google_reviews', sentiment: 'positive', rating: 5, keywords: ['giao nhanh', 'dong goi', 'kw01', 'kw02', 'kw03', 'kw04'], publishedAt: daysAgo(0) },
      { orgId: orgA, sourceId: srcA.id, platform: 'google_reviews', sentiment: 'negative', rating: 2, keywords: ['giao cham', 'hong', 'kw05', 'kw06', 'kw07'], publishedAt: daysAgo(1) },
      { orgId: orgA, sourceId: srcA.id, platform: 'facebook', sentiment: 'urgent_complaint', rating: 1, keywords: ['giao cham', 'hoan tien', 'kw08', 'kw09', 'kw10', 'kw11'], publishedAt: daysAgo(2) },
      // Within 7d (Source B)
      { orgId: orgA, sourceId: srcB.id, platform: 'trustpilot', sentiment: 'neutral', rating: 4, keywords: ['giao cham'], publishedAt: daysAgo(3) },
      // Within 30d only (15 days ago, Source A)
      { orgId: orgA, sourceId: srcA.id, platform: 'facebook', sentiment: 'unclassified', rating: null, keywords: ['dong goi'], publishedAt: daysAgo(15) },
      // Within 90d only (45 days ago, Source B)
      { orgId: orgA, sourceId: srcB.id, platform: 'youtube', sentiment: 'positive', rating: 5, keywords: ['tu van'], publishedAt: daysAgo(45) },
      // Older than 90d (120 days ago -> must be excluded from all ranges)
      { orgId: orgA, sourceId: srcA.id, platform: 'old_platform', sentiment: 'negative', rating: 1, keywords: ['very-old-kw'], publishedAt: daysAgo(120) },
      // Org B item (must never leak into Org A trends)
      { orgId: orgB, sourceId: null, platform: 'orgb_platform', sentiment: 'urgent_complaint', rating: 1, keywords: ['orgb-secret-kw'], publishedAt: daysAgo(0) },
    ];

    await admin(async (c) => {
      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i]!;
        await c.query(
          `INSERT INTO ludy_social.listening_item
             (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind,
              body, rating, published_at, sentiment, matched_keywords, status, tainted, actor_origin)
           VALUES
             ($1, $2, $3, 'manual', 'Seed Source', $4, $5, 'review',
              'Trend test item body', $6, $7, $8, $9, 'open', true, 'user')`,
          [r.orgId, randomUUID(), r.sourceId, `trend-ext-${i}`, r.platform, r.rating, r.publishedAt, r.sentiment, r.keywords],
        );
      }
    });

    // 3. 7d range: 4 items (1 positive, 1 neutral, 1 negative, 1 urgent_complaint), ratings [5, 2, 1, 4] -> avg 3.0, count 4.
    const t7 = await api.query<SocialListeningItemsTrends>(
      'social.listening.item.trends',
      { range: '7d' },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(t7.granularity).toBe('day');
    expect(t7.buckets).toHaveLength(7);
    expect(t7.totals).toEqual({
      total: 4,
      positive: 1,
      neutral: 1,
      negative: 1,
      urgentComplaint: 1,
      unclassified: 0,
    });
    expect(t7.buckets.reduce((s, b) => s + b.total, 0)).toBe(4);
    expect(t7.ratings).toEqual({ average: 3, count: 4 });
    // Top keywords capped at 10, ordered by count DESC, keyword ASC ('giao cham' has count 3).
    expect(t7.topKeywords).toHaveLength(10);
    expect(t7.topKeywords[0]).toEqual({ keyword: 'giao cham', count: 3 });
    expect(t7.topKeywords.some((k) => k.keyword === 'orgb-secret-kw')).toBe(false);
    // Platforms ordered by count DESC, platform ASC.
    expect(t7.topPlatforms).toEqual([
      { platform: 'google_reviews', count: 2, negativeCount: 1 },
      { platform: 'facebook', count: 1, negativeCount: 1 },
      { platform: 'trustpilot', count: 1, negativeCount: 0 },
    ]);

    // 4. 30d range: adds the 15d-old unclassified facebook item (total 5).
    const t30 = await api.query<SocialListeningItemsTrends>(
      'social.listening.item.trends',
      { range: '30d' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(t30.granularity).toBe('day');
    expect(t30.buckets).toHaveLength(30);
    expect(t30.totals.total).toBe(5);
    expect(t30.totals.unclassified).toBe(1);
    expect(t30.topKeywords.some((k) => k.keyword === 'very-old-kw')).toBe(false);

    // 5. 90d range: weekly granularity, adds the 45d-old youtube 5-star item (total 6, ratings [5,2,1,4,5] -> 17/5 = 3.4).
    const t90 = await api.query<SocialListeningItemsTrends>(
      'social.listening.item.trends',
      { range: '90d' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(t90.granularity).toBe('week');
    expect(t90.buckets.length).toBeGreaterThanOrEqual(13);
    expect(t90.buckets.length).toBeLessThanOrEqual(14);
    expect(t90.totals.total).toBe(6);
    expect(t90.buckets.reduce((s, b) => s + b.total, 0)).toBe(6);
    expect(t90.ratings).toEqual({ average: 3.4, count: 5 });
    expect(t90.topPlatforms.some((p) => p.platform === 'youtube')).toBe(true);
    expect(t90.topPlatforms.some((p) => p.platform === 'old_platform')).toBe(false);
    expect(t90.topPlatforms.some((p) => p.platform === 'orgb_platform')).toBe(false);

    // 6. sourceId filter: Source A only in 90d (4 items: 3 in 7d + 1 in 15d; ratings [5,2,1] -> 8/3 = 2.7, count 3).
    const tSrcA = await api.query<SocialListeningItemsTrends>(
      'social.listening.item.trends',
      { range: '90d', sourceId: srcA.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(tSrcA.totals.total).toBe(4);
    expect(tSrcA.ratings).toEqual({ average: 2.7, count: 3 });
    expect(tSrcA.topPlatforms).toEqual([
      { platform: 'facebook', count: 2, negativeCount: 1 },
      { platform: 'google_reviews', count: 2, negativeCount: 1 },
    ]);

    // 7. Clicking a top-keyword chip filters social.listening.item.list by matched_keywords even when body text does not contain the keyword verbatim.
    const byKeyword = await api.query<{ items: Array<{ matchedKeywords: string[] }> }>(
      'social.listening.item.list',
      { query: 'giao cham' },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(byKeyword.items).toHaveLength(3);
    expect(byKeyword.items.every((item) => item.matchedKeywords.includes('giao cham'))).toBe(true);
  });

  it('computes social.listening.digest.weekly WoW deltas, unresolved urgent items, top-5 caps, source filter, and org isolation (#10226)', async () => {
    const ownerA = await person('digest-owner-a');
    const viewerA = await person('digest-viewer-a');
    const ownerB = await person('digest-owner-b');
    const { orgId: orgA } = await createOrg(api, asUser(ownerA), `Digest Org A ${randomUUID().slice(0, 6)}`);
    const { orgId: orgB } = await createOrg(api, asUser(ownerB), `Digest Org B ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`, [orgA, viewerA]);
    });

    // 1. Empty org returns all-zero digest with null ratings.
    const emptyDigest = await api.query<SocialListeningWeeklyDigest>(
      'social.listening.digest.weekly',
      {},
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(emptyDigest.total).toBe(0);
    expect(emptyDigest.prevTotal).toBe(0);
    expect(emptyDigest.totalDelta).toBe(0);
    expect(emptyDigest.negativeAndUrgent).toBe(0);
    expect(emptyDigest.negativeDelta).toBe(0);
    expect(emptyDigest.reviewCount).toBe(0);
    expect(emptyDigest.avgRating).toBeNull();
    expect(emptyDigest.prevAvgRating).toBeNull();
    expect(emptyDigest.ratingDelta).toBeNull();
    expect(emptyDigest.unresolvedUrgentCount).toBe(0);
    expect(emptyDigest.topUrgentItems).toEqual([]);
    expect(emptyDigest.topKeywords).toEqual([]);
    expect(emptyDigest.topPlatforms).toEqual([]);

    // 2. Create two sources in Org A.
    const srcA = (
      await api.execute<{ source: SocialListeningSource }>(
        'social.listening.source.create',
        { kind: 'mcp', name: 'Digest Source A' },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).source;
    const srcB = (
      await api.execute<{ source: SocialListeningSource }>(
        'social.listening.source.create',
        { kind: 'mcp', name: 'Digest Source B' },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).source;

    const DAY_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const hoursAgo = (h: number) => new Date(now - h * 3_600_000);
    const daysAgo = (d: number) => new Date(now - d * DAY_MS);

    const urgentNewestId = randomUUID();
    const urgentOlderId = randomUUID();
    const negativeOpenId = randomUUID();
    const negativeExtraId = randomUUID();

    const rows: Array<{
      id: string;
      orgId: string;
      sourceId: string | null;
      platform: string;
      authorName: string | null;
      title: string | null;
      body: string;
      sentiment: string;
      status: string;
      rating: number | null;
      keywords: string[];
      publishedAt: Date;
    }> = [
      // Current 7d (6 items in Org A: 1 positive, 1 neutral, 2 negative [1 resolved], 2 urgent_complaint [open/acknowledged])
      // Ratings in current 7d: [5, 1, 2, 2, 4] -> sum 14 / 5 = 2.8
      {
        id: randomUUID(),
        orgId: orgA,
        sourceId: srcA.id,
        platform: 'google_reviews',
        authorName: 'Lan',
        title: null,
        body: 'Cà phê ngon',
        sentiment: 'positive',
        status: 'open',
        rating: 5,
        keywords: ['giao nhanh', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6'],
        publishedAt: hoursAgo(6),
      },
      {
        id: urgentNewestId,
        orgId: orgA,
        sourceId: srcA.id,
        platform: 'facebook',
        authorName: 'Minh\nKhôi',
        title: 'Hàng hỏng',
        body: 'Hộp bị móp nặng và rò nước',
        sentiment: 'urgent_complaint',
        status: 'open',
        rating: 1,
        keywords: ['giao cham', 'hong'],
        publishedAt: hoursAgo(12),
      },
      {
        id: urgentOlderId,
        orgId: orgA,
        sourceId: srcB.id,
        platform: 'tiktok',
        authorName: 'Hùng',
        title: null,
        body: 'Chưa nhận được hoàn tiền',
        sentiment: 'urgent_complaint',
        status: 'acknowledged',
        rating: 2,
        keywords: ['giao cham', 'hoan tien'],
        publishedAt: daysAgo(2),
      },
      {
        id: negativeOpenId,
        orgId: orgA,
        sourceId: srcA.id,
        platform: 'shopee',
        authorName: 'Mai',
        title: null,
        body: 'Giao hơi trễ hơn dự kiến',
        sentiment: 'negative',
        status: 'open',
        rating: 2,
        keywords: ['giao cham'],
        publishedAt: daysAgo(3),
      },
      {
        id: randomUUID(),
        orgId: orgA,
        sourceId: srcA.id,
        platform: 'zalo',
        authorName: 'Nam',
        title: null,
        body: 'Đã xử lý khiếu nại cũ',
        sentiment: 'negative',
        status: 'resolved',
        rating: null,
        keywords: ['hoan tien'],
        publishedAt: daysAgo(4),
      },
      {
        id: randomUUID(),
        orgId: orgA,
        sourceId: srcB.id,
        platform: 'threads',
        authorName: null,
        title: null,
        body: 'Đề cập trung lập',
        sentiment: 'neutral',
        status: 'open',
        rating: 4,
        keywords: ['k1'],
        publishedAt: daysAgo(5),
      },
      // Prior 7d (days 8..13): 2 items (1 positive rating 5, 1 negative open rating 3 -> avg 4.0)
      {
        id: negativeExtraId,
        orgId: orgA,
        sourceId: srcA.id,
        platform: 'google_reviews',
        authorName: 'Tuần trước',
        title: null,
        body: 'Phản hồi tiêu cực tuần trước chưa đóng',
        sentiment: 'negative',
        status: 'open',
        rating: 3,
        keywords: ['prior-kw'],
        publishedAt: daysAgo(9),
      },
      {
        id: randomUUID(),
        orgId: orgA,
        sourceId: srcB.id,
        platform: 'google_reviews',
        authorName: 'Khách cũ',
        title: null,
        body: 'Rất hài lòng tuần trước',
        sentiment: 'positive',
        status: 'open',
        rating: 5,
        keywords: ['prior-kw'],
        publishedAt: daysAgo(11),
      },
      // Older than 14d, resolved -> excluded from both windows and unresolved count
      {
        id: randomUUID(),
        orgId: orgA,
        sourceId: srcA.id,
        platform: 'old_plat',
        authorName: 'Old',
        title: null,
        body: 'Rất cũ',
        sentiment: 'urgent_complaint',
        status: 'resolved',
        rating: 1,
        keywords: ['very-old'],
        publishedAt: daysAgo(25),
      },
      // Org B item -> must never leak into Org A digest
      {
        id: randomUUID(),
        orgId: orgB,
        sourceId: null,
        platform: 'orgb_secret_platform',
        authorName: 'Org B Secret',
        title: null,
        body: 'Org B urgent complaint',
        sentiment: 'urgent_complaint',
        status: 'open',
        rating: 1,
        keywords: ['orgb-secret'],
        publishedAt: hoursAgo(2),
      },
    ];

    await admin(async (c) => {
      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i]!;
        await c.query(
          `INSERT INTO ludy_social.listening_item
             (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind,
              author_name, title, body, rating, published_at, sentiment, matched_keywords, status, decided_at, tainted, actor_origin)
           VALUES
             ($1, $2, $3, 'manual', 'Digest Seed', $4, $5, 'review',
              $6, $7, $8, $9, $10, $11, $12, $13, $14, true, 'user')`,
          [
            r.orgId,
            r.id,
            r.sourceId,
            `digest-ext-${i}`,
            r.platform,
            r.authorName,
            r.title,
            r.body,
            r.rating,
            r.publishedAt,
            r.sentiment,
            r.keywords,
            r.status,
            r.status === 'open' ? null : r.publishedAt,
          ],
        );
      }
    });

    // 3. Full Org A digest readable by viewer.
    const digest = await api.query<SocialListeningWeeklyDigest>(
      'social.listening.digest.weekly',
      {},
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(digest.total).toBe(6);
    expect(digest.prevTotal).toBe(2);
    expect(digest.totalDelta).toBe(4);
    expect(digest.sentiment).toEqual({
      positive: 1,
      neutral: 1,
      negative: 2,
      urgent_complaint: 2,
      unclassified: 0,
    });
    expect(digest.negativeAndUrgent).toBe(4);
    expect(digest.prevNegativeAndUrgent).toBe(1);
    expect(digest.negativeDelta).toBe(3);
    expect(digest.reviewCount).toBe(5);
    expect(digest.avgRating).toBe(2.8);
    expect(digest.prevAvgRating).toBe(4);
    expect(digest.ratingDelta).toBe(-1.2);
    // 3 unresolved urgent/negative within the current 7d window (urgentNewestId, urgentOlderId, negativeOpenId),
    // excluding resolved items and prior-window items (negativeExtraId from 9 days ago).
    expect(digest.unresolvedUrgentCount).toBe(3);
    // Top 3 prioritizes urgent_complaint (newest first), then negative (newest first).
    expect(digest.topUrgentItems.map((item) => item.id)).toEqual([urgentNewestId, urgentOlderId, negativeOpenId]);
    expect(digest.topUrgentItems[0]?.authorName).toBe('Minh Khôi');
    expect(digest.topUrgentItems[0]?.snippet).toBe('Hàng hỏng: Hộp bị móp nặng và rò nước');
    // Top keywords & top platforms capped at 5, zero Org B leakage.
    expect(digest.topKeywords).toHaveLength(5);
    expect(digest.topKeywords[0]).toEqual({ keyword: 'giao cham', count: 3 });
    expect(digest.topKeywords.some((k) => k.keyword === 'orgb-secret' || k.keyword === 'prior-kw')).toBe(false);
    expect(digest.topPlatforms).toHaveLength(5);
    expect(digest.topPlatforms.some((p) => p.platform === 'orgb_secret_platform')).toBe(false);

    // 4. Source A filter scopes metrics and unresolved items to srcA only.
    const srcADigest = await api.query<SocialListeningWeeklyDigest>(
      'social.listening.digest.weekly',
      { sourceId: srcA.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(srcADigest.total).toBe(4);
    expect(srcADigest.prevTotal).toBe(1);
    expect(srcADigest.totalDelta).toBe(3);
    expect(srcADigest.unresolvedUrgentCount).toBe(2);
    expect(srcADigest.topUrgentItems.map((item) => item.id)).toEqual([urgentNewestId, negativeOpenId]);

    // 5. social.listening.item.get returns Org A's item and hides Org B's item (404).
    const fetched = await api.query<{ item: SocialListeningItem }>(
      'social.listening.item.get',
      { id: urgentNewestId },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(fetched.item.id).toBe(urgentNewestId);
    await expect(
      api.query('social.listening.item.get', { id: urgentNewestId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'LISTENING_ITEM_NOT_FOUND', status: 404 });
  });

  it('exposes social.listening.items.get over RPC with org tenancy, RLS isolation, invalid UUID rejection, AI gate flags, and module gate (#10225)', async () => {
    const ownerA = await person('get-owner-a');
    const memberA = await person('get-member-a');
    const viewerA = await person('get-viewer-a');
    const ownerB = await person('get-owner-b');
    const orgA = await createOrg(api, asUser(ownerA), `Listen Get A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(api, asUser(ownerB), `Listen Get B ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgA.orgId, memberA, viewerA],
      );
    });

    const itemId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_social.listening_item
           (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind,
            author_name, title, body, rating, published_at, sentiment, ai_reply_draft, status, tainted, actor_origin)
         VALUES
           ($1, $2, NULL, 'manual', 'Google Reviews', $3, 'google_reviews', 'review',
            'Minh Khoi', 'Don hang tre', 'Giao hang cham qua 2 ngay.', 1, now(), 'urgent_complaint',
            'Chao anh Minh Khoi, shop xin loi ve su bat tien nay.', 'open', true, 'user')`,
        [orgA.orgId, itemId, `get-ext-${itemId}`],
      ),
    );

    const handler = createRpcHandler(api);
    const callGet = async (userId: string, orgSlug: string, input: unknown) => {
      const ctx: RpcContext = {
        orgSlug,
        user: {
          userId,
          email: `${userId}@social-listening.test`,
          name: 'Test User',
          aal: 'aal1',
          sessionId: randomUUID(),
          mfaAt: null,
        },
      };
      const req = new Request('http://localhost/api/rpc/social/listening/items/get', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      });
      const matched = await handler.handle(req, { prefix: '/api/rpc', context: ctx });
      expect(matched.matched).toBe(true);
      return matched.response!;
    };

    // 1. Owner, member, and viewer in Org A can fetch the item via RPC.
    for (const uid of [ownerA, memberA, viewerA]) {
      const res = await callGet(uid, orgA.slug, { id: itemId });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        json: { item: SocialListeningItem; aiStopped: boolean; aiBudgetSpent: boolean };
      };
      expect(body.json.item.id).toBe(itemId);
      expect(body.json.item.tainted).toBe(true);
      expect(body.json.item.sentiment).toBe('urgent_complaint');
      expect(body.json.item.aiReplyDraft).toContain('Minh Khoi');
      expect(body.json.aiStopped).toBe(false);
      expect(body.json.aiBudgetSpent).toBe(false);
    }

    // 2. Cross-org isolation: Org B owner cannot fetch Org A's item via Org B slug (404) or Org A slug (403).
    const crossOrgRes = await callGet(ownerB, orgB.slug, { id: itemId });
    expect(crossOrgRes.status).toBe(404);

    const nonMemberRes = await callGet(ownerB, orgA.slug, { id: itemId });
    expect(nonMemberRes.status).toBe(403);

    // 3. Unknown UUID returns 404; invalid UUID is rejected with 400 before hitting the DB.
    const missingRes = await callGet(ownerA, orgA.slug, { id: randomUUID() });
    expect(missingRes.status).toBe(404);

    const invalidRes = await callGet(ownerA, orgA.slug, { id: 'not-a-valid-uuid' });
    expect(invalidRes.status).toBe(400);

    // 4. Org-level social kill-switch flips aiStopped to true cleanly.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by)
         VALUES ($1, $2, 'module', 'social', 'test pause', $3)`,
        [orgA.orgId, randomUUID(), ownerA],
      ),
    );
    const pausedRes = await callGet(ownerA, orgA.slug, { id: itemId });
    expect(pausedRes.status).toBe(200);
    const pausedBody = (await pausedRes.json()) as {
      json: { item: SocialListeningItem; aiStopped: boolean; aiBudgetSpent: boolean };
    };
    expect(pausedBody.json.aiStopped).toBe(true);

    // 5. Module gate: when social module is not installed, RPC answers 404.
    const noSocialRuntime = new Runtime(appDb, {
      manifests: TEST_MANIFESTS.filter((m) => m.name !== 'social'),
    }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    const noSocialHandler = createRpcHandler(noSocialRuntime);
    const gateReq = new Request('http://localhost/api/rpc/social/listening/items/get', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { id: itemId } }),
    });
    const gateMatched = await noSocialHandler.handle(gateReq, {
      prefix: '/api/rpc',
      context: {
        orgSlug: orgA.slug,
        user: {
          userId: ownerA,
          email: `${ownerA}@social-listening.test`,
          name: 'Test Owner',
          aal: 'aal1',
          sessionId: randomUUID(),
          mfaAt: null,
        },
      },
    });
    expect(gateMatched.matched).toBe(true);
    expect(gateMatched.response!.status).toBe(404);
  });
});
