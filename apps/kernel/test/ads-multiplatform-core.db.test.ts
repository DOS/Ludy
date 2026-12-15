// SPDX-License-Identifier: AGPL-3.0-only
// Multi-platform Ads write core and SQL guard coverage (issue #8081 Step 0b):
//   1. Forward SQL guards (`token_hold_row`, `token_reconnected`, `write_orphans`, `credential_get`,
//      `channel_connector_gone`, `wind_down_requeue`, `token_pause_shared`) protect `googlewrite_ads`,
//      `tiktokwrite_ads`, and `xwrite_ads` identically to `metawrite_ads` and `sandboxwrite_ads`, while
//      keeping `google_ads` read-only unheld even with `ads_management` scope.
//   2. Per-provider `sharedApp` in `ads.write.disable` closes only providers whose OAuth app is shared,
//      so Meta sharing its read/write app never disconnects clean `google_ads`, `tiktok_ads`, or `x_ads` connections.
//   3. `ads.launch.begin` / `runAdsLaunch` allow non-Meta write providers (`googlewrite_ads`, `tiktokwrite_ads`,
//      `xwrite_ads`) to launch with an explicit `linkUrl` and no `facebook_page`, fail closed with
//      `link_url_required` when `linkUrl` is missing, and still refuse `metawrite_ads` without a Facebook Page.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdCreateAdSet, AdCreateCreative, LaunchWriter } from '@ludy/ad-platform';
import type { CampaignDraftRequest, CampaignDraftResult } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsCampaignDraftSource, AdsCampaignDraftView, AdsCampaignPlanDraft } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { addDays, adsCommands, adsQueries, completePlan, planHash, todayIn, type McpAdsDraft } from '@ludy/mod-ads';
import { runAdsLaunch } from '../src/ads-launch.ts';
import { runAdsCampaignDraft } from '../src/ads-worker.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'ads-multiplatform-test' };
const ZONE = 'Asia/Ho_Chi_Minh';
const NEW_WRITE_PROVIDERS = ['googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads'] as const;

