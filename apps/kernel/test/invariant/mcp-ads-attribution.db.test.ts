// SPDX-License-Identifier: AGPL-3.0-only
// Projection, decimal-cost math, privacy/canary exclusion, org RLS isolation, intake first-touch preservation,
// and access-gate invariants for `ads.mcp.attribution` (`ludy_ads_attribution`) and `ads.attribution.report` (#6825).
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsAttributionReport } from '@ludy/kernel-contract';
import { DomainError, Runtime, type SystemActor, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsManifest, adsQueries } from '@ludy/mod-ads';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ZWSP = '\u200b';
const RLO = '\u202e';
const BEL = '\u0007';

const CANARY_CUSTOMER_NAME = 'CANARY-CUSTOMER-6825';
const CANARY_MESSAGE_BODY = 'CANARY-MESSAGE-BODY-6825';
const CANARY_DEAL_TITLE = 'CANARY-DEAL-TITLE-6825';
const CANARY_FOREIGN_CAMPAIGN = 'CANARY-ORG-B-CAMPAIGN-6825';
const CANARY_FOREIGN_AD = 'ad_org_b_6825';
const CANARY_FALLBACK_NUM = '777888999000';
const CANARY_EXT_ACCT = 'act_secret_6825';

const RESPONSE_KEYS = ['campaigns', 'crmAvailable', 'from', 'tainted', 'to', 'truncated', 'unlinkedAds', 'unlinkedAdsTruncated', 'wonAmountCurrency'];
const CAMPAIGN_KEYS = [
  'adAccountId',
  'adAccountName',
  'campaignExternalId',
  'campaignName',
  'conversations',
  'costPerConversation',
  'costPerWonDeal',
  'currency',
  'launchId',
  'spend',
  'wonAmount',
  'wonDeals',
];
const UNLINKED_AD_KEYS = ['conversations', 'referralAdId', 'wonAmount', 'wonDeals'];

const WINDOW_FROM = '2026-11-01';
const WINDOW_TO = '2026-11-30';
const SYSTEM: SystemActor = { type: 'system', component: 'conversations' };

