// SPDX-License-Identifier: AGPL-3.0-only
// Projection, isolation, refusal, dedup, and apps_off invariants for `ads.wake.autoboost_refusals`
// and `ads.autoboost_refused` (#8427; follow-up of #8423 / #8201; ADR-0051 decision 13):
// - a company grant of an org reads only that org's active-rule actionable refusals (`link_needed`, `missing_field`)
//   from the last 7 days, excluding switched-off/lapsed rules, older refusals, non-actionable codes, and posts
//   already launched or awaiting approval under another rule;
// - another org's grant is refused (`401 MCP_GRANT_INVALID`), and a member-bound grant and plain browser sessions
//   (owner and member) are refused (`403`);
// - every answer carries strictly `{ ruleId, adAccountId, postId, reason, refusedAt }` and zero post copy, account
//   names, page names, links, or PII;
// - the wake sweep delivers `ads.autoboost_refused` once per `(ruleId, postId, refused_on)` strictly to company grants
//   holding `ludy.ads.draft` (never read-only, engage-only, social-only, or member-bound grants), respects `apps_off`,
//   and produces bodies accepted by `wakeBody()` with zero canaries.
// Part of the invariant suite: self-contained, importing only code under test and fixtures from `./fixtures/`.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsAutoboostRule, AdsAutoboostRun, EngageWakeAdsAutoboostRefusals } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsManifest, adsQueries } from '@ludy/mod-ads';
import { wakeBody } from '../../src/mcp-wake-body.ts';
import { engageWakeFeed } from '../../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { runWakeSweep } from '../../src/mcp-wake-sweep.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY = 'CanaryAutoboostSecret8427';
const SYSTEM = { type: 'system' as const, component: 'ads' };
const ADS_SCOPES = ['ludy.read', 'ludy.ads.draft'];