suite('multi-platform ads write core & SQL guards (#8081 Step 0b)', () => {
  const dbName = `ludy_test_ads_mp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let app: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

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

  async function makeOrg() {
    const owner = await upsertIdentity(appDb, { issuer: 'mp-test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@mp.test`, name: null });
    const adm = await upsertIdentity(appDb, { issuer: 'mp-test', subject: randomUUID(), email: `admin-${randomUUID().slice(0, 8)}@mp.test`, name: null });
    const { orgId } = await createOrg(app, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await rows(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgId, adm]);
    await rows(`INSERT INTO ludy_ads.ad_org_setting (org_id) VALUES ($1) ON CONFLICT DO NOTHING`, [orgId]);
    return { orgId, owner, admin: adm };
  }

  async function seedConnection(
    orgId: string,
    connectedBy: string,
    provider: string,
    externalAccountId: string,
    opts: { status?: 'active' | 'expired' | 'revoked'; scopes?: string[]; secret?: string } = {},
  ) {
    const id = randomUUID();
    const status = opts.status ?? 'active';
    const scopes = opts.scopes ?? [];
    const sealed = vault.seal(opts.secret ?? JSON.stringify({ accessToken: `tok-${id}` }), { orgId, provider, externalAccountId });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, scopes, connected_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [orgId, id, provider, externalAccountId, `${provider} ${externalAccountId}`, status, scopes, connectedBy],
      );
      if (status !== 'revoked') {
        await c.query(
          `INSERT INTO ludy_kernel.credential (org_id, connection_id, key_id, envelope) VALUES ($1, $2, $3, $4)`,
          [orgId, id, sealed.keyId, sealed.envelope],
        );
      }
    });
    return { id, sealed };
  }

  async function seedAdAccount(
    orgId: string,
    owner: string,
    readProvider: string,
    externalAccountId: string,
    opts: { writeConnectionId?: string | null; writeEnabled?: boolean; scopes?: string[] } = {},
  ) {
    const readConn = await seedConnection(orgId, owner, readProvider, externalAccountId, { scopes: opts.scopes ?? ['ads_read'] });
    const adAccountId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER write_connection_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone, write_connection_id, write_enabled)
           VALUES ($1, $2, $3, $4, $5, $6, '2025-10-01', 'VND', $7, $8, $9)`,
          [orgId, adAccountId, readConn.id, readProvider, externalAccountId, `${readProvider} ${externalAccountId}`, ZONE, opts.writeConnectionId ?? null, opts.writeEnabled ?? false],
        );
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const accountRows = await rows<{ legal_entity_id: string }>(
      `SELECT legal_entity_id FROM ludy_ads.ad_account WHERE org_id = $1 AND id = $2`,
      [orgId, adAccountId],
    );
    const legalEntityId = accountRows[0]?.legal_entity_id;
    if (!legalEntityId) throw new Error('expected seeded ad_account legal_entity_id');
    return { adAccountId, readConnectionId: readConn.id, legalEntityId };
  }

  async function setOrgSwitch(orgId: string, writeEnabled: boolean) {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
        await c.query('UPDATE ludy_ads.ad_org_setting SET write_enabled = $2, launches_blocked = false WHERE org_id = $1', [orgId, writeEnabled]);
        await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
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
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 6 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands, ...adsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries] };
    app = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('protects googlewrite_ads, tiktokwrite_ads, and xwrite_ads across token_hold_row, token_reconnected, write_orphans, credential_get, and channel_connector_gone while keeping google_ads read-only unheld', async () => {
    const org = await makeOrg();

    // 1. Closing any of the three new write providers holds a sealed write revoke obligation;
    //    reconnecting the same provider and external account by the same owner cancels it.
    for (const provider of NEW_WRITE_PROVIDERS) {
      const ext = `acc_${provider}_1`;
      const conn = await seedConnection(org.orgId, org.owner, provider, ext);
      await rows(`UPDATE ludy_kernel.channel_connection SET status = 'revoked', status_reason = 'disconnected' WHERE org_id = $1 AND id = $2`, [org.orgId, conn.id]);
      await rows(`DELETE FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2`, [org.orgId, conn.id]);

      const held = await rows<{ kind: string; state: string; provider: string; seals: string }>(
        `SELECT r.kind, r.state, r.provider, (SELECT count(*)::text FROM ludy_ads.ad_token_seal s WHERE s.org_id = r.org_id AND s.revoke_id = r.id) AS seals
         FROM ludy_ads.ad_token_revoke r WHERE r.org_id = $1 AND r.connection_id = $2`,
        [org.orgId, conn.id],
      );
      expect(held, provider).toEqual([{ kind: 'write', state: 'pending', provider, seals: '1' }]);

      // Reconnect by the same owner cancels the pending revoke and deletes the sealed copy.
      await seedConnection(org.orgId, org.owner, provider, ext);
      const afterReconnect = await rows<{ state: string; how_done: string | null; seals: string }>(
        `SELECT r.state, r.how_done, (SELECT count(*)::text FROM ludy_ads.ad_token_seal s WHERE s.org_id = r.org_id AND s.revoke_id = r.id) AS seals
         FROM ludy_ads.ad_token_revoke r WHERE r.org_id = $1 AND r.connection_id = $2`,
        [org.orgId, conn.id],
      );
      expect(afterReconnect, provider).toEqual([{ state: 'done', how_done: 'reconnected', seals: '0' }]);
    }

    // 2. Read-only google_ads (even with ads_management scope), tiktok_ads, and x_ads stay unheld.
    for (const readProvider of ['google_ads', 'tiktok_ads', 'x_ads'] as const) {
      const conn = await seedConnection(org.orgId, org.owner, readProvider, `read_${readProvider}`, { scopes: ['ads_management'] });
      await rows(`UPDATE ludy_kernel.channel_connection SET status = 'revoked', status_reason = 'disconnected' WHERE org_id = $1 AND id = $2`, [org.orgId, conn.id]);
      await rows(`DELETE FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2`, [org.orgId, conn.id]);
      const held = await rows(`SELECT id FROM ludy_ads.ad_token_revoke WHERE org_id = $1 AND connection_id = $2`, [org.orgId, conn.id]);
      expect(held, readProvider).toEqual([]);
    }

    // 3. Owner-only enforcement: admin-owned write connections are rejected by credential_get,
    //    flagged by channel_connector_gone (both active and expired), and returned by write_orphans,
    //    while admin-owned read connections stay usable.
    const adminReadConn = await seedConnection(org.orgId, org.admin, 'google_ads', 'read_by_admin', { scopes: ['ads_read'] });
    await expect(worker.query('kernel.channel.credential', { connectionId: adminReadConn.id }, { actor: SYSTEM, orgId: org.orgId })).resolves.toMatchObject({ provider: 'google_ads' });

    const adminWriteActiveIds: string[] = [];
    const adminWriteExpiredIds: string[] = [];
    const ownerWriteActiveIds: string[] = [];
    for (const provider of NEW_WRITE_PROVIDERS) {
      const aActive = await seedConnection(org.orgId, org.admin, provider, `adm_act_${provider}`);
      const aExpired = await seedConnection(org.orgId, org.admin, provider, `adm_exp_${provider}`, { status: 'expired' });
      const oActive = await seedConnection(org.orgId, org.owner, provider, `own_act_${provider}`);
      adminWriteActiveIds.push(aActive.id);
      adminWriteExpiredIds.push(aExpired.id);
      ownerWriteActiveIds.push(oActive.id);

      await expect(worker.query('kernel.channel.credential', { connectionId: aActive.id }, { actor: SYSTEM, orgId: org.orgId }), provider).rejects.toMatchObject({ code: 'CHANNEL_OWNER_LEFT' });
      await expect(worker.query('kernel.channel.credential', { connectionId: oActive.id }, { actor: SYSTEM, orgId: org.orgId }), provider).resolves.toMatchObject({ provider });
    }

    const orphans = (await sql<{ org_id: string; connection_id: string }>`SELECT org_id, connection_id FROM ludy_ads.write_orphans(NULL, NULL, 500)`.execute(workerDb)).rows
      .filter((r) => r.org_id === org.orgId)
      .map((r) => r.connection_id);
    for (const id of [...adminWriteActiveIds, ...adminWriteExpiredIds]) {
      expect(orphans, `orphan ${id}`).toContain(id);
    }
    for (const id of [...ownerWriteActiveIds, adminReadConn.id]) {
      expect(orphans, `not orphan ${id}`).not.toContain(id);
    }

    await workerDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_system_context(${org.orgId}::uuid)`.execute(trx);
      for (const id of [...adminWriteActiveIds, ...adminWriteExpiredIds]) {
        const gone = (await sql<{ gone: boolean }>`SELECT ludy_kernel.channel_connector_gone(${id}::uuid) AS gone`.execute(trx)).rows[0]?.gone;
        expect(gone, `gone ${id}`).toBe(true);
      }
      for (const id of [...ownerWriteActiveIds, adminReadConn.id]) {
        const gone = (await sql<{ gone: boolean }>`SELECT ludy_kernel.channel_connector_gone(${id}::uuid) AS gone`.execute(trx)).rows[0]?.gone;
        expect(gone, `not gone ${id}`).toBe(false);
      }
    });
  });

  it('closes only providers with sharedApp true on ads.write.disable, keeping non-Meta read connections active when only Meta shares its app', async () => {
    const org = await makeOrg();
    await setOrgSwitch(org.orgId, true);

    const metaRead = await seedAdAccount(org.orgId, org.owner, 'meta_ads', 'act_mp_meta_1');
    const googleRead = await seedAdAccount(org.orgId, org.owner, 'google_ads', 'act_mp_google_1');
    const tiktokRead = await seedAdAccount(org.orgId, org.owner, 'tiktok_ads', 'act_mp_tiktok_1');
    const xRead = await seedAdAccount(org.orgId, org.owner, 'x_ads', 'act_mp_x_1');

    const statusOf = async (id: string) =>
      (await rows<{ status: string }>(`SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [org.orgId, id]))[0]?.status;

    // Meta shared app (boolean true or per-provider map) closes ONLY meta_ads, leaving google_ads, tiktok_ads, and x_ads active.
    const metaOnly = await app.execute<{ readConnectionsClosed: number }>('ads.write.disable', { sharedApp: { metawrite_ads: true } }, { actor: asUser(org.owner), orgId: org.orgId });
    expect(metaOnly.readConnectionsClosed).toBe(1);
    expect(await statusOf(metaRead.readConnectionId)).toBe('revoked');
    expect(await statusOf(googleRead.readConnectionId)).toBe('active');
    expect(await statusOf(tiktokRead.readConnectionId)).toBe('active');
    expect(await statusOf(xRead.readConnectionId)).toBe('active');

    // Legacy boolean true also applies to Meta only (never disconnects Google, TikTok, or X).
    await setOrgSwitch(org.orgId, true);
    const metaRead2 = await seedAdAccount(org.orgId, org.owner, 'meta_ads', 'act_mp_meta_2');
    const legacyTrue = await app.execute<{ readConnectionsClosed: number }>('ads.write.disable', { sharedApp: true }, { actor: asUser(org.owner), orgId: org.orgId });
    expect(legacyTrue.readConnectionsClosed).toBe(1);
    expect(await statusOf(metaRead2.readConnectionId)).toBe('revoked');
    expect(await statusOf(googleRead.readConnectionId)).toBe('active');
    expect(await statusOf(tiktokRead.readConnectionId)).toBe('active');
    expect(await statusOf(xRead.readConnectionId)).toBe('active');

    // Per-provider map with only googlewrite_ads: true closes ONLY google_ads, leaving meta_ads, tiktok_ads, and x_ads active.
    await setOrgSwitch(org.orgId, true);
    const metaRead3 = await seedAdAccount(org.orgId, org.owner, 'meta_ads', 'act_mp_meta_3');
    const googleOnly = await app.execute<{ readConnectionsClosed: number }>(
      'ads.write.disable',
      { sharedApp: { metawrite_ads: false, googlewrite_ads: true } },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(googleOnly.readConnectionsClosed).toBe(1);
    expect(await statusOf(googleRead.readConnectionId)).toBe('revoked');
    expect(await statusOf(metaRead3.readConnectionId)).toBe('active');
    expect(await statusOf(tiktokRead.readConnectionId)).toBe('active');
    expect(await statusOf(xRead.readConnectionId)).toBe('active');
  });

  it('allows non-Meta write providers to launch with explicit linkUrl and no facebook_page, fails closed without linkUrl, and still requires facebook_page for metawrite_ads', async () => {
    const org = await makeOrg();
    await setOrgSwitch(org.orgId, true);
    await rows(
      `INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by)
       VALUES ($1, $2, 'org', 'daily', '5000000', 'VND', $4), ($1, $3, 'org', 'monthly', '100000000', 'VND', $4)`,
      [org.orgId, randomUUID(), randomUUID(), org.owner],
    );

    const startOn = todayIn(ZONE, new Date());
    const endOn = addDays(startOn, 3);

    async function seedQueuedLaunch(
      readProvider: string,
      writeProvider: string,
      externalAccountId: string,
      linkUrl: string | null,
      objective: 'traffic' | 'messenger' = 'traffic',
    ) {
      const writeConn = await seedConnection(org.orgId, org.owner, writeProvider, externalAccountId);
      const account = await seedAdAccount(org.orgId, org.owner, readProvider, externalAccountId, { writeConnectionId: writeConn.id, writeEnabled: true });
      const draftId = randomUUID();
      const launchId = randomUUID();
      const proposalId = randomUUID();
      const targeting = { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all' as const, interests: [] as string[] };
      const variants = [{ headline: 'Summer Sale', primaryText: 'Shop our collection today.', callToAction: 'learn_more' as const }];
      const plan = completePlan({
        name: `Campaign ${writeProvider}`,
        objective,
        dailyBudget: '100000',
        startOn,
        endOn,
        targeting,
        linkUrl,
        pageConnectionId: null,
        sourcePostId: null,
        mediaFileId: null,
        variants,
      });
      expect(plan).not.toBeNull();
      const hash = planHash(plan as NonNullable<typeof plan>, account.adAccountId, 'VND');

      await admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
          await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
          await c.query(
            `INSERT INTO ludy_ads.ad_campaign_draft
              (org_id, id, ad_account_id, legal_entity_id, name, objective, status, revision, daily_budget, start_on, end_on, targeting, link_url, page_connection_id, variants, max_spend, proposal_id, approved_at, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'approved', 1, 100000, $7, $8, $9::jsonb, $10, NULL, $11::jsonb, 400000, $12, now(), $13)`,
            [org.orgId, draftId, account.adAccountId, account.legalEntityId, `Campaign ${writeProvider}`, objective, startOn, endOn, JSON.stringify(targeting), linkUrl, JSON.stringify(variants), proposalId, org.owner],
          );
          await c.query(
            `INSERT INTO ludy_ads.ad_launch
              (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, attempt, currency, daily_budget, start_on, end_on, amount, commit_until, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', 1, 'VND', 100000, $8, $9, 400000, $9, $10)`,
            [org.orgId, launchId, account.adAccountId, account.legalEntityId, draftId, proposalId, hash, startOn, endOn, org.owner],
          );
          await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
          await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
      return { launchId, accountId: account.adAccountId };
    }

    const receivedAdSets: AdCreateAdSet[] = [];
    const receivedCreatives: AdCreateCreative[] = [];
    const makeWriter = (): LaunchWriter =>
      Object.freeze({
        capabilities: { objectives: ['traffic', 'messenger'] as const, currencies: null, media: false },
        verify: async () => ({ canRunAds: true, scopes: [] }),
        resolveTargeting: async () => ({ regions: [], interests: [], unknown: [] }),
        createCampaign: async () => ({ id: 'cmp_1' }),
        createAdSet: async (_secret, _account, input) => {
          receivedAdSets.push(input);
          return { id: 'adset_1' };
        },
        createCreative: async (_secret, _account, input) => {
          receivedCreatives.push(input);
          return { id: 'cr_1' };
        },
        createAd: async () => ({ id: 'ad_1' }),
        findByTag: async () => [],
      });

    // 1. googlewrite_ads launches end-to-end with explicit linkUrl and NO facebook_page connection.
    const googleOk = await seedQueuedLaunch('google_ads', 'googlewrite_ads', '123-456-7890', 'https://example.com/offer');
    const googleResult = await runAdsLaunch(
      { runtime: worker, broker: vault, writers: { googlewrite_ads: makeWriter() } },
      { orgId: org.orgId, launchId: googleOk.launchId },
    );
    expect(googleResult).toEqual({ steps: 4, ended: 'paused' });
    expect(receivedAdSets).toHaveLength(1);
    expect(receivedAdSets[0]?.pageId).toBe('');
    expect(receivedCreatives).toHaveLength(1);
    expect(receivedCreatives[0]).toMatchObject({ pageId: '', linkUrl: 'https://example.com/offer' });

    // 2. Non-Meta launch with missing linkUrl fails closed with link_url_required and releases commitment.
    const googleNoLink = await seedQueuedLaunch('google_ads', 'googlewrite_ads', '123-456-7891', null, 'messenger');
    const noLinkResult = await runAdsLaunch(
      { runtime: worker, broker: vault, writers: { googlewrite_ads: makeWriter() } },
      { orgId: org.orgId, launchId: googleNoLink.launchId },
    );
    expect(noLinkResult).toEqual({ steps: 0, ended: 'link_url_required' });
    const [noLinkRow] = await rows<{ state: string; stop_reason: string | null; commit_until: string | null }>(
      `SELECT state, stop_reason, commit_until::text FROM ludy_ads.ad_launch WHERE org_id = $1 AND id = $2`,
      [org.orgId, googleNoLink.launchId],
    );
    expect(noLinkRow).toEqual({ state: 'failed', stop_reason: 'link_url_required', commit_until: null });

    // 3. Meta launch without facebook_page still fails with page_required.
    const metaNoPage = await seedQueuedLaunch('meta_ads', 'metawrite_ads', 'act_meta_nopage', 'https://example.com/meta');
    const metaResult = await runAdsLaunch(
      { runtime: worker, broker: vault, writers: { metawrite_ads: makeWriter() } },
      { orgId: org.orgId, launchId: metaNoPage.launchId },
    );
    expect(metaResult).toEqual({ steps: 0, ended: 'page_required' });
    const [metaRow] = await rows<{ state: string; stop_reason: string | null; commit_until: string | null }>(
      `SELECT state, stop_reason, commit_until::text FROM ludy_ads.ad_launch WHERE org_id = $1 AND id = $2`,
      [org.orgId, metaNoPage.launchId],
    );
    expect(metaRow).toEqual({ state: 'failed', stop_reason: 'page_required', commit_until: null });
  });

  it('requeues started non-Meta launches via wind_down_requeue when their <x>write_ads twin is revoked without write_connection_id', async () => {
    const org = await makeOrg();
    const ext = '123-456-9999';
    const account = await seedAdAccount(org.orgId, org.owner, 'google_ads', ext, { writeConnectionId: null, writeEnabled: true });
    await seedConnection(org.orgId, org.owner, 'googlewrite_ads', ext, { status: 'revoked' });

    const startOn = todayIn(ZONE, new Date());
    const endOn = addDays(startOn, 3);
    const draftId = randomUUID();
    const launchId = randomUUID();
    const proposalId = randomUUID();
    const targeting = { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all' as const, interests: [] as string[] };
    const variants = [{ headline: 'Wind Down Test', primaryText: 'Shop now.', callToAction: 'learn_more' as const }];
    const plan = completePlan({
      name: 'Google Wind Down',
      objective: 'traffic',
      dailyBudget: '100000',
      startOn,
      endOn,
      targeting,
      linkUrl: 'https://example.com/wind-down',
      pageConnectionId: null,
      sourcePostId: null,
      mediaFileId: null,
      variants,
    });
    expect(plan).not.toBeNull();
    const hash = planHash(plan as NonNullable<typeof plan>, account.adAccountId, 'VND');

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
        await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_campaign_draft
            (org_id, id, ad_account_id, legal_entity_id, name, objective, status, revision, daily_budget, start_on, end_on, targeting, link_url, page_connection_id, variants, max_spend, proposal_id, approved_at, created_by)
           VALUES ($1, $2, $3, $4, 'Google Wind Down', 'traffic', 'approved', 1, 100000, $5, $6, $7::jsonb, 'https://example.com/wind-down', NULL, $8::jsonb, 400000, $9, now(), $10)`,
          [org.orgId, draftId, account.adAccountId, account.legalEntityId, startOn, endOn, JSON.stringify(targeting), JSON.stringify(variants), proposalId, org.owner],
        );
        await c.query(
          `INSERT INTO ludy_ads.ad_launch
            (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, attempt, currency, daily_budget, start_on, end_on, amount, commit_until, created_by, started_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'launching', 1, 'VND', 100000, $8, $9, 400000, $9, $10, now() - interval '5 minutes', now() - interval '5 minutes')`,
          [org.orgId, launchId, account.adAccountId, account.legalEntityId, draftId, proposalId, hash, startOn, endOn, org.owner],
        );
        await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const requeued = (await sql<{ n: number }>`SELECT ludy_ads.wind_down_requeue(100) AS n`.execute(workerDb)).rows[0]?.n ?? 0;
    expect(requeued).toBeGreaterThanOrEqual(1);
    const events = await rows<{ type: string; launch_id: string }>(
      `SELECT type, payload->>'launchId' AS launch_id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'ads.pause.queued'`,
      [org.orgId],
    );
    expect(events).toContainEqual({ type: 'ads.pause.queued', launch_id: launchId });
  });

  it('blocks revoke via token_pause_shared and ads.pause.pending when another org or sibling account has an un-wound-down non-Meta launch with a revoked <x>write_ads twin', async () => {
    const sharedHash = 'c'.repeat(64);
    const orgA = await makeOrg();
    const orgB = await makeOrg();
    const startOn = todayIn(ZONE, new Date());
    const endOn = addDays(startOn, 3);

    async function seedRevokedWriteWithHash(orgId: string, owner: string, ext: string) {
      const writeConn = await seedConnection(orgId, owner, 'googlewrite_ads', ext);
      const account = await seedAdAccount(orgId, owner, 'google_ads', ext, { writeConnectionId: writeConn.id, writeEnabled: true });
      await admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER write_connection_guard');
          await c.query(`UPDATE ludy_ads.ad_account SET write_granted_by_hash = $3 WHERE org_id = $1 AND id = $2`, [orgId, account.adAccountId, sharedHash]);
          await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
      await rows(`UPDATE ludy_kernel.channel_connection SET status = 'revoked', status_reason = 'disconnected' WHERE org_id = $1 AND id = $2`, [orgId, writeConn.id]);
      await rows(`DELETE FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2`, [orgId, writeConn.id]);
      // Clear write_connection_id so matching must go through the `<x>_ads` -> `<x>write_ads` twin branch.
      await admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER write_connection_guard');
          await c.query(`UPDATE ludy_ads.ad_account SET write_connection_id = NULL, write_granted_by_hash = NULL WHERE org_id = $1 AND id = $2`, [orgId, account.adAccountId]);
          await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
      const revokes = await rows<{ id: string }>(`SELECT id FROM ludy_ads.ad_token_revoke WHERE org_id = $1 AND connection_id = $2`, [orgId, writeConn.id]);
      const revokeId = revokes[0]?.id;
      if (!revokeId) throw new Error('expected pending ad_token_revoke');
      return { account, revokeId };
    }

    async function seedStartedLaunch(orgId: string, owner: string, account: { adAccountId: string; legalEntityId: string }, name: string) {
      const draftId = randomUUID();
      const launchId = randomUUID();
      const proposalId = randomUUID();
      const targeting = { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all' as const, interests: [] as string[] };
      const variants = [{ headline: name, primaryText: 'Shop now.', callToAction: 'learn_more' as const }];
      const plan = completePlan({
        name,
        objective: 'traffic',
        dailyBudget: '100000',
        startOn,
        endOn,
        targeting,
        linkUrl: 'https://example.com/shared-pause',
        pageConnectionId: null,
        sourcePostId: null,
        mediaFileId: null,
        variants,
      });
      expect(plan).not.toBeNull();
      const hash = planHash(plan as NonNullable<typeof plan>, account.adAccountId, 'VND');
      await admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
          await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
          await c.query(
            `INSERT INTO ludy_ads.ad_campaign_draft
              (org_id, id, ad_account_id, legal_entity_id, name, objective, status, revision, daily_budget, start_on, end_on, targeting, link_url, page_connection_id, variants, max_spend, proposal_id, approved_at, created_by)
             VALUES ($1, $2, $3, $4, $5, 'traffic', 'approved', 1, 100000, $6, $7, $8::jsonb, 'https://example.com/shared-pause', NULL, $9::jsonb, 400000, $10, now(), $11)`,
            [orgId, draftId, account.adAccountId, account.legalEntityId, name, startOn, endOn, JSON.stringify(targeting), JSON.stringify(variants), proposalId, owner],
          );
          await c.query(
            `INSERT INTO ludy_ads.ad_launch
              (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, attempt, currency, daily_budget, start_on, end_on, amount, commit_until, created_by, started_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'launching', 1, 'VND', 100000, $8, $9, 400000, $9, $10, now())`,
            [orgId, launchId, account.adAccountId, account.legalEntityId, draftId, proposalId, hash, startOn, endOn, owner],
          );
          await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
          await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
      return launchId;
    }

    const revA = await seedRevokedWriteWithHash(orgA.orgId, orgA.owner, '111-222-3331');
    const revB = await seedRevokedWriteWithHash(orgB.orgId, orgB.owner, '111-222-3332');
    const launchB = await seedStartedLaunch(orgB.orgId, orgB.owner, revB.account, 'Google Cross-Org Pause');

    // Cross-org: token_pause_shared and ads.pause.pending both report blocked via orgB's googlewrite_ads twin.
    const crossOrgBlocked = await workerDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_system_context(${orgA.orgId}::uuid)`.execute(trx);
      return (await sql<{ blocked: boolean }>`SELECT ludy_ads.token_pause_shared(${orgA.orgId}::uuid, ${revA.revokeId}::uuid) AS blocked`.execute(trx)).rows[0]?.blocked;
    });
    expect(crossOrgBlocked).toBe(true);
    const pendingCrossOrg = await worker.query<{ launches: string[]; blocked: boolean }>('ads.pause.pending', { revokeId: revA.revokeId }, { actor: SYSTEM, orgId: orgA.orgId });
    expect(pendingCrossOrg).toMatchObject({ launches: [], blocked: true });

    // Once orgB's launch is wound down, cross-org is unblocked; adding a same-org sibling google_ads account with a started launch blocks via ads.pause.pending.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
        await c.query(`UPDATE ludy_ads.ad_launch SET state = 'stopped', finished_at = now(), wound_down_at = now() WHERE org_id = $1 AND id = $2`, [orgB.orgId, launchB]);
        await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const revA2 = await seedRevokedWriteWithHash(orgA.orgId, orgA.owner, '111-222-3333');
    await seedStartedLaunch(orgA.orgId, orgA.owner, revA2.account, 'Google Same-Org Sibling Pause');
    const pendingSameOrg = await worker.query<{ launches: string[]; blocked: boolean }>('ads.pause.pending', { revokeId: revA.revokeId }, { actor: SYSTEM, orgId: orgA.orgId });
    expect(pendingSameOrg).toMatchObject({ launches: [], blocked: true });
  });

  it('validates, saves, R3-approves Google/TikTok/X drafts with no Facebook Page, preserves Meta Page guard, exposes platform issues in MCP, and wires provider to Uy', async () => {
    const org = await makeOrg();
    await setOrgSwitch(org.orgId, true);
    await rows(
      `INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by)
       VALUES ($1, $2, 'org', 'daily', '5000000', 'VND', $4), ($1, $3, 'org', 'monthly', '100000000', 'VND', $4)`,
      [org.orgId, randomUUID(), randomUUID(), org.owner],
    );

    const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
    const startOn = addDays(todayIn(ZONE, new Date()), 1);
    const endOn = addDays(startOn, 3);
    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, 'cli-mp-w6d', 'MP Test MCP', 'mcp.example.com', $4, 'oa-mp-w6d', clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [org.orgId, grantId, org.owner, ['ludy.read']],
    );
    const mcpActor = {
      type: 'user' as const,
      userId: org.owner,
      aal: 'aal1' as const,
      mcp: { grantId, clientId: 'cli-mp-w6d', clientName: 'MP Test MCP', scopes: ['ludy.read'], kind: 'company' as const },
    };

    const gAcc = await seedAdAccount(org.orgId, org.owner, 'google_ads', '444-555-6601', { writeEnabled: true });
    const tAcc = await seedAdAccount(org.orgId, org.owner, 'tiktok_ads', '7123456789001', { writeEnabled: true });
    const xAcc = await seedAdAccount(org.orgId, org.owner, 'x_ads', '18ce54w6d01', { writeEnabled: true });
    const mAcc = await seedAdAccount(org.orgId, org.owner, 'meta_ads', 'act_meta_w6d_1', { writeEnabled: true });

    const saveDraft = (adAccountId: string, plan: AdsCampaignPlanDraft) =>
      app.execute<AdsCampaignDraftView>('ads.campaign.draft_save', { adAccountId, plan }, { actor: asUser(org.owner), orgId: org.orgId });

    const validNonMetaPlan = (name: string, extra: Partial<AdsCampaignPlanDraft> = {}): AdsCampaignPlanDraft => ({
      name,
      objective: 'traffic',
      dailyBudget: '100000',
      startOn,
      endOn,
      targeting: { locations: [{ country: 'VN' }], ageMin: 18, ageMax: 35, gender: 'all', interests: [] },
      linkUrl: 'https://shop.example.com/landing',
      pageConnectionId: null,
      sourcePostId: null,
      mediaFileId: null,
      variants: [{ headline: 'Summer Offer', primaryText: 'Shop fresh coffee today.', callToAction: 'learn_more' }],
      ...extra,
    });

    // 1. Google, TikTok, and X drafts with NO pageConnectionId validate with zero error issues and complete full R3 human spend approval (AI off path).
    const approvalCases: Array<[string, string, Partial<AdsCampaignPlanDraft>]> = [
      ['Google', gAcc.adAccountId, { variants: [{ headline: 'Coffee', primaryText: 'Order online today.', callToAction: 'no_button' }] }],
      ['TikTok', tAcc.adAccountId, { variants: [{ headline: 'Coffee', primaryText: 'Order online today.', callToAction: 'shop_now' }] }],
      ['X', xAcc.adAccountId, { objective: 'engagement', variants: [{ headline: 'Coffee', primaryText: 'Order online today.', callToAction: 'no_button' }] }],
    ];
    for (const [label, acc, overrides] of approvalCases) {
      const saved = await saveDraft(acc, validNonMetaPlan(`${label} W6d`, overrides));
      expect(saved.issues.filter((i) => i.severity === 'error'), label).toEqual([]);
      const prop = await app.execute<{ proposalId: string }>(
        'kernel.proposal.request',
        { command: 'ads.campaign.launch', input: { draftId: saved.id } },
        { actor: asMfa(org.owner), orgId: org.orgId },
      );
      await app.execute('kernel.proposal.approve', { id: prop.proposalId, revision: 1 }, { actor: asMfa(org.admin), orgId: org.orgId });
      const [approvedView] = await rows<{ status: string }>(
        `SELECT status FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND id = $2`,
        [org.orgId, saved.id],
      );
      expect(approvedView?.status, label).toBe('approved');
    }

    // 2. Meta draft without Facebook Page still reports missing pageConnectionId and refuses prepare_launch.
    const metaNoPage = await saveDraft(mAcc.adAccountId, validNonMetaPlan('Meta Without Page'));
    expect(metaNoPage.issues.map((i) => `${i.code}:${i.field ?? ''}`)).toContain('missing_field:pageConnectionId');
    await expect(
      app.execute('kernel.proposal.request', { command: 'ads.campaign.launch', input: { draftId: metaNoPage.id } }, { actor: asMfa(org.owner), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'ADS_DRAFT_INVALID' });

    // 3. Invalid platform drafts surface exact platform validation issues on both view and MCP drafts list, and block submission.
    const tiktokTooLong = await saveDraft(
      tAcc.adAccountId,
      validNonMetaPlan('TikTok Long Text', {
        variants: [{ headline: 'Short', primaryText: 'X'.repeat(101), callToAction: 'learn_more' }],
      }),
    );
    expect(tiktokTooLong.issues.map((i) => i.code)).toContain('primary_text_too_long');

    const xBadAge = await saveDraft(
      xAcc.adAccountId,
      validNonMetaPlan('X Bad Age', {
        targeting: { locations: [{ country: 'VN' }], ageMin: 26, ageMax: 34, gender: 'all', interests: [] },
      }),
    );
    expect(xBadAge.issues.map((i) => i.code)).toContain('age_bucket_unsupported');

    const mcp = await app.query<{ drafts: McpAdsDraft[] }>('ads.mcp.drafts', { status: 'draft' }, { actor: mcpActor, orgId: org.orgId });
    expect(mcp.drafts.find((d) => d.id === tiktokTooLong.id)?.issues.map((i) => i.code)).toContain('primary_text_too_long');
    expect(mcp.drafts.find((d) => d.id === xBadAge.id)?.issues.map((i) => i.code)).toContain('age_bucket_unsupported');
    expect(mcp.drafts.find((d) => d.id === metaNoPage.id)?.issues.map((i) => i.code)).toContain('missing_field');

    // 4. AI coworker (Uy) request validates supported objective and forwards account provider into worker drafting.
    await expect(
      app.execute('ads.campaign.draft_request', { adAccountId: gAcc.adAccountId, objective: 'messenger', brief: 'Promote website' }, { actor: asUser(org.owner), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'ADS_OBJECTIVE_UNSUPPORTED' });

    const asked = await app.execute<{ id: string }>(
      'ads.campaign.draft_request',
      { adAccountId: xAcc.adAccountId, objective: 'engagement', brief: 'Promote X post at https://shop.example.com/offer' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const source = await worker.query<AdsCampaignDraftSource | null>('ads.campaign.draft_source', { requestId: asked.id }, { actor: SYSTEM, orgId: org.orgId });
    expect(source?.provider).toBe('x_ads');

    const seen: CampaignDraftRequest[] = [];
    const outcome = await runAdsCampaignDraft(
      {
        runtime: worker,
        writer: {
          draft: async (req): Promise<CampaignDraftResult> => {
            seen.push(req);
            return {
              kind: 'draft',
              plan: {
                name: 'X AI Draft',
                durationDays: 5,
                targeting: { locations: [{ country: 'VN', region: null }], ageMin: 18, ageMax: 34, gender: 'all', interests: [] },
                linkUrl: 'https://shop.example.com/offer',
                variants: [{ headline: 'Fresh coffee', primaryText: 'Try our roast today.', callToAction: 'no_button' }],
              },
            };
          },
        },
      },
      { orgId: org.orgId, requestId: asked.id },
    );
    expect(outcome).toBe('written');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ provider: 'x_ads', objective: 'engagement' });
  });
});
