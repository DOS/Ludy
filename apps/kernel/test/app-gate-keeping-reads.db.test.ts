// SPDX-License-Identifier: AGPL-3.0-only
// Keeping reads of live links, ad accounts, and ad launches plus AI-spend stops while apps are off (ADR-0053, #3361).
// Proves that when an app is switched off (apps_off) or loses billing entitlement, owners and admins can still list
// minimal live ids and states to revoke/stop/disconnect, while non-managers and AI agents are denied, cross-org data is
// never leaked, and ordinary gated reads/writes stay refused with 404 MODULE_OFF.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, upsertIdentity } from '@ludy/kernel';
import type {
  AdAccountLiveView,
  AdsLaunchLiveView,
  Deal,
  PipelineStage,
  Quote,
  QuoteLinkCreated,
  QuoteLinkLive,
  QuoteSent,
} from '@ludy/kernel-contract';
import { Runtime, type AgentActor } from '@ludy/kernel-runtime';
import { setLiveNotesBroker, setLiveNotesEnabled, setSummaryEnabled } from '@ludy/mod-meetings';
import { loadConfig } from '../src/config.ts';
import { moduleDefinitions } from '../src/kernel.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.keeping_reads' };

interface SocialReportLinkLive {
  id: string;
  scheduled: boolean;
  state: 'live';
  createdAt: string;
  expiresAt: string;
}

interface SocialReviewLinkLive {
  id: string;
  kind: 'post' | 'plan';
  postId: string | null;
  state: 'live';
  createdAt: string;
  expiresAt: string;
}