suite('ads.wake.autoboost_refusals projection, isolation, and ads.autoboost_refused wake (#8427)', () => {
  const dbName = `ludy_test_wake_ads_refused_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  let workerDb: ReturnType<typeof createDb>;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const person = async (name: string) =>
    (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@ads-wake.test`, name: null })) as string;

  async function addAccount(orgId: string, owner: string, label: string): Promise<string> {
    const connectionId = randomUUID();
    const accountId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, $4, $5)",
      [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, `Quảng cáo ${label} ${CANARY}`, owner],
    );
    await rows(
      "INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone) VALUES ($1, $2, $3, 'sandbox_ads', $4, $5, '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')",
      [orgId, accountId, connectionId, `act-${randomUUID().slice(0, 8)}`, `Tài khoản ${label} ${CANARY}`],
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
      await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = $1 AND id = $2', [orgId, accountId]);
      await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    return accountId;
  }

  async function org(tag: string) {
    const owner = await person(`owner-${tag}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag} ${CANARY}`);
    const [adm, member] = [await person(`admin-${tag}`), await person(`member-${tag}`)];
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [orgId, adm, member]);
    const pageId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'facebook_page', $3, $4, $5)",
      [orgId, pageId, String(100_000_000 + Math.floor(Math.random() * 899_999_999)), `Trang ${CANARY}`, owner],
    );
    await rows(
      "INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by) VALUES ($1, $2, 'org', 'daily', '1000000', 'VND', $4), ($1, $3, 'org', 'monthly', '50000000', 'VND', $4)",
      [orgId, randomUUID(), randomUUID(), owner],
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false)', [orgId]);
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    const accountId = await addAccount(orgId, owner, tag);

    const enableRule = async (accId: string, over: Partial<AdsAutoboostRule> = {}): Promise<string> => {
      const cfg: AdsAutoboostRule = {
        adAccountId: accId,
        goal: 'traffic',
        audience: 'vn_all',
        pageConnectionId: pageId,
        currency: 'VND',
        monthlyCap: '1000000',
        dailyBudget: '100000',
        days: 3,
        threshold: '2',
        withinDays: 7,
        ...over,
      };
      const made = await rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'ads.autoboost.enable', input: cfg }, { actor: asMfa(owner), orgId });
      await rt.execute('kernel.proposal.approve', { id: made.proposalId, revision: 1 }, { actor: asMfa(adm), orgId });
      const [found] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1 AND ad_account_id = $2', [orgId, accId]);
      return found?.id as string;
    };

    const grant = async (scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      if (kind === 'member') await rows('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Uy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? owner : null],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      return grantId;
    };

    const actor = (grantId: string, scopes: string[] = ADS_SCOPES, kind?: 'member'): UserActor => ({
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'wake-up', clientName: 'Wake-up', scopes, ...(kind ? { kind } : {}) },
    });

    const deliveries = (grantId: string) =>
      rows<{ id: string; type: string; body: { data: Record<string, string> } }>(
        'SELECT id, type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 ORDER BY created_at, id',
        [orgId, grantId],
      );

    const due = (grantId: string) => rows("UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '6 minutes' WHERE grant_id = $1", [grantId]);

    return { orgId, owner, admin: adm, member, accountId, pageId, enableRule, grant, actor, deliveries, due };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands, ...adsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries] };
    const manifests = [...TEST_MANIFESTS, adsManifest.tables];
    rt = new Runtime(createDb(appPool), { manifests, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(workerDb, { manifests, mcpEntry: 'worker' }).register(registered);
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('returns strictly ids, closed refusal reason, and instant for own org only, refusing cross-org, member-bound, and browser callers', async () => {
    const a = await org('A');
    const b = await org('B');
    const ruleA = await a.enableRule(a.accountId);
    const ruleB = await b.enableRule(b.accountId);
    const postA = randomUUID();
    const postB = randomUUID();
    // Real actionable refusal (`link_needed`) via ads.autoboost.run_one with canary copy.
    expect(
      await worker.execute<AdsAutoboostRun>(
        'ads.autoboost.run_one',
        { ruleId: ruleA, postId: postA, creative: { headline: `Tiêu đề ${CANARY}`, primaryText: `Nội dung ${CANARY}` }, linkUrl: null },
        { actor: SYSTEM, orgId: a.orgId },
      ),
    ).toEqual({ outcome: 'skipped', reason: 'plan_refused' });
    expect(
      await worker.execute<AdsAutoboostRun>(
        'ads.autoboost.run_one',
        { ruleId: ruleB, postId: postB, creative: { headline: `Tiêu đề ${CANARY}`, primaryText: `Nội dung ${CANARY}` }, linkUrl: null },
        { actor: SYSTEM, orgId: b.orgId },
      ),
    ).toEqual({ outcome: 'skipped', reason: 'plan_refused' });
    // Second actionable refusal (`missing_field`) plus exclusions: old (> 7d), non-actionable code, disabled rule, and post launched under another rule.
    const postMissing = randomUUID();
    const postOld = randomUUID();
    const postOtherCode = randomUUID();
    const postBoostedByB = randomUUID();
    const secondAccA = await addAccount(a.orgId, a.owner, 'A2');
    const ruleA2 = await a.enableRule(secondAccA, { goal: 'messages' });
    const thirdAccA = await addAccount(a.orgId, a.owner, 'A3');
    const disabledRuleA = await a.enableRule(thirdAccA);
    const postOnDisabled = randomUUID();
    await rows(
      `INSERT INTO ludy_ads.ad_autoboost_post (org_id, rule_id, ad_account_id, post_id, outcome, refusal, amount, created_at) VALUES
       ($1, $2, $3, $4, 'refused', 'missing_field', 300000, pg_catalog.now()),
       ($1, $2, $3, $5, 'refused', 'link_needed', 300000, pg_catalog.now() - interval '8 days'),
       ($1, $2, $3, $6, 'refused', 'plan_invalid', 300000, pg_catalog.now()),
       ($1, $2, $3, $7, 'refused', 'link_needed', 300000, pg_catalog.now()),
       ($1, $8, $9, $10, 'refused', 'link_needed', 300000, pg_catalog.now())`,
      [a.orgId, ruleA, a.accountId, postMissing, postOld, postOtherCode, postBoostedByB, disabledRuleA, thirdAccA, postOnDisabled],
    );
    // Rule A2 (messages) boosts `postBoostedByB`, so Uy should not be woken about Rule A's refusal of that post.
    expect(
      await worker.execute<AdsAutoboostRun>(
        'ads.autoboost.run_one',
        { ruleId: ruleA2, postId: postBoostedByB, creative: { headline: `Tiêu đề ${CANARY}`, primaryText: `Nội dung ${CANARY}` }, linkUrl: null },
        { actor: SYSTEM, orgId: a.orgId },
      ),
    ).toMatchObject({ outcome: 'launched' });
    await rt.execute('ads.autoboost.disable', { adAccountId: thirdAccA }, { actor: asUser(a.owner), orgId: a.orgId });

    const grantA = await a.grant(ADS_SCOPES);
    const asA = a.actor(grantA, ADS_SCOPES);
    const res = await worker.query<EngageWakeAdsAutoboostRefusals>('ads.wake.autoboost_refusals', {}, { actor: asA, orgId: a.orgId });
    expect(Object.keys(res)).toEqual(['refusals']);
    expect(res.refusals.map((r) => ({ postId: r.postId, reason: r.reason })).sort((x, y) => x.postId.localeCompare(y.postId))).toEqual(
      [
        { postId: postA, reason: 'link_needed' },
        { postId: postMissing, reason: 'missing_field' },
      ].sort((x, y) => x.postId.localeCompare(y.postId)),
    );
    for (const item of res.refusals) {
      expect(Object.keys(item).sort()).toEqual(['adAccountId', 'postId', 'reason', 'refusedAt', 'ruleId']);
      expect(item.ruleId).toBe(ruleA);
      expect(item.adAccountId).toBe(a.accountId);
    }
    const serialized = JSON.stringify(res);
    for (const forbidden of [CANARY, 'Tiêu đề', 'Nội dung', 'Tài khoản', 'Trang', postB, postOld, postOtherCode, postBoostedByB, postOnDisabled]) {
      expect(serialized).not.toContain(forbidden);
    }

    // Cross-org grant, member-bound grant, and browser sessions (owner and member) are all refused.
    await expect(worker.query('ads.wake.autoboost_refusals', {}, { actor: asA, orgId: b.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
    const memberGrant = await a.grant(['ludy.read'], 'member');
    await expect(rt.query('ads.wake.autoboost_refusals', {}, { actor: a.actor(memberGrant, ['ludy.read'], 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('ads.wake.autoboost_refusals', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('ads.wake.autoboost_refusals', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
  });

  it('delivers ads.autoboost_refused once per (rule, post, day) strictly to ludy.ads.draft company grants and stays quiet when ads is off', async () => {
    const o = await org('Sweep');
    const ruleId = await o.enableRule(o.accountId);
    const post = randomUUID();
    expect(
      await worker.execute<AdsAutoboostRun>(
        'ads.autoboost.run_one',
        { ruleId, postId: post, creative: { headline: `Tiêu đề ${CANARY}`, primaryText: `Nội dung ${CANARY}` }, linkUrl: null },
        { actor: SYSTEM, orgId: o.orgId },
      ),
    ).toEqual({ outcome: 'skipped', reason: 'plan_refused' });

    const adsGrant = await o.grant(['ludy.read', 'ludy.ads.draft']);
    const readOnlyGrant = await o.grant(['ludy.read']);
    const engageOnlyGrant = await o.grant(['ludy.read', 'ludy.engage.write']);
    const socialOnlyGrant = await o.grant(['ludy.read', 'ludy.social.draft']);
    const memberGrant = await o.grant(['ludy.read'], 'member');

    const feed = engageWakeFeed(worker, () => new Date('2026-11-18T05:00:00Z'));
    const sweep = () => runWakeSweep({ runtime: worker, workerDb, send: async () => undefined, evaluate: async () => ({ items: [], complete: [] }), feeds: [feed] });

    await sweep();
    const sent1 = (await o.deliveries(adsGrant)).filter((d) => d.type === 'ads.autoboost_refused');
    expect(sent1).toHaveLength(1);
    expect(sent1[0]?.body.data).toMatchObject({ rule_id: ruleId, ad_account_id: o.accountId, post_id: post, reason: 'link_needed' });
    expect(sent1[0]?.body.data.refused_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(() => wakeBody(sent1[0]?.body)).not.toThrow();
    expect(JSON.stringify(sent1)).not.toContain(CANARY);

    // Grants without `ludy.ads.draft` (or member-bound) receive nothing.
    for (const other of [readOnlyGrant, engageOnlyGrant, socialOnlyGrant, memberGrant]) {
      expect((await o.deliveries(other)).filter((d) => d.type === 'ads.autoboost_refused')).toHaveLength(0);
    }

    // Second sweep on the same day deduplicates cleanly.
    await o.due(adsGrant);
    await sweep();
    expect((await o.deliveries(adsGrant)).filter((d) => d.type === 'ads.autoboost_refused')).toHaveLength(1);

    // Turning Ads off stops waking Uy even for a brand-new refusal.
    const post2 = randomUUID();
    await rows(
      "INSERT INTO ludy_ads.ad_autoboost_post (org_id, rule_id, ad_account_id, post_id, outcome, refusal, amount) VALUES ($1, $2, $3, $4, 'refused', 'missing_field', 300000)",
      [o.orgId, ruleId, o.accountId, post2],
    );
    await rows("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['ads'] WHERE org_id = $1", [o.orgId]);
    await o.due(adsGrant);
    await sweep();
    expect((await o.deliveries(adsGrant)).filter((d) => d.type === 'ads.autoboost_refused')).toHaveLength(1);

    // Turning Ads back on delivers the new refusal once.
    await rows("UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1", [o.orgId]);
    await o.due(adsGrant);
    await sweep();
    const sentAfter = (await o.deliveries(adsGrant)).filter((d) => d.type === 'ads.autoboost_refused');
    expect(sentAfter).toHaveLength(2);
    expect(sentAfter.map((d) => d.body.data.post_id).sort()).toEqual([post, post2].sort());
  });
});