suite('the Meta ad attribution MCP read and human report: projection, decimal costs, privacy, RLS, and gates (#6825)', () => {
  const dbName = `ludy_test_mcp_ads_attr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  const users = { owner: '', admin: '', member: '', viewer: '', foreign: '' };
  type RoleKey = keyof typeof users;

  const accounts = { main: '', fallback: '', orgB: '' };
  const launches = { camp1: '', camp2: '', orgB: '' };
  let pageConnA = '';
  let pageConnB = '';
  let partyA1 = '';
  let partyA2 = '';
  let partyB1 = '';

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  let grantCounter = 0;
  async function insertGrant(
    org: string,
    userId: string,
    kind: 'company' | 'member',
    scopes: readonly string[] = ['ludy.read'],
    dbScopes: readonly string[] = kind === 'member' || !scopes.includes('ludy.read') ? ['ludy.read'] : scopes,
  ): Promise<UserActor> {
    const id = randomUUID();
    grantCounter += 1;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP Client', 'mcp.example.com', $5, $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, userId, `client-${grantCounter}-${id}`, dbScopes, `oauth-${id}`, kind, kind === 'member' ? userId : null],
    );
    return { type: 'user', userId, aal: 'aal1', mcp: { grantId: id, clientId: `client-${grantCounter}`, clientName: 'Test MCP Client', scopes, kind } };
  }

  const asGrant = async (who: RoleKey, kind: 'company' | 'member' = 'company', org = orgA, scopes: readonly string[] = ['ludy.read']) => ({
    actor: await insertGrant(org, users[who], kind, scopes),
    orgId: org,
  });
  const asUser = (who: RoleKey): UserActor => ({ type: 'user', userId: users[who], aal: 'aal1', sessionId: randomUUID() });

  const readAttribution = async (
    input: unknown = { from: WINDOW_FROM, to: WINDOW_TO },
    who: RoleKey = 'owner',
    kind: 'company' | 'member' = 'company',
    org = orgA,
    scopes: readonly string[] = ['ludy.read'],
  ): Promise<AdsAttributionReport> => runtime.query<AdsAttributionReport>('ads.mcp.attribution', input, await asGrant(who, kind, org, scopes));

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function seedChannel(opts: { org: string; ownerId: string; provider: string; name: string; externalId: string }): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
      [opts.org, id, opts.provider, opts.externalId, opts.name, opts.ownerId],
    );
    return id;
  }

  async function seedAdAccount(opts: {
    org: string;
    ownerId: string;
    name: string;
    currency: string;
    externalId: string;
  }): Promise<{ id: string; legalEntityId: string }> {
    const connId = await seedChannel({
      org: opts.org,
      ownerId: opts.ownerId,
      provider: 'meta_ads',
      name: 'Meta Ads conn',
      externalId: `conn-${randomUUID().slice(0, 8)}`,
    });
    const leRow = await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`, [opts.org]);
    const legalEntityId = leRow.rows[0]?.id as string;
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
       VALUES ($1, $2, $3, $4, 'meta_ads', $5, $6, '2026-01-01', $7, 'Asia/Ho_Chi_Minh')`,
      [opts.org, id, legalEntityId, connId, opts.externalId, opts.name, opts.currency],
    );
    return { id, legalEntityId };
  }

  async function seedLaunchWithAd(opts: {
    org: string;
    ownerId: string;
    adAccountId: string;
    legalEntityId: string;
    campaignExternalId: string;
    campaignName: string;
    adExternalId: string;
    currency: string;
  }): Promise<string> {
    const draftId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, legal_entity_id, name, objective, status, daily_budget, start_on, end_on, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'messenger', 'draft', 100000, '2026-11-01', '2026-11-10', $6, $6)`,
      [opts.org, draftId, opts.adAccountId, opts.legalEntityId, opts.campaignName, opts.ownerId],
    );
    const launchId = randomUUID();
    const proposalId = randomUUID();
    const planHash = `sha256:${'a'.repeat(64)}`;
    await sqlAdmin(
      `INSERT INTO ludy_ads.ad_launch (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, currency, daily_budget, start_on, end_on, amount, commit_until, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', $8, 100000, '2026-11-01', '2026-11-10', 1000000, '2026-11-10', $9, $9)`,
      [opts.org, launchId, opts.adAccountId, opts.legalEntityId, draftId, proposalId, planHash, opts.currency, opts.ownerId],
    );
    await sqlAdmin(
      `INSERT INTO ludy_ads.ad_object (org_id, id, ad_account_id, legal_entity_id, launch_id, slot, level, external_id, name)
       VALUES ($1, $2, $3, $4, $5, 'campaign', 'campaign', $6, $7),
              ($1, $8, $3, $4, $5, 'ad_1', 'ad', $9, 'Ad 1')`,
      [opts.org, randomUUID(), opts.adAccountId, opts.legalEntityId, launchId, opts.campaignExternalId, opts.campaignName, randomUUID(), opts.adExternalId],
    );
    return launchId;
  }

  async function seedWonDeal(opts: { org: string; ownerId: string; partyId: string; title: string; amount: string; closedAt: string }): Promise<void> {
    let stageId = (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 AND kind = 'won' LIMIT 1`, [opts.org])).rows[0]?.id;
    if (!stageId) {
      stageId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Won', 'won', 10)`,
        [opts.org, stageId],
      );
    }
    await sqlAdmin(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, currency, stage_id, sort_key, closed_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'VND', $6, $7, $8::timestamptz, $9, $9)`,
      [opts.org, randomUUID(), opts.partyId, opts.title, opts.amount, stageId, `a${randomUUID().slice(0, 6)}`, opts.closedAt, opts.ownerId],
    );
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { [dbIds.role('app')]: 'mcp-ads-attr-app-pw', [dbIds.role('worker')]: 'mcp-ads-attr-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'mcp-ads-attr-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 5 }, dbIds);
    pools.push(appPool);
    const appDb = createDb(appPool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.role('worker');
    workerUrl.password = 'mcp-ads-attr-worker-pw';
    const workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 5 }, dbIds);
    pools.push(workerPool);
    const workerDb = createDb(workerPool);

    const manifests = [...TEST_MANIFESTS, adsManifest.tables];
    const defs = {
      commands: [...kernelCommands, ...adsCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries, ...crmQueries],
    };
    runtime = new Runtime(appDb, { manifests }).register(defs);
    workerRuntime = new Runtime(workerDb, { manifests }).register(defs);

    for (const key of ['owner', 'admin', 'member', 'viewer', 'foreign'] as const) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'mcp-ads-attr',
        subject: key,
        email: `${key}@mcp-ads-attr.test`,
        name: `User ${key}`,
      });
    }

    orgA = (await createOrg(runtime, asUser('owner'), 'Org Attr A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org Attr B')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.member, users.viewer],
    );
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    // Seed Org A Meta ad accounts, launches, objects, and spend.
    const accMain = await seedAdAccount({ org: orgA, ownerId: users.owner, name: 'Main Meta\nAccount', currency: 'VND', externalId: CANARY_EXT_ACCT });
    const accFallback = await seedAdAccount({ org: orgA, ownerId: users.owner, name: `Meta ad account ${CANARY_FALLBACK_NUM}`, currency: 'USD', externalId: 'act_fb_2' });
    const accB = await seedAdAccount({ org: orgB, ownerId: users.foreign, name: 'Org B Ads', currency: 'VND', externalId: 'act_org_b' });
    accounts.main = accMain.id;
    accounts.fallback = accFallback.id;
    accounts.orgB = accB.id;

    launches.camp1 = await seedLaunchWithAd({
      org: orgA,
      ownerId: users.owner,
      adAccountId: accMain.id,
      legalEntityId: accMain.legalEntityId,
      campaignExternalId: 'camp_meta_1',
      campaignName: `Tet Promo${ZWSP}${RLO}${BEL}\nLine2`,
      adExternalId: '238500000001',
      currency: 'VND',
    });
    launches.camp2 = await seedLaunchWithAd({
      org: orgA,
      ownerId: users.owner,
      adAccountId: accFallback.id,
      legalEntityId: accFallback.legalEntityId,
      campaignExternalId: 'camp_meta_2',
      campaignName: 'USD Zero Conv Campaign',
      adExternalId: '238500000002',
      currency: 'USD',
    });
    launches.orgB = await seedLaunchWithAd({
      org: orgB,
      ownerId: users.foreign,
      adAccountId: accB.id,
      legalEntityId: accB.legalEntityId,
      campaignExternalId: 'camp_org_b',
      campaignName: CANARY_FOREIGN_CAMPAIGN,
      adExternalId: CANARY_FOREIGN_AD,
      currency: 'VND',
    });

    // Spend: camp_meta_1 = 300000 + 200000 = 500000 VND; camp_meta_2 = 12.34 USD; Org B = 999000 VND.
    await sqlAdmin(
      `INSERT INTO ludy_ads.ad_spend_day (org_id, id, ad_account_id, legal_entity_id, level, external_object_id, object_name, day, currency, spend, impressions, clicks)
       VALUES ($1, $2, $3, $4, 'campaign', 'camp_meta_1', $5, '2026-11-05', 'VND', 300000, 1000, 40),
              ($1, $6, $3, $4, 'campaign', 'camp_meta_1', $5, '2026-11-06', 'VND', 200000, 800, 30),
              ($1, $7, $8, $9, 'campaign', 'camp_meta_2', 'USD Zero Conv Campaign', '2026-11-07', 'USD', 12.34, 500, 10),
              ($10, $11, $12, $13, 'campaign', 'camp_org_b', $14, '2026-11-05', 'VND', 999000, 2000, 80)`,
      [
        orgA, randomUUID(), accMain.id, accMain.legalEntityId, `Tet Promo${ZWSP}${RLO}${BEL}\nLine2`,
        randomUUID(),
        randomUUID(), accFallback.id, accFallback.legalEntityId,
        orgB, randomUUID(), accB.id, accB.legalEntityId, CANARY_FOREIGN_CAMPAIGN,
      ],
    );

    // Seed Facebook Pages and parties.
    pageConnA = await seedChannel({ org: orgA, ownerId: users.owner, provider: 'facebook_page', name: 'Page A', externalId: '100100100' });
    pageConnB = await seedChannel({ org: orgB, ownerId: users.foreign, provider: 'facebook_page', name: 'Page B', externalId: '200200200' });

    partyA1 = randomUUID();
    partyA2 = randomUUID();
    partyB1 = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', $3), ($1, $4, 'person', 'Party A2'), ($5, $6, 'person', 'Party B1')`,
      [orgA, partyA1, CANARY_CUSTOMER_NAME, partyA2, orgB, partyB1],
    );

    // Ingest 3 attributed conversations in Org A (2 for camp_meta_1's ad, 1 unlinked Meta ad) + 1 in Org B.
    await workerRuntime.execute(
      'kernel.conversation.ingest',
      {
        connectionId: pageConnA,
        events: [
          {
            kind: 'direct',
            threadId: 'cust_a1',
            messageId: 'mid_a1_1',
            direction: 'in',
            contact: { id: 'cust_a1', name: CANARY_CUSTOMER_NAME },
            text: CANARY_MESSAGE_BODY,
            at: '2026-11-05T03:00:00.000Z',
            referralAdId: '238500000001',
          },
          // Second message on same thread with a different ad_id MUST NOT overwrite first-touch referral_ad_id.
          {
            kind: 'direct',
            threadId: 'cust_a1',
            messageId: 'mid_a1_2',
            direction: 'in',
            contact: { id: 'cust_a1', name: CANARY_CUSTOMER_NAME },
            text: 'Follow-up message',
            at: '2026-11-05T04:00:00.000Z',
            referralAdId: 'ad_should_not_overwrite',
          },
          // Thread opened without referral first, then second message backfills referral_ad_id when null.
          {
            kind: 'direct',
            threadId: 'cust_a2',
            messageId: 'mid_a2_1',
            direction: 'in',
            contact: { id: 'cust_a2' },
            text: 'First hello',
            at: '2026-11-06T03:00:00.000Z',
          },
          {
            kind: 'direct',
            threadId: 'cust_a2',
            messageId: 'mid_a2_2',
            direction: 'in',
            contact: { id: 'cust_a2' },
            text: 'Came from ad',
            at: '2026-11-06T03:05:00.000Z',
            referralAdId: '238500000001',
          },
          // Unlinked Meta ad (created directly in Meta Ads Manager, not in ad_object).
          {
            kind: 'direct',
            threadId: 'cust_a3',
            messageId: 'mid_a3_1',
            direction: 'in',
            contact: { id: 'cust_a3' },
            text: 'From external ad',
            at: '2026-11-07T03:00:00.000Z',
            referralAdId: 'meta_unlinked_99',
          },
        ],
      },
      { actor: SYSTEM, orgId: orgA },
    );

    await workerRuntime.execute(
      'kernel.conversation.ingest',
      {
        connectionId: pageConnB,
        events: [
          {
            kind: 'direct',
            threadId: 'cust_b1',
            messageId: 'mid_b1_1',
            direction: 'in',
            contact: { id: 'cust_b1' },
            text: 'Org B msg',
            at: '2026-11-05T05:00:00.000Z',
            referralAdId: CANARY_FOREIGN_AD,
          },
        ],
      },
      { actor: SYSTEM, orgId: orgB },
    );

    // Pin opened_at into the 2026-11 test window and link parties to conversations.
    await sqlAdmin(
      `UPDATE ludy_kernel.conversation SET opened_at = '2026-11-05T03:00:00Z', party_id = $2 WHERE org_id = $1 AND external_thread_id = 'cust_a1'`,
      [orgA, partyA1],
    );
    await sqlAdmin(
      `UPDATE ludy_kernel.conversation SET opened_at = '2026-11-06T03:00:00Z' WHERE org_id = $1 AND external_thread_id = 'cust_a2'`,
      [orgA],
    );
    await sqlAdmin(
      `UPDATE ludy_kernel.conversation SET opened_at = '2026-11-07T03:00:00Z', party_id = $2 WHERE org_id = $1 AND external_thread_id = 'cust_a3'`,
      [orgA, partyA2],
    );
    await sqlAdmin(
      `UPDATE ludy_kernel.conversation SET opened_at = '2026-11-05T05:00:00Z', party_id = $2 WHERE org_id = $1 AND external_thread_id = 'cust_b1'`,
      [orgB, partyB1],
    );

    // Seed won deals: 1 won deal for partyA1 (camp_meta_1) = 1500000 VND, 1 for partyA2 (unlinked ad) = 800000 VND, 1 in Org B.
    await seedWonDeal({ org: orgA, ownerId: users.owner, partyId: partyA1, title: CANARY_DEAL_TITLE, amount: '1500000.00', closedAt: '2026-11-10T05:00:00Z' });
    await seedWonDeal({ org: orgA, ownerId: users.owner, partyId: partyA2, title: 'Unlinked Deal', amount: '800000.00', closedAt: '2026-11-12T05:00:00Z' });
    await seedWonDeal({ org: orgB, ownerId: users.foreign, partyId: partyB1, title: 'Org B Deal', amount: '5000000.00', closedAt: '2026-11-10T05:00:00Z' });
  }, 60_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('preserves first-touch referral_ad_id on ingest, backfills when null, and never leaks referralAdId into kernel.mcp.conversations', async () => {
    const stored = await sqlAdmin<{ external_thread_id: string; referral_ad_id: string | null }>(
      `SELECT external_thread_id, referral_ad_id FROM ludy_kernel.conversation WHERE org_id = $1 ORDER BY external_thread_id`,
      [orgA],
    );
    expect(stored.rows).toEqual([
      { external_thread_id: 'cust_a1', referral_ad_id: '238500000001' },
      { external_thread_id: 'cust_a2', referral_ad_id: '238500000001' },
      { external_thread_id: 'cust_a3', referral_ad_id: 'meta_unlinked_99' },
    ]);

    const mcpConvs = await runtime.query<{ conversations: Array<Record<string, unknown>> }>(
      'kernel.mcp.conversations',
      { limit: 10 },
      await asGrant('owner', 'company', orgA),
    );
    expect(mcpConvs.conversations.length).toBeGreaterThan(0);
    for (const c of mcpConvs.conversations) {
      expect('referralAdId' in c).toBe(false);
    }
  });

  it('pins projection keys, decimal string costs, null-on-zero denominators, scrubbing, and zero canary/PII leakage', async () => {
    const res = await readAttribution({ from: WINDOW_FROM, to: WINDOW_TO }, 'owner', 'company', orgA);
    expect(Object.keys(res).sort()).toEqual(RESPONSE_KEYS);
    expect(res.wonAmountCurrency).toBe('VND');
    expect(res.tainted).toBe(true);
    expect(res.crmAvailable).toBe(true);
    expect(res.from).toBe(WINDOW_FROM);
    expect(res.to).toBe(WINDOW_TO);
    expect(res.truncated).toBe(false);
    expect(res.unlinkedAdsTruncated).toBe(false);

    expect(res.campaigns).toHaveLength(2);
    for (const c of res.campaigns) {
      expect(Object.keys(c).sort()).toEqual(CAMPAIGN_KEYS);
      expect(HIDDEN.test(c.adAccountName)).toBe(false);
      expect(HIDDEN.test(c.campaignName)).toBe(false);
      expect(typeof c.spend).toBe('string');
      expect(typeof c.wonAmount).toBe('string');
    }

    // Campaign 1: 500000 VND spend, 2 conversations, 1 won deal (1500000 VND) -> 250000 / conv, 500000 / won deal.
    const camp1 = res.campaigns.find((c) => c.campaignExternalId === 'camp_meta_1');
    expect(camp1).toEqual({
      adAccountId: accounts.main,
      adAccountName: 'Main Meta Account',
      launchId: launches.camp1,
      campaignExternalId: 'camp_meta_1',
      campaignName: 'Tet Promo Line2',
      currency: 'VND',
      spend: '500000',
      conversations: 2,
      wonDeals: 1,
      wonAmount: '1500000',
      costPerConversation: '250000',
      costPerWonDeal: '500000',
    });

    // Campaign 2: 12.34 USD spend, 0 conversations, 0 won deals -> null costs; fallback account number stripped.
    const camp2 = res.campaigns.find((c) => c.campaignExternalId === 'camp_meta_2');
    expect(camp2).toEqual({
      adAccountId: accounts.fallback,
      adAccountName: 'Meta ad account',
      launchId: launches.camp2,
      campaignExternalId: 'camp_meta_2',
      campaignName: 'USD Zero Conv Campaign',
      currency: 'USD',
      spend: '12.34',
      conversations: 0,
      wonDeals: 0,
      wonAmount: '0',
      costPerConversation: null,
      costPerWonDeal: null,
    });

    // Unlinked Meta ad: 1 conversation, 1 won deal (800000 VND).
    expect(res.unlinkedAds).toHaveLength(1);
    expect(Object.keys(res.unlinkedAds[0] as object).sort()).toEqual(UNLINKED_AD_KEYS);
    expect(res.unlinkedAds[0]).toEqual({
      referralAdId: 'meta_unlinked_99',
      conversations: 1,
      wonDeals: 1,
      wonAmount: '800000',
    });

    // Zero PII, canary, or foreign-org leakage anywhere in serialized output.
    const json = JSON.stringify(res);
    for (const canary of [
      CANARY_CUSTOMER_NAME,
      CANARY_MESSAGE_BODY,
      CANARY_DEAL_TITLE,
      CANARY_FOREIGN_CAMPAIGN,
      CANARY_FOREIGN_AD,
      CANARY_FALLBACK_NUM,
      CANARY_EXT_ACCT,
      partyA1,
      partyA2,
      partyB1,
    ]) {
      expect(json).not.toContain(canary);
    }
  });

  it('enforces company-grant-only MCP gates, works with AI off for human owners/admins, and isolates orgs under RLS', async () => {
    // Admin company grant succeeds.
    const adminRes = await readAttribution({ from: WINDOW_FROM, to: WINDOW_TO }, 'admin', 'company', orgA);
    expect(adminRes.campaigns).toHaveLength(2);

    // Member-bound grant is refused even for owner/admin.
    const memberGrantErr = await refusal(readAttribution({ from: WINDOW_FROM, to: WINDOW_TO }, 'owner', 'member', orgA));
    expect(memberGrantErr.status).toBe(403);

    // Non-admin company grants (member, viewer) and grants missing ludy.read are refused.
    for (const who of ['member', 'viewer'] as const) {
      const roleGrantErr = await refusal(readAttribution({ from: WINDOW_FROM, to: WINDOW_TO }, who, 'company', orgA));
      expect([401, 403], `company ${who}`).toContain(roleGrantErr.status);
    }
    const missingScopeErr = await refusal(readAttribution({ from: WINDOW_FROM, to: WINDOW_TO }, 'owner', 'company', orgA, []));
    expect(missingScopeErr.status).toBe(403);
    expect(missingScopeErr.details).toMatchObject({ rule: 'mcp_scope' });

    // Browser session is refused on ads.mcp.attribution.
    const browserMcpErr = await refusal(
      runtime.query('ads.mcp.attribution', { from: WINDOW_FROM, to: WINDOW_TO }, { actor: asUser('owner'), orgId: orgA }),
    );
    expect(browserMcpErr.status).toBe(403);

    // Human-readable report works with AI off for owner and admin, and refuses member/viewer.
    const humanRes = await runtime.query<AdsAttributionReport>(
      'ads.attribution.report',
      { from: WINDOW_FROM, to: WINDOW_TO, adAccountId: accounts.main },
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(humanRes.campaigns).toHaveLength(1);
    expect(humanRes.campaigns[0]?.campaignExternalId).toBe('camp_meta_1');
    expect(humanRes.unlinkedAds).toEqual([]);

    const memberHumanErr = await refusal(
      runtime.query('ads.attribution.report', { from: WINDOW_FROM, to: WINDOW_TO }, { actor: asUser('member'), orgId: orgA }),
    );
    expect(memberHumanErr.status).toBe(403);
    const viewerHumanErr = await refusal(
      runtime.query('ads.attribution.report', { from: WINDOW_FROM, to: WINDOW_TO }, { actor: asUser('viewer'), orgId: orgA }),
    );
    expect(viewerHumanErr.status).toBe(403);

    // When CRM is disabled (apps_off), attribution degrades cleanly with crmAvailable: false and zero won deals.
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm']::text[] WHERE org_id = $1`, [orgA]);
    try {
      const noCrmRes = await readAttribution({ from: WINDOW_FROM, to: WINDOW_TO }, 'owner', 'company', orgA);
      expect(noCrmRes.crmAvailable).toBe(false);
      const camp1NoCrm = noCrmRes.campaigns.find((c) => c.campaignExternalId === 'camp_meta_1');
      expect(camp1NoCrm?.conversations).toBe(2);
      expect(camp1NoCrm?.wonDeals).toBe(0);
      expect(camp1NoCrm?.wonAmount).toBe('0');
      expect(camp1NoCrm?.costPerWonDeal).toBeNull();
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1`, [orgA]);
    }

    // Org B cannot see Org A and Org A cannot filter by Org B's adAccountId.
    const crossAccountErr = await refusal(readAttribution({ from: WINDOW_FROM, to: WINDOW_TO, adAccountId: accounts.orgB }, 'owner', 'company', orgA));
    expect(crossAccountErr.status).toBe(404);

    const orgBRes = await readAttribution({ from: WINDOW_FROM, to: WINDOW_TO }, 'foreign', 'company', orgB);
    expect(orgBRes.wonAmountCurrency).toBe('VND');
    expect(orgBRes.campaigns).toHaveLength(1);
    expect(orgBRes.campaigns[0]?.campaignExternalId).toBe('camp_org_b');
    expect(orgBRes.campaigns[0]?.conversations).toBe(1);
    expect(orgBRes.campaigns[0]?.wonDeals).toBe(1);
    expect(orgBRes.campaigns[0]?.costPerWonDeal).toBe('999000');

    // Non-VND base_currency org reports wonAmountCurrency matching tenant.base_currency (#14331).
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET base_currency = 'USD' WHERE org_id = $1`, [orgB]);
    try {
      const usdOrgRes = await readAttribution({ from: WINDOW_FROM, to: WINDOW_TO }, 'foreign', 'company', orgB);
      expect(usdOrgRes.wonAmountCurrency).toBe('USD');
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.tenant SET base_currency = 'VND' WHERE org_id = $1`, [orgB]);
    }

    // Date range bounds and limit truncation.
    const rangeErr = await refusal(readAttribution({ from: '2026-01-01', to: '2026-12-01' }, 'owner', 'company', orgA));
    expect(rangeErr.status).toBe(422);

    const limited = await readAttribution({ from: WINDOW_FROM, to: WINDOW_TO, limit: 1 }, 'owner', 'company', orgA);
    expect(limited.campaigns).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });
});