suite('keeping reads and AI-spend stops while apps are off (#3361)', () => {
  const dbName = `ludy_test_keeping_reads_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let defs: ReturnType<typeof moduleDefinitions>;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: '7e1c2b4a-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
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

  const person = (name: string) =>
    upsertIdentity(db, { issuer: 'keeping-reads', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@keeping.test`, name: null });

  async function makeOrg(withAgent = false) {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const adminUser = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [
        orgId,
        adminUser,
        member,
        viewer,
      ]),
    );
    let agent: AgentActor | null = null;
    if (withAgent) {
      const { agentId, positionId } = await rt.execute<{ agentId: string; positionId: string }>(
        'kernel.agent.template.install',
        { templateKey: 'finance.chief_accountant', reportsTo: null },
        { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
      );
      await rt.execute('kernel.task.create', { title: 'Keep read check', assigneePositionId: positionId }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
      const started = await workerRt.execute<{ runId: string | null }>('kernel.agent.run.start', { agentId }, { actor: SYSTEM, orgId });
      if (!started.runId) throw new Error('expected agent run');
      agent = { type: 'agent', agentId, runId: started.runId };
    }
    return { orgId, owner, adminUser, member, viewer, agent };
  }

  const setApp = (orgId: string, ownerId: string, module: string, enabled: boolean) =>
    rt.execute('kernel.org.set_app', { module, enabled }, { actor: asUser(ownerId), orgId });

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
    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');
    pool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: workerUrl, max: 2 });
    db = createDb(pool);
    const config = loadConfig({
      DATABASE_URL: appUrl,
      WORKER_DATABASE_URL: workerUrl,
      AUTH_JWT_SECRET: 'test-only-keeping-reads-secret-0123456789',
      AUTH_ISSUER: 'keeping-reads-auth',
    });
    defs = moduleDefinitions(config);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(defs);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);
    setLiveNotesEnabled(true);
    setLiveNotesBroker(true);
    setSummaryEnabled(true);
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

  it('lists live social report and review links (ids and state only) while Social is off and lets owners/admins revoke them', async () => {
    const o = await makeOrg(true);
    const other = await makeOrg();

    const seedPost = async (orgId: string, ownerId: string, body: string) => {
      const connId = randomUUID();
      await admin((c) =>
        c.query('INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)', [
          orgId,
          connId,
          'sandbox',
          `acct-${connId.slice(0, 8)}`,
          'Secret Page Name',
          ownerId,
        ]),
      );
      const { postId } = await rt.execute<{ postId: string }>(
        'social.post.create',
        { body, channels: [{ connectionId: connId }] },
        { actor: asUser(ownerId), orgId },
      );
      return postId;
    };

    const postId = await seedPost(o.orgId, o.owner, 'Confidential post copy');
    const otherPostId = await seedPost(other.orgId, other.owner, 'Other org post');

    const liveReport = await rt.execute<{ linkId: string }>(
      'social.report_link.create',
      { periodStart: '2026-10-01T00:00:00Z', periodEnd: '2026-10-31T00:00:00Z', title: 'Secret Report Title', note: 'Secret Report Note', days: 7 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const revokedReport = await rt.execute<{ linkId: string }>(
      'social.report_link.create',
      { periodStart: '2026-10-01T00:00:00Z', periodEnd: '2026-10-31T00:00:00Z', title: 'Already Revoked', days: 7 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute('social.report_link.revoke', { linkId: revokedReport.linkId }, { actor: asUser(o.owner), orgId: o.orgId });

    const expiredReport = await rt.execute<{ linkId: string }>(
      'social.report_link.create',
      { periodStart: '2026-10-01T00:00:00Z', periodEnd: '2026-10-31T00:00:00Z', title: 'Expired Report', days: 1 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await admin((c) =>
      c.query("UPDATE ludy_social.report_link SET created_at = now() - interval '3 days', expires_at = now() - interval '1 minute' WHERE id = $1", [
        expiredReport.linkId,
      ]),
    );

    const otherReport = await rt.execute<{ linkId: string }>(
      'social.report_link.create',
      { periodStart: '2026-10-01T00:00:00Z', periodEnd: '2026-10-31T00:00:00Z', title: 'Other Org Report', days: 7 },
      { actor: asUser(other.owner), orgId: other.orgId },
    );

    const livePostReview = await rt.execute<{ linkId: string }>(
      'social.review_link.create',
      { postId, days: 5 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const livePlanReview = await rt.execute<{ linkId: string }>(
      'social.review_link.create_plan',
      { postIds: [postId], days: 5 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const expiredReview = await rt.execute<{ linkId: string }>(
      'social.review_link.create',
      { postId, days: 1 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await admin((c) =>
      c.query("UPDATE ludy_social.review_link SET created_at = now() - interval '3 days', expires_at = now() - interval '1 minute' WHERE id = $1", [
        expiredReview.linkId,
      ]),
    );
    const otherReview = await rt.execute<{ linkId: string }>(
      'social.review_link.create',
      { postId: otherPostId, days: 5 },
      { actor: asUser(other.owner), orgId: other.orgId },
    );

    await setApp(o.orgId, o.owner, 'social', false);
    try {
      // Ordinary Social reads and creates remain gated with 404 MODULE_OFF.
      await expect(rt.query('social.report_link.list', {}, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });
      await expect(
        rt.execute(
          'social.report_link.create',
          { periodStart: '2026-10-01T00:00:00Z', periodEnd: '2026-10-31T00:00:00Z' },
          { actor: asUser(o.owner), orgId: o.orgId },
        ),
      ).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });
      await expect(rt.query('social.review_link.list', { postId }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });
      await expect(rt.query('social.review_link.list_plans', {}, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });

      // Non-managers and AI agents are refused even on keeping reads.
      for (const actor of [asUser(o.member), asUser(o.viewer), o.agent!]) {
        await expect(rt.query('social.report_link.live', {}, { actor, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
        await expect(rt.query('social.review_link.live', {}, { actor, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
      }

      // Owner and admin see only live links of their own org, ids and state only.
      for (const who of [o.owner, o.adminUser]) {
        const reports = await rt.query<SocialReportLinkLive[]>('social.report_link.live', {}, { actor: asUser(who), orgId: o.orgId });
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({ id: liveReport.linkId, scheduled: false, state: 'live' });
        expect(Object.keys(reports[0]!).sort()).toEqual(['createdAt', 'expiresAt', 'id', 'scheduled', 'state']);
        expect(JSON.stringify(reports)).not.toContain('Secret Report');
        expect(reports.map((r) => r.id)).not.toContain(otherReport.linkId);

        const reviews = await rt.query<SocialReviewLinkLive[]>('social.review_link.live', {}, { actor: asUser(who), orgId: o.orgId });
        expect(reviews.map((r) => r.id).sort()).toEqual([livePlanReview.linkId, livePostReview.linkId].sort());
        expect(reviews.find((r) => r.id === livePostReview.linkId)).toMatchObject({ kind: 'post', postId, state: 'live' });
        expect(reviews.find((r) => r.id === livePlanReview.linkId)).toMatchObject({ kind: 'plan', postId: null, state: 'live' });
        expect(JSON.stringify(reviews)).not.toContain('Confidential');
        expect(reviews.map((r) => r.id)).not.toContain(otherReview.linkId);
      }

      // Revoking with the discovered ids works while Social is off, and removes them from the live lists.
      await rt.execute('social.report_link.revoke', { linkId: liveReport.linkId }, { actor: asUser(o.adminUser), orgId: o.orgId });
      await rt.execute('social.review_link.revoke', { linkId: livePostReview.linkId }, { actor: asUser(o.adminUser), orgId: o.orgId });
      await rt.execute('social.review_link.revoke', { linkId: livePlanReview.linkId }, { actor: asUser(o.owner), orgId: o.orgId });

      expect(await rt.query('social.report_link.live', {}, { actor: asUser(o.owner), orgId: o.orgId })).toEqual([]);
      expect(await rt.query('social.review_link.live', {}, { actor: asUser(o.owner), orgId: o.orgId })).toEqual([]);
    } finally {
      await setApp(o.orgId, o.owner, 'social', true);
    }
  });

  it('lists live CRM quote links (ids and state only) while CRM is off or unentitled and lets owners/admins revoke them', async () => {
    const o = await makeOrg(true);
    const other = await makeOrg();

    const makeQuoteLink = async (org: { orgId: string; owner: string; member: string }, buyerName: string) => {
      const partyId = await admin((c) =>
        c
          .query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, $2, 'organization', '0312345678', '12 Le Loi') RETURNING id", [
            org.orgId,
            buyerName,
          ])
          .then((r) => r.rows[0]!.id),
      );
      await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(org.owner), orgId: org.orgId });
      const deal = await rt.execute<Deal>(
        'crm.deal.create',
        { partyId, title: `${buyerName} Deal`, amount: '15000000', expectedClose: '2026-12-31' },
        { actor: asUser(org.member), orgId: org.orgId },
      );
      const q1 = await rt.execute<Quote>('crm.quote.save', { dealId: deal.id, lines: [] }, { actor: asUser(org.member), orgId: org.orgId });
      const ready = await rt.execute<Quote>(
        'crm.quote.save',
        {
          quoteId: q1.id,
          version: q1.version,
          lines: [{ kind: 'item', description: 'Goi ke toan', unit: 'goi', quantity: '1', unitPrice: '5000000', vatRate: '10%' }],
        },
        { actor: asUser(org.member), orgId: org.orgId },
      );
      const sent = await rt.execute<QuoteSent>(
        'crm.quote.send',
        { quoteId: ready.id, version: ready.version, via: 'link' },
        { actor: asUser(org.member), orgId: org.orgId },
      );
      const created = await rt.execute<QuoteLinkCreated>('crm.quote.create_link', { quoteId: sent.quote.id }, { actor: asUser(org.member), orgId: org.orgId });
      return { quoteId: sent.quote.id, linkId: created.linkId };
    };

    const live = await makeQuoteLink(o, 'Secret Buyer Co');
    const expired = await rt.execute<QuoteLinkCreated>('crm.quote.create_link', { quoteId: live.quoteId }, { actor: asUser(o.member), orgId: o.orgId });
    await admin((c) =>
      c.query("UPDATE ludy_crm.quote_link SET created_at = now() - interval '3 days', expires_at = now() - interval '1 minute' WHERE id = $1", [expired.linkId]),
    );
    const otherLink = await makeQuoteLink(other, 'Other Org Buyer');

    // Entitlement loss path (unentitled to crm even when apps_off is empty).
    const unentitledRt = new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => [] }).register(defs);
    await expect(unentitledRt.query('crm.quote.list', {}, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });
    const viaEnt = await unentitledRt.query<QuoteLinkLive[]>('crm.quote.live_links', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(viaEnt.map((l) => l.id)).toEqual([live.linkId]);

    await setApp(o.orgId, o.owner, 'crm', false);
    try {
      await expect(rt.query('crm.quote.list', {}, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });
      await expect(rt.query('crm.quote.get', { quoteId: live.quoteId }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({
        status: 404,
        code: 'MODULE_OFF',
      });
      await expect(rt.execute('crm.quote.create_link', { quoteId: live.quoteId }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({
        status: 404,
        code: 'MODULE_OFF',
      });

      for (const actor of [asUser(o.member), asUser(o.viewer), o.agent!]) {
        await expect(rt.query('crm.quote.live_links', {}, { actor, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
      }

      for (const who of [o.owner, o.adminUser]) {
        const links = await rt.query<QuoteLinkLive[]>('crm.quote.live_links', {}, { actor: asUser(who), orgId: o.orgId });
        expect(links).toHaveLength(1);
        expect(links[0]).toMatchObject({ id: live.linkId, quoteId: live.quoteId, state: 'live' });
        expect(Object.keys(links[0]!).sort()).toEqual(['createdAt', 'expiresAt', 'id', 'quoteId', 'state']);
        expect(JSON.stringify(links)).not.toContain('Secret Buyer');
        expect(links.map((l) => l.id)).not.toContain(otherLink.linkId);
      }

      await rt.execute('crm.quote.revoke_link', { linkId: live.linkId }, { actor: asUser(o.adminUser), orgId: o.orgId });
      expect(await rt.query('crm.quote.live_links', {}, { actor: asUser(o.owner), orgId: o.orgId })).toEqual([]);
    } finally {
      await setApp(o.orgId, o.owner, 'crm', true);
    }
  });

  it('lists ads accounts and open/winding-down launches (ids and state only) while Ads is off and lets owners/admins stop and disconnect', async () => {
    const o = await makeOrg(true);
    const other = await makeOrg();

    const seedAdAccount = async (orgId: string, ownerId: string, name: string) => {
      const readConn = randomUUID();
      const acctId = randomUUID();
      await admin(async (c) => {
        await c.query(
          "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, scopes, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, $4, '{}', $5)",
          [orgId, readConn, `sbx-read-${readConn.slice(0, 8)}`, name, ownerId],
        );
        await c.query(
          "INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone) VALUES ($1, $2, $3, 'sandbox_ads', $4, $5, '2026-01-01', 'VND', 'Asia/Ho_Chi_Minh')",
          [orgId, acctId, readConn, `sbx-${acctId.slice(0, 8)}`, name],
        );
      });
      return acctId;
    };

    const windDown = async (orgId: string, launchId: string) => {
      const client = new pg.Client({ connectionString: workerUrl });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        await client.query('SELECT ludy_ads.wind_down_take($1::uuid, $2::uuid, 600)', [orgId, launchId]);
        await client.query('SELECT ludy_ads.wind_down_settle($1::uuid, $2::uuid, true, NULL, NULL)', [orgId, launchId]);
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
    };

    const seedLaunch = async (orgId: string, ownerId: string, accountId: string, state: 'queued' | 'launching' | 'needs_attention' | 'stopped' | 'cancelled', woundDown = false) => {
      const draftId = randomUUID();
      const launchId = randomUUID();
      const hash = `sha256:${createHash('sha256').update(launchId).digest('hex')}`;
      await admin(async (c) => {
        await c.query("INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, created_by) VALUES ($1, $2, $3, 'Secret Campaign', 'traffic', $4)", [
          orgId,
          draftId,
          accountId,
          ownerId,
        ]);
        await c.query(
          `INSERT INTO ludy_ads.ad_launch (org_id, id, ad_account_id, draft_id, proposal_id, plan_hash, currency, daily_budget, start_on, end_on, amount, commit_until, created_by, state)
           VALUES ($1, $2, $3, $4, $5, $6, 'VND', '100000', '2026-11-20', '2026-12-20', '3100000', '2026-12-20', $7, 'queued')`,
          [orgId, launchId, accountId, draftId, randomUUID(), hash, ownerId],
        );
        if (state !== 'queued') {
          const client = new pg.Client({ connectionString: workerUrl });
          await client.connect();
          try {
            await client.query('BEGIN');
            await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
            if (state === 'launching' || state === 'needs_attention' || state === 'stopped') {
              await client.query("UPDATE ludy_ads.ad_launch SET state = 'launching' WHERE org_id = $1 AND id = $2", [orgId, launchId]);
            }
            if (state === 'needs_attention') {
              await client.query("UPDATE ludy_ads.ad_launch SET state = 'needs_attention', stop_reason = 'transient' WHERE org_id = $1 AND id = $2", [
                orgId,
                launchId,
              ]);
            } else if (state === 'stopped') {
              await client.query(
                "UPDATE ludy_ads.ad_launch SET state = 'stopped', stop_reason = 'stopped', commit_until = '2026-11-30' WHERE org_id = $1 AND id = $2",
                [orgId, launchId],
              );
            } else if (state === 'cancelled') {
              await client.query("UPDATE ludy_ads.ad_launch SET state = 'cancelled', stop_reason = 'cancelled' WHERE org_id = $1 AND id = $2", [
                orgId,
                launchId,
              ]);
            }
            await client.query('COMMIT');
          } finally {
            await client.end();
          }
          if (state === 'stopped' && woundDown) {
            await windDown(orgId, launchId);
          }
        }
      });
      return launchId;
    };

    const acctId = await seedAdAccount(o.orgId, o.owner, 'Secret Brand Ad Account');
    const otherAcctId = await seedAdAccount(other.orgId, other.owner, 'Other Org Ad Account');

    const queuedId = await seedLaunch(o.orgId, o.owner, acctId, 'queued');
    const launchingId = await seedLaunch(o.orgId, o.owner, acctId, 'launching');
    const attentionId = await seedLaunch(o.orgId, o.owner, acctId, 'needs_attention');
    const windingId = await seedLaunch(o.orgId, o.owner, acctId, 'stopped', false);
    const woundDownId = await seedLaunch(o.orgId, o.owner, acctId, 'stopped', true);
    const cancelledId = await seedLaunch(o.orgId, o.owner, acctId, 'cancelled');
    const otherLaunchId = await seedLaunch(other.orgId, other.owner, otherAcctId, 'launching');

    // Simulate Ads entitlement loss (note kernel.org.set_app refuses while launches are open, so test with entitlement port AND after stopping via set_app).
    const unentitledRt = new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => [] }).register(defs);
    await expect(unentitledRt.query('ads.account.list', {}, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });
    await expect(unentitledRt.query('ads.campaign.drafts', {}, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });
    await expect(unentitledRt.query('ads.write.state', {}, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });

    for (const actor of [asUser(o.member), asUser(o.viewer), o.agent!]) {
      await expect(unentitledRt.query('ads.account.live', {}, { actor, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
      await expect(unentitledRt.query('ads.launch.live', {}, { actor, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    }

    for (const who of [o.owner, o.adminUser]) {
      const accts = await unentitledRt.query<AdAccountLiveView[]>('ads.account.live', {}, { actor: asUser(who), orgId: o.orgId });
      expect(accts).toEqual([
        {
          id: acctId,
          provider: 'sandbox_ads',
          connectionStatus: 'active',
          writeEnabled: false,
          writeConnectionStatus: null,
          canRunAds: false,
        },
      ]);
      expect(JSON.stringify(accts)).not.toContain('Secret Brand');
      expect(accts.map((a) => a.id)).not.toContain(otherAcctId);

      const launches = await unentitledRt.query<AdsLaunchLiveView[]>('ads.launch.live', {}, { actor: asUser(who), orgId: o.orgId });
      expect(launches.map((l) => l.id).sort()).toEqual([queuedId, launchingId, attentionId, windingId].sort());
      expect(launches.find((l) => l.id === launchingId)).toMatchObject({ adAccountId: acctId, state: 'launching', windDownState: null });
      expect(launches.find((l) => l.id === windingId)).toMatchObject({ adAccountId: acctId, state: 'stopped', windDownState: 'pending' });
      expect(launches.map((l) => l.id)).not.toContain(woundDownId);
      expect(launches.map((l) => l.id)).not.toContain(cancelledId);
      expect(launches.map((l) => l.id)).not.toContain(otherLaunchId);
      expect(JSON.stringify(launches)).not.toContain('3100000');
    }

    // Stop launches using ids from ads.launch.live while unentitled, then disconnect account using id from ads.account.live.
    await unentitledRt.execute('ads.launch.stop', { launchId: launchingId }, { actor: asUser(o.adminUser), orgId: o.orgId });
    await unentitledRt.execute('ads.launch.stop', { launchId: attentionId }, { actor: asUser(o.owner), orgId: o.orgId });
    await unentitledRt.execute('ads.account.disconnect', { adAccountId: acctId }, { actor: asUser(o.adminUser), orgId: o.orgId });

    const acctsAfter = await unentitledRt.query<AdAccountLiveView[]>('ads.account.live', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(acctsAfter[0]).toMatchObject({
      id: acctId,
      connectionStatus: 'revoked',
      writeEnabled: false,
      writeConnectionStatus: null,
      canRunAds: false,
    });
    const launchesAfter = await unentitledRt.query<AdsLaunchLiveView[]>('ads.launch.live', {}, { actor: asUser(o.owner), orgId: o.orgId });
    // queued was cancelled by disconnect, stopped launches stay visible while winding down.
    expect(launchesAfter.map((l) => l.id).sort()).toEqual([launchingId, attentionId, windingId].sort());
    expect(launchesAfter.every((l) => l.state === 'stopped' && l.windDownState === 'pending')).toBe(true);

    // Mark wound down and test with apps_off = ['ads'] as well.
    for (const id of [launchingId, attentionId, windingId]) {
      await windDown(o.orgId, id);
    }
    await setApp(o.orgId, o.owner, 'ads', false);
    try {
      expect(await rt.query<AdsLaunchLiveView[]>('ads.launch.live', {}, { actor: asUser(o.owner), orgId: o.orgId })).toEqual([]);
      expect(await rt.query<AdAccountLiveView[]>('ads.account.live', {}, { actor: asUser(o.owner), orgId: o.orgId })).toHaveLength(1);
    } finally {
      await setApp(o.orgId, o.owner, 'ads', true);
    }
  });

  it('allows meetings.live.stop and meetings.translation.transcript_stop to stop AI spend while Meetings is off', async () => {
    const o = await makeOrg();
    const meetingId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, live_notes)
         VALUES ($1, $2, 'Live Stop Meeting', 'vi', now(), $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365, true)`,
        [o.orgId, meetingId, o.member],
      );
      await c.query('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [
        o.orgId,
        randomUUID(),
        meetingId,
        o.adminUser,
      ]);
      await c.query(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         VALUES ($1, $2, $3, 0, 15, 'Nguoi noi 1', 'Xin chao cac ban', 'published')`,
        [o.orgId, randomUUID(), meetingId],
      );
      // Seed one live_chunk so meetings.live.start opens a live_notes Vy run.
      const fileId = randomUUID();
      const sha = 'a'.repeat(64);
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, 'chunk-0.bin', 'application/octet-stream', 100, 'meeting_audio')`,
        [o.orgId, fileId, sha, `org/${o.orgId}/${sha}`],
      );
      await c.query(
        `INSERT INTO ludy_meetings.live_chunk (org_id, id, meeting_id, seq, file_id, size_bytes, length_seconds)
         VALUES ($1, $2, $3, 0, $4, 100, 15)`,
        [o.orgId, randomUUID(), meetingId, fileId],
      );
    });

    // Start both AI runs while Meetings is on.
    await rt.execute('meetings.live.start', { meetingId }, { actor: asUser(o.member), orgId: o.orgId });
    await rt.execute('meetings.translation.transcript_start', { meetingId }, { actor: asUser(o.adminUser), orgId: o.orgId });

    // Entitlement loss turns Meetings off even while the recording is active.
    const unentitledRt = new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => [] }).register(defs);

    await expect(unentitledRt.query('meetings.live.status', { meetingId }, { actor: asUser(o.member), orgId: o.orgId })).rejects.toMatchObject({
      status: 404,
      code: 'MODULE_OFF',
    });
    await expect(unentitledRt.query('meetings.translation.transcript_get', { meetingId }, { actor: asUser(o.adminUser), orgId: o.orgId })).rejects.toMatchObject({
      status: 404,
      code: 'MODULE_OFF',
    });

    // Both stop commands still succeed while Meetings is off and cancel the running Vy AI runs.
    expect(await unentitledRt.execute('meetings.live.stop', { meetingId }, { actor: asUser(o.member), orgId: o.orgId })).toMatchObject({
      meetingId,
      stopped: true,
    });
    expect(await unentitledRt.execute('meetings.live.stop', { meetingId }, { actor: asUser(o.member), orgId: o.orgId })).toMatchObject({
      meetingId,
      stopped: false,
    });

    // Another user cannot cancel adminUser's translation run, and adminUser can cancel their own.
    expect(await unentitledRt.execute('meetings.translation.transcript_stop', { meetingId }, { actor: asUser(o.member), orgId: o.orgId })).toMatchObject({
      meetingId,
      stopped: false,
    });
    expect(await unentitledRt.execute('meetings.translation.transcript_stop', { meetingId }, { actor: asUser(o.adminUser), orgId: o.orgId })).toMatchObject({
      meetingId,
      stopped: true,
    });

    // Ended meeting also lets kernel.org.set_app turn Meetings off, and transcript_stop still runs.
    await admin((c) => c.query("UPDATE ludy_meetings.meeting SET ended_at = now(), status = 'completed' WHERE id = $1", [meetingId]));
    await rt.execute('meetings.translation.transcript_start', { meetingId }, { actor: asUser(o.adminUser), orgId: o.orgId });
    await setApp(o.orgId, o.owner, 'meetings', false);
    try {
      expect(await rt.execute('meetings.translation.transcript_stop', { meetingId }, { actor: asUser(o.adminUser), orgId: o.orgId })).toMatchObject({
        meetingId,
        stopped: true,
      });
    } finally {
      await setApp(o.orgId, o.owner, 'meetings', true);
    }
  });
});
