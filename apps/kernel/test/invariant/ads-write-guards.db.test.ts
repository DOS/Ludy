// SPDX-License-Identifier: AGPL-3.0-only
// Invariants for Ads write-connection guards (issue #2365, W0b-1 #2364 / W2 prerequisites):
//   1. DB triggers `write_connection_guard` and `write_connection_delete_guard` are ENABLE ALWAYS and enforce:
//      - attaching/enabling requires `ad_org_setting.write_enabled = true` (`ADS_WRITE_OFF`),
//      - the attached connection must belong to the org, match provider + `external_account_id`, be `active`, and have
//        an active non-disabled `owner` as `connected_by` (`ADS_WRITE_CONNECTION_INVALID`),
//      - non-owner SQL updates to `write_connection_id` are refused (`ADS_WRITE_CONNECTION_FORBIDDEN` 42501),
//      - replacing an active write connection without closing it first is refused (`ADS_WRITE_CONNECTION_OPEN`),
//      - deleting an ad account with an active write connection via `ludy_ads.account_history_delete` is refused
//        (`ADS_WRITE_CONNECTION_OPEN`), and deleting a referenced `channel_connection` fails FK (`23503`).
//   2. Owner-only attach and role-change / removal guards:
//      - `ads.account.link_write` only accepts an org `owner` (never admin, member, viewer, or system) and refuses
//        connections whose `connected_by` is not an active `owner`,
//      - `kernel.member.change_role` (demoting away from `owner`) and `kernel.member.remove` synchronously disconnect
//        that member's Ads write connections and hold sealed copies for platform revoke,
//      - `ludy_kernel.credential_get`, `ludy_kernel.channel_connector_gone`, `ludy_kernel.channel_connector_is_owner`,
//        and `ludy_ads.write_orphans` require `owner` for Ads write providers (`metawrite_ads`, `sandboxwrite_ads`)
//        including `expired` write connections when an owner loses access, while keeping `owner` or `admin` for read providers,
//      - `launchAccountOf` / `stopConditionOf` / `stopConditions` treat a missing, non-owner, or disabled connector as closed.
//   3. Switch-off close guard (`ads.write.disable` and `ads.account.disable_write`):
//      - `ads.write.disable` synchronously closes linked + unlinked write connections and spend-capable read connections
//        while preserving clean `ads_read` read connections and holding sealed copies in `ad_token_revoke`.
//   4. Transactional expiry & orphan-close during launch / activate / manage:
//      - `runAdsLaunch`, `runAdsActivate`, and `runAdsManage` pass pre-call `ifVersion` and connection notes into real
//        `ads.launch.record`, `ads.activate.record`, and `ads.manage.record`, so `mark_expired` / `close_orphan` commit
//        atomically with the failure record and never clobber a concurrent reconnect.
// Self-contained under test/invariant/ (docs/security/invariant-suite.md).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AdPlatformError,
  adActivators,
  adLaunchWriters,
  adManagers,
  launchWriterOf,
  SandboxAdWriter,
  sandboxWriteLogin,
  type AdManager,
} from '@ludy/ad-platform';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import {
  addDays,
  adsCommands,
  adsManifest,
  adsQueries,
  launchAccountOf,
  stopConditionOf,
  stopConditions,
  todayIn,
} from '@ludy/mod-ads';
import { runAdsActivate } from '../../src/ads-activate.ts';
import { runAdsLaunch } from '../../src/ads-launch.ts';
import { runAdsManage } from '../../src/ads-manage.ts';
import { enterUser } from './fixtures/context-token.ts';
import { resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test' };
const ZONE = 'Asia/Ho_Chi_Minh';

const suite = ADMIN ? describe : describe.skip;

suite('ads write-connection invariants (#2365)', () => {
  const dbName = `ludy_inv_adswrite_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let ids: DbIdentifiers;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let appDb: Db;
  let workerDb: Db;
  let vault: CredentialVault;
  let orgId = '';
  let owner = '';
  let owner2 = '';
  let adminUser = '';
  let memberUser = '';
  let viewerUser = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ ...asUser(userId), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  const adminQuery = async <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  };

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => adminQuery(async (c) => (await c.query<T>(text, params)).rows);

  async function inUserAppSql<T>(fn: (c: pg.Client) => Promise<T>, actorId = owner): Promise<T> {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, actorId, orgId);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await c.end();
    }
  }

  async function setOrgWriteSwitch(on: boolean) {
    await inUserAppSql((c) => c.query('UPDATE ludy_ads.ad_org_setting SET write_enabled = $2, launches_blocked = false WHERE org_id = $1', [orgId, on]));
  }

  async function seedReadAccount(externalAccountId: string, connectedBy = owner, scopes: string[] = ['ads_read']) {
    const readConnId = randomUUID();
    const adAccountId = randomUUID();
    const login = sandboxWriteLogin({ externalAccountId, currency: 'VND' });
    const sealed = vault.seal(login.secret, { orgId, provider: 'sandbox_ads', externalAccountId });
    await adminQuery(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, scopes, connected_by)
         VALUES ($1, $2, 'sandbox_ads', $3, 'Read Account', $4, $5)`,
        [orgId, readConnId, externalAccountId, scopes, connectedBy],
      );
      await c.query(
        `INSERT INTO ludy_kernel.credential (org_id, connection_id, key_id, envelope) VALUES ($1, $2, $3, $4)`,
        [orgId, readConnId, sealed.keyId, sealed.envelope],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
         VALUES ($1, $2, $3, 'sandbox_ads', $4, 'Test Account', '2025-10-01', 'VND', $5)`,
        [orgId, adAccountId, readConnId, externalAccountId, ZONE],
      );
    });
    return { adAccountId, readConnId };
  }

  async function connectWriteChannel(by: string, externalAccountId: string, link = true, grantedByHash?: string) {
    const login = sandboxWriteLogin({ externalAccountId, currency: 'VND' });
    const sealed = vault.seal(login.secret, { orgId, provider: login.provider, externalAccountId });
    const { connectionId } = await app.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: login.provider,
        externalAccountId,
        displayName: login.displayName,
        scopes: [...login.scopes],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(by), orgId },
    );
    if (link) {
      await app.execute('ads.account.link_write', { connectionId, ...(grantedByHash ? { grantedByHash } : {}) }, { actor: asUser(by), orgId });
    }
    return connectionId;
  }

  async function prepareLaunch(adAccountId: string, pageId: string, name: string) {
    const { proposalId: enableId } = await app.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.account.enable_write', input: { adAccountId } },
      { actor: asUser(owner), orgId },
    );
    await app.execute('kernel.proposal.approve', { id: enableId, revision: 1 }, { actor: asMfa(adminUser), orgId });
    const startOn = todayIn(ZONE, new Date());
    const endOn = addDays(startOn, 6);
    const { id: draftId } = await app.execute<{ id: string }>(
      'ads.campaign.draft_save',
      {
        adAccountId,
        plan: {
          name,
          objective: 'traffic',
          dailyBudget: '100000',
          startOn,
          endOn,
          targeting: { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all', interests: ['Coffee'] },
          linkUrl: 'https://example.com/sale',
          pageConnectionId: pageId,
          variants: [{ headline: 'Sale 20%', primaryText: 'Visit our store today.', callToAction: 'learn_more' }],
        },
      },
      { actor: asUser(owner), orgId },
    );
    const { proposalId: launchPropId } = await app.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.campaign.launch', input: { draftId } },
      { actor: asUser(owner), orgId },
    );
    await app.execute('kernel.proposal.approve', { id: launchPropId, revision: 1 }, { actor: asMfa(adminUser), orgId });
    const launch = (await rows<{ id: string }>(`SELECT id FROM ludy_ads.ad_launch WHERE org_id = $1 AND draft_id = $2`, [orgId, draftId]))[0]!;
    return launch.id;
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
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { [ids.role('app')]: 'test-app-pw', [ids.role('worker')]: 'test-worker-pw' }, ids);
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    appUrl = login(ids.role('app'), 'test-app-pw');
    workerUrl = login(ids.role('worker'), 'test-worker-pw');
    const makeRuntime = (url: string): { db: Db; runtime: Runtime } => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      return {
        db,
        runtime: new Runtime(db, { manifests: [...TEST_MANIFESTS, adsManifest.tables] }).register({
          commands: [...kernelCommands, ...adsCommands],
          queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
        }),
      };
    };
    const appSide = makeRuntime(appUrl);
    appDb = appSide.db;
    app = appSide.runtime;
    const workerSide = makeRuntime(workerUrl);
    workerDb = workerSide.db;
    worker = workerSide.runtime;
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

    owner = await upsertIdentity(appDb, { issuer: 'inv-adswrite', subject: 'owner', email: 'owner@inv-ads.test', name: null });
    owner2 = await upsertIdentity(appDb, { issuer: 'inv-adswrite', subject: 'owner2', email: 'owner2@inv-ads.test', name: null });
    adminUser = await upsertIdentity(appDb, { issuer: 'inv-adswrite', subject: 'admin', email: 'admin@inv-ads.test', name: null });
    memberUser = await upsertIdentity(appDb, { issuer: 'inv-adswrite', subject: 'member', email: 'member@inv-ads.test', name: null });
    viewerUser = await upsertIdentity(appDb, { issuer: 'inv-adswrite', subject: 'viewer', email: 'viewer@inv-ads.test', name: null });
    orgId = (await createOrg(app, asUser(owner), 'Ads write guards')).orgId;
    await adminQuery(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgId, owner2, adminUser, memberUser, viewerUser],
      );
      await c.query(`INSERT INTO ludy_ads.ad_org_setting (org_id) VALUES ($1)`, [orgId]);
    });
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps write_connection_guard and write_connection_delete_guard ENABLE ALWAYS and enforces all attach/replace/delete DB invariants', async () => {
    const triggers = await rows<{ tgname: string; tgenabled: string }>(
      `SELECT tgname, tgenabled::text AS tgenabled FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('write_connection_guard', 'write_connection_delete_guard') ORDER BY tgname`,
    );
    expect(triggers).toEqual([
      { tgname: 'write_connection_delete_guard', tgenabled: 'A' },
      { tgname: 'write_connection_guard', tgenabled: 'A' },
    ]);

    // 1. Switch off: attaching a write connection directly in SQL is refused with ADS_WRITE_OFF.
    const offAcc = await seedReadAccount('sbxads-guard-off');
    await setOrgWriteSwitch(false);
    const offConn = await connectWriteChannel(owner, 'sbxads-guard-off', false);
    await expect(
      inUserAppSql((c) => c.query(`UPDATE ludy_ads.ad_account SET write_connection_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, offConn, offAcc.adAccountId])),
    ).rejects.toMatchObject({ message: 'ADS_WRITE_OFF' });

    // 2. Attaching a read connection or wrong external account is refused with ADS_WRITE_CONNECTION_INVALID.
    await setOrgWriteSwitch(true);
    const readAcc = await seedReadAccount('sbxads-guard-read');
    await expect(
      inUserAppSql((c) => c.query(`UPDATE ludy_ads.ad_account SET write_connection_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, readAcc.readConnId, readAcc.adAccountId])),
    ).rejects.toMatchObject({ message: 'ADS_WRITE_CONNECTION_INVALID' });

    const extAcc = await seedReadAccount('sbxads-guard-ext');
    const otherExtConn = await connectWriteChannel(owner, 'sbxads-guard-other-ext', false);
    await expect(
      inUserAppSql((c) => c.query(`UPDATE ludy_ads.ad_account SET write_connection_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, otherExtConn, extAcc.adAccountId])),
    ).rejects.toMatchObject({ message: 'ADS_WRITE_CONNECTION_INVALID' });

    // 3. An admin-connected write connection on its own account is refused by both ads.account.link_write and write_connection_guard.
    const adminAcc = await seedReadAccount('sbxads-guard-admin-conn');
    const adminWriteConn = await connectWriteChannel(adminUser, 'sbxads-guard-admin-conn', false);
    await expect(app.execute('ads.account.link_write', { connectionId: adminWriteConn }, { actor: asUser(owner), orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      inUserAppSql((c) => c.query(`UPDATE ludy_ads.ad_account SET write_connection_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, adminWriteConn, adminAcc.adAccountId])),
    ).rejects.toMatchObject({ message: 'ADS_WRITE_CONNECTION_INVALID' });

    // 4. Non-owner SQL writes: admin cannot attach write_connection_id (42501); member cannot flip write_enabled (42501).
    const actorAcc = await seedReadAccount('sbxads-guard-actor');
    const ownerConnForActorAcc = await connectWriteChannel(owner, 'sbxads-guard-actor', false);
    await expect(
      inUserAppSql((c) => c.query(`UPDATE ludy_ads.ad_account SET write_connection_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, ownerConnForActorAcc, actorAcc.adAccountId]), adminUser),
    ).rejects.toMatchObject({ code: '42501', message: 'ADS_WRITE_CONNECTION_FORBIDDEN' });
    await expect(
      inUserAppSql((c) => c.query(`UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = $1 AND id = $2`, [orgId, actorAcc.adAccountId]), memberUser),
    ).rejects.toMatchObject({ code: '42501', message: 'ADS_SWITCH_FORBIDDEN' });

    // 5. Valid attach by owner succeeds; replacing an active write connection with a distinct connection ID without closing it first is refused (ADS_WRITE_CONNECTION_OPEN).
    const openAcc = await seedReadAccount('sbxads-guard-open');
    const openConn = await connectWriteChannel(owner, 'sbxads-guard-open', true);
    const replacement = await connectWriteChannel(owner2, 'sbxads-guard-open-other', false);
    expect(replacement).not.toBe(openConn);
    await expect(
      inUserAppSql((c) => c.query(`UPDATE ludy_ads.ad_account SET write_connection_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, replacement, openAcc.adAccountId])),
    ).rejects.toMatchObject({ message: 'ADS_WRITE_CONNECTION_OPEN' });

    // 6. Deleting an ad_account (via ludy_ads.account_history_delete after closing read connection) while write connection is active
    //    hits write_connection_delete_guard -> ADS_WRITE_CONNECTION_OPEN; deleting the referenced channel_connection fails FK (23503).
    await app.execute('kernel.channel.disconnect', { connectionId: openAcc.readConnId }, { actor: asUser(owner), orgId });
    await expect(
      inUserAppSql((c) => c.query(`SELECT removed FROM ludy_ads.account_history_delete($1::uuid, true, NULL)`, [openAcc.adAccountId])),
    ).rejects.toMatchObject({ code: '55000', message: expect.stringContaining('ADS_WRITE_CONNECTION_OPEN') });
    await expect(
      adminQuery((c) => c.query(`DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [orgId, openConn])),
    ).rejects.toMatchObject({ code: '23503' });

    await app.execute('ads.write.disable', {}, { actor: asUser(owner), orgId });
  });

  it('restricts ads.account.link_write to active owners and synchronously closes write connections on role demotion or removal', async () => {
    await setOrgWriteSwitch(true);
    const ext = 'sbxads-role-001';
    const { adAccountId, readConnId } = await seedReadAccount(ext, adminUser, ['ads_read']);
    const noWriteAcc = await seedReadAccount('sbxads-role-nowrite');

    // Owner-only attach: admin, member, viewer (app), and SYSTEM (worker) are refused.
    const ownerConn = await connectWriteChannel(owner2, ext, false);
    for (const actor of [asUser(adminUser), asUser(memberUser), asUser(viewerUser)]) {
      await expect(app.execute('ads.account.link_write', { connectionId: ownerConn }, { actor, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(worker.execute('ads.account.link_write', { connectionId: ownerConn }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await app.execute('ads.account.link_write', { connectionId: ownerConn }, { actor: asUser(owner2), orgId });

    // Admin's read connection still unlocks credential_get (owner/admin allowed for reads).
    await expect(worker.query('kernel.channel.credential', { connectionId: readConnId }, { actor: SYSTEM, orgId })).resolves.toMatchObject({ provider: 'sandbox_ads' });

    // Demoting owner2 to admin synchronously disconnects owner2's write connection and holds a sealed revoke obligation.
    await app.execute('kernel.member.change_role', { userId: owner2, role: 'admin' }, { actor: asMfa(owner), orgId });
    const afterDemote = await rows<{ status: string }>(`SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [orgId, ownerConn]);
    expect(afterDemote[0]?.status).toBe('revoked');
    const revokes = await rows<{ state: string; seals: string }>(
      `SELECT r.state, (SELECT count(*)::text FROM ludy_ads.ad_token_seal s WHERE s.org_id = r.org_id AND s.revoke_id = r.id) AS seals
       FROM ludy_ads.ad_token_revoke r WHERE r.org_id = $1 AND r.connection_id = $2`,
      [orgId, ownerConn],
    );
    expect(revokes).toEqual([{ state: 'pending', seals: '1' }]);
    const listed = await app.query<Array<{ id: string; canRunAds: boolean }>>('ads.account.list', {}, { actor: asUser(owner), orgId });
    expect(listed.find((a) => a.id === adAccountId)?.canRunAds).toBe(false);

    // Promote owner2 back to owner, connect a new write connection, then simulate an out-of-band SQL demotion to admin:
    // credential_get, channel_connector_gone, channel_connector_is_owner, write_orphans, and launchAccountOf/stopConditionOf ALL reject it.
    await app.execute('kernel.member.change_role', { userId: owner2, role: 'owner' }, { actor: asMfa(owner), orgId });
    const sqlDemoteConn = await connectWriteChannel(owner2, ext, true);
    const activeOwnerConn = await connectWriteChannel(owner, 'sbxads-role-active', false);
    await adminQuery((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [orgId, owner2]));

    await expect(worker.query('kernel.channel.credential', { connectionId: sqlDemoteConn }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'CHANNEL_OWNER_LEFT' });
    await expect(worker.query('kernel.channel.credential', { connectionId: readConnId }, { actor: SYSTEM, orgId })).resolves.toMatchObject({ provider: 'sandbox_ads' });

    const orphans = (await sql<{ org_id: string; connection_id: string }>`SELECT org_id, connection_id FROM ludy_ads.write_orphans(NULL, NULL, 100)`.execute(workerDb)).rows;
    expect(orphans.some((o) => o.org_id === orgId && o.connection_id === sqlDemoteConn)).toBe(true);

    const systemCheck = await workerDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_system_context(${orgId}::uuid)`.execute(trx);
      const writeGone = (await sql<{ gone: boolean }>`SELECT ludy_kernel.channel_connector_gone(${sqlDemoteConn}::uuid) AS gone`.execute(trx)).rows[0]?.gone;
      const readGone = (await sql<{ gone: boolean }>`SELECT ludy_kernel.channel_connector_gone(${readConnId}::uuid) AS gone`.execute(trx)).rows[0]?.gone;
      const demotedIsOwner = (await sql<{ ok: boolean }>`SELECT ludy_kernel.channel_connector_is_owner(${sqlDemoteConn}::uuid) AS ok`.execute(trx)).rows[0]?.ok;
      const activeIsOwner = (await sql<{ ok: boolean }>`SELECT ludy_kernel.channel_connector_is_owner(${activeOwnerConn}::uuid) AS ok`.execute(trx)).rows[0]?.ok;
      const found = await launchAccountOf({ orgId, trx }, adAccountId);
      const foundNoWrite = await launchAccountOf({ orgId, trx }, noWriteAcc.adAccountId);
      return { writeGone, readGone, demotedIsOwner, activeIsOwner, found, foundNoWrite };
    });
    expect(systemCheck.writeGone).toBe(true);
    expect(systemCheck.readGone).toBe(false);
    expect(systemCheck.demotedIsOwner).toBe(false);
    expect(systemCheck.activeIsOwner).toBe(true);
    expect(systemCheck.found?.connection?.connectorIsOwner).toBe(false);
    expect(stopConditionOf({ write_enabled: true, launches_blocked: false }, { write_enabled: true }, systemCheck.found?.connection ?? null)).toBe('connection_closed');
    expect(stopConditions({ write_enabled: true, launches_blocked: false }, { write_enabled: true }, systemCheck.found?.connection ?? null)).toContain('connection_closed');
    expect(systemCheck.foundNoWrite?.connection).toBeNull();
    expect(stopConditionOf({ write_enabled: true, launches_blocked: false }, { write_enabled: true }, null)).toBe('connection_closed');

    // Restore owner2 to owner, then test kernel.member.remove synchronously closing their write connection.
    await adminQuery((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'owner' WHERE org_id = $1 AND user_id = $2`, [orgId, owner2]));
    await app.execute('kernel.member.remove', { userId: owner2 }, { actor: asMfa(owner), orgId });
    const afterRemove = await rows<{ status: string }>(`SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [orgId, sqlDemoteConn]);
    expect(afterRemove[0]?.status).toBe('revoked');

    await app.execute('ads.write.disable', {}, { actor: asUser(owner), orgId });
  });

  it('closes linked, unlinked, and spend-capable connections on ads.write.disable while keeping clean read connections', async () => {
    await setOrgWriteSwitch(true);
    const linkedAcc = await seedReadAccount('sbxads-switchoff-1', owner, ['ads_read']);
    const spendReadAcc = await seedReadAccount('sbxads-switchoff-spend', owner, ['ads_read', 'ads_management']);
    const linkedWrite = await connectWriteChannel(owner, 'sbxads-switchoff-1', true);
    const unlinkedWrite = await connectWriteChannel(owner, 'sbxads-switchoff-unlinked', false);

    // ads.account.disable_write closes only that account's write connection.
    await app.execute('ads.account.disable_write', { adAccountId: linkedAcc.adAccountId }, { actor: asUser(owner), orgId });
    expect((await rows<{ status: string }>(`SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [orgId, linkedWrite]))[0]?.status).toBe('revoked');
    expect((await rows<{ status: string }>(`SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [orgId, unlinkedWrite]))[0]?.status).toBe('active');

    // ads.write.disable closes the remaining write connection AND the spend-capable read connection, leaving the clean ads_read connection active.
    await app.execute('ads.write.disable', {}, { actor: asUser(owner), orgId });
    const statuses = await rows<{ id: string; status: string }>(
      `SELECT id, status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [orgId, [linkedAcc.readConnId, spendReadAcc.readConnId, linkedWrite, unlinkedWrite]],
    );
    const map = new Map(statuses.map((s) => [s.id, s.status]));
    expect(map.get(linkedAcc.readConnId)).toBe('active');
    expect(map.get(spendReadAcc.readConnId)).toBe('revoked');
    expect(map.get(linkedWrite)).toBe('revoked');
    expect(map.get(unlinkedWrite)).toBe('revoked');
  });

  it('atomically updates write connections through real record commands across launch, activate, and manage, and sweeps expired orphans', async () => {
    await setOrgWriteSwitch(true);
    const pageId = randomUUID();
    await adminQuery(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, scopes, connected_by)
         VALUES ($1, $2, 'facebook_page', 'page-inv-1', 'Test Page', '{}', $3)`,
        [orgId, pageId, owner],
      );
    });
    await inUserAppSql(async (c) => {
      await c.query(`INSERT INTO ludy_ads.ad_spend_cap (org_id, scope, period, amount, currency, set_by) VALUES ($1, 'org', 'daily', '500000', 'VND', $2)`, [orgId, owner]);
      await c.query(`INSERT INTO ludy_ads.ad_spend_cap (org_id, scope, period, amount, currency, set_by) VALUES ($1, 'org', 'monthly', '10000000', 'VND', $2)`, [orgId, owner]);
    });

    const ext = 'sbxads-expire-real';
    const { adAccountId } = await seedReadAccount(ext);
    const connId = await connectWriteChannel(owner, ext, true);
    const launchId = await prepareLaunch(adAccountId, pageId, 'Real atomic expiry');

    const connState = async (id = connId) =>
      (await rows<{ status: string; status_reason: string | null }>(`SELECT status, status_reason FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [orgId, id]))[0];
    const launchState = async (id = launchId) =>
      (await rows<{ state: string; stop_reason: string | null }>(`SELECT state, stop_reason FROM ludy_ads.ad_launch WHERE org_id = $1 AND id = $2`, [orgId, id]))[0];

    const sandbox = new SandboxAdWriter();
    const baseWriter = launchWriterOf(sandbox);

    // 1. Real runAdsLaunch + real ads.launch.record when verify returns canRunAds: false -> atomic needs_attention + expired (`cannot_run_ads`).
    await expect(
      runAdsLaunch({ runtime: worker, broker: vault, writers: { sandboxwrite_ads: { ...baseWriter, verify: async () => ({ canRunAds: false, scopes: ['ads_read'] }) } } }, { orgId, launchId }),
    ).resolves.toEqual({ steps: 1, ended: 'cannot_run_ads' });
    expect(await launchState()).toEqual({ state: 'needs_attention', stop_reason: 'cannot_run_ads' });
    expect(await connState()).toEqual({ status: 'expired', status_reason: 'cannot_run_ads' });

    // 2. Expired connection whose owner is subsequently disabled is still caught by write_orphans + channel_connector_gone and revoked via close_orphan.
    const expOwner = await upsertIdentity(appDb, { issuer: 'inv-adswrite', subject: 'exp-owner', email: 'exp-owner@inv-ads.test', name: null });
    await adminQuery((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [orgId, expOwner]));
    const expExt = 'sbxads-expire-then-disable';
    const expAcc = await seedReadAccount(expExt, expOwner);
    const expConn = await connectWriteChannel(expOwner, expExt, true);
    const expLaunch = await prepareLaunch(expAcc.adAccountId, pageId, 'Expired then disabled');
    await expect(
      runAdsLaunch({ runtime: worker, broker: vault, writers: { sandboxwrite_ads: { ...baseWriter, verify: async () => ({ canRunAds: false, scopes: ['ads_read'] }) } } }, { orgId, launchId: expLaunch }),
    ).resolves.toEqual({ steps: 1, ended: 'cannot_run_ads' });
    expect(await connState(expConn)).toEqual({ status: 'expired', status_reason: 'cannot_run_ads' });
    await adminQuery((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [expOwner]));
    const expOrphans = (await sql<{ org_id: string; connection_id: string }>`SELECT org_id, connection_id FROM ludy_ads.write_orphans(NULL, NULL, 100)`.execute(workerDb)).rows;
    expect(expOrphans.some((o) => o.org_id === orgId && o.connection_id === expConn)).toBe(true);
    await expect(worker.execute('kernel.channel.close_orphan', { connectionId: expConn }, { actor: SYSTEM, orgId })).resolves.toEqual({ connectionId: expConn, closed: true });
    expect(await connState(expConn)).toEqual({ status: 'revoked', status_reason: 'member_left' });

    // 3. Reconnect ext, retry, and simulate concurrent reconnect while Meta verify is in flight:
    //    stale pre-call ifVersion must prevent expiring the freshly reconnected active token while launch record still commits!
    await connectWriteChannel(owner, ext, true);
    await app.execute('ads.launch.retry', { launchId }, { actor: asUser(owner), orgId });
    await expect(
      runAdsLaunch(
        {
          runtime: worker,
          broker: vault,
          writers: {
            sandboxwrite_ads: launchWriterOf({
              ...baseWriter,
              verify: async () => {
                await connectWriteChannel(owner, ext, true);
                throw new AdPlatformError('token_expired', '190');
              },
            }),
          },
        },
        { orgId, launchId },
      ),
    ).resolves.toEqual({ steps: 1, ended: 'token' });
    expect(await launchState()).toEqual({ state: 'needs_attention', stop_reason: 'token_expired' });
    expect(await connState()).toEqual({ status: 'active', status_reason: null });

    // 4. Retry and complete launch, then run real runAdsActivate with `activate` throwing `token_expired`:
    //    real ads.activate.record atomically moves launch to needs_attention and marks write connection expired.
    await app.execute('ads.launch.retry', { launchId }, { actor: asUser(owner), orgId });
    await expect(runAdsLaunch({ runtime: worker, broker: vault, writers: adLaunchWriters({ sandbox }) }, { orgId, launchId })).resolves.toEqual({ steps: 4, ended: 'paused' });

    const baseActivator = adActivators({ sandbox }).sandboxwrite_ads!;
    await expect(
      runAdsActivate(
        {
          runtime: worker,
          broker: vault,
          activators: {
            sandboxwrite_ads: {
              readStatus: (secret, object) => baseActivator.readStatus(secret, object),
              activate: async () => {
                throw new AdPlatformError('token_expired', '190');
              },
            },
          },
        },
        { orgId, launchId },
      ),
    ).resolves.toEqual({ steps: 1, ended: 'token' });
    expect(await launchState()).toEqual({ state: 'needs_attention', stop_reason: 'token_expired' });
    expect(await connState()).toEqual({ status: 'expired', status_reason: 'token_expired' });

    // 5. Reconnect, retry, activate to `live`, submit a real `ads.budget.lower`, and run real `runAdsManage` with `setBudget` throwing `token_expired`:
    //    real ads.manage.record atomically fails the change and marks write connection expired.
    await connectWriteChannel(owner, ext, true);
    await app.execute('ads.launch.retry', { launchId }, { actor: asUser(owner), orgId });
    await expect(runAdsLaunch({ runtime: worker, broker: vault, writers: adLaunchWriters({ sandbox }) }, { orgId, launchId })).resolves.toEqual({ steps: 0, ended: 'paused' });
    await expect(runAdsActivate({ runtime: worker, broker: vault, activators: adActivators({ sandbox }) }, { orgId, launchId })).resolves.toEqual({ steps: 4, ended: 'live' });

    const { changeId } = await app.execute<{ changeId: string }>('ads.budget.lower', { launchId, dailyBudget: '50000' }, { actor: asUser(owner), orgId });
    const baseManager = adManagers({ sandbox }).sandboxwrite_ads!;
    const failingManager: AdManager = {
      read: baseManager.read,
      changeStatus: baseManager.changeStatus,
      setEndTime: baseManager.setEndTime,
      setBudget: async () => {
        throw new AdPlatformError('token_expired', '190');
      },
    };
    await expect(runAdsManage({ runtime: worker, broker: vault, managers: { sandboxwrite_ads: failingManager } }, { orgId, changeId })).resolves.toEqual({ steps: 1, ended: 'token' });
    const chg = (await rows<{ state: string }>(`SELECT state FROM ludy_ads.ad_manage_change WHERE org_id = $1 AND id = $2`, [orgId, changeId]))[0];
    expect(chg?.state).toBe('failed');
    expect(await connState()).toEqual({ status: 'expired', status_reason: 'token_expired' });

    // Reconnect and verify `runAdsManage` permission refusal (`200`) also marks the write connection expired.
    await connectWriteChannel(owner, ext, true);
    const { changeId: permChangeId } = await app.execute<{ changeId: string }>('ads.budget.lower', { launchId, dailyBudget: '45000' }, { actor: asUser(owner), orgId });
    const permFailingManager: AdManager = {
      ...failingManager,
      setBudget: async () => {
        throw new AdPlatformError('permission', '200');
      },
    };
    await expect(runAdsManage({ runtime: worker, broker: vault, managers: { sandboxwrite_ads: permFailingManager } }, { orgId, changeId: permChangeId })).resolves.toEqual({ steps: 1, ended: 'rejected' });
    expect((await rows<{ state: string }>(`SELECT state FROM ludy_ads.ad_manage_change WHERE org_id = $1 AND id = $2`, [orgId, permChangeId]))[0]?.state).toBe('failed');
    expect(await connState()).toEqual({ status: 'expired', status_reason: '200' });

    // 6. Owner disabled between `ads.launch.begin` and `kernel.channel.credential`:
    //    real `runAdsLaunch` emits `CHANNEL_OWNER_LEFT`, and real `ads.launch.record` atomically calls `kernel.channel.close_orphan`.
    const midOwner = await upsertIdentity(appDb, { issuer: 'inv-adswrite', subject: 'mid-owner', email: 'mid-owner@inv-ads.test', name: null });
    await adminQuery((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [orgId, midOwner]));
    const midExt = 'sbxads-mid-disable';
    const midAcc = await seedReadAccount(midExt, midOwner);
    const midConn = await connectWriteChannel(midOwner, midExt, true);
    const midLaunch = await prepareLaunch(midAcc.adAccountId, pageId, 'Disable mid launch');
    const disablingWorker = new Proxy(worker, {
      get: (target, prop) => {
        if (prop === 'execute') {
          return async (name: string, input: never, options: never) => {
            const out = await target.execute(name, input, options);
            if (name === 'ads.launch.begin') {
              await adminQuery((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [midOwner]));
            }
            return out;
          };
        }
        const m = Reflect.get(target, prop, target) as unknown;
        return typeof m === 'function' ? (m as (...args: unknown[]) => unknown).bind(target) : m;
      },
    });
    await expect(runAdsLaunch({ runtime: disablingWorker, broker: vault, writers: adLaunchWriters({ sandbox }) }, { orgId, launchId: midLaunch })).resolves.toEqual({
      steps: 1,
      ended: 'CHANNEL_OWNER_LEFT',
    });
    expect(await launchState(midLaunch)).toEqual({ state: 'needs_attention', stop_reason: 'channel_owner_left' });
    expect(await connState(midConn)).toEqual({ status: 'revoked', status_reason: 'member_left' });
    const midRevokes = await rows<{ state: string; reason: string; seals: string }>(
      `SELECT r.state, r.reason, (SELECT count(*)::text FROM ludy_ads.ad_token_seal s WHERE s.org_id = r.org_id AND s.revoke_id = r.id) AS seals
       FROM ludy_ads.ad_token_revoke r WHERE r.org_id = $1 AND r.connection_id = $2`,
      [orgId, midConn],
    );
    expect(midRevokes).toEqual([{ state: 'pending', reason: 'member_left', seals: '1' }]);

    // 7. `close_orphan` inside `applyConnectionNote` also revokes an already-`expired` write connection (race between expiry and owner exit).
    const expRaceOwner = await upsertIdentity(appDb, { issuer: 'inv-adswrite', subject: 'exp-race-owner', email: 'exp-race@inv-ads.test', name: null });
    await adminQuery((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [orgId, expRaceOwner]));
    const expRaceExt = 'sbxads-exp-race';
    const expRaceAcc = await seedReadAccount(expRaceExt, expRaceOwner);
    const expRaceConn = await connectWriteChannel(expRaceOwner, expRaceExt, true);
    const expRaceLaunch = await prepareLaunch(expRaceAcc.adAccountId, pageId, 'Expire race close orphan');
    const expRaceWorker = new Proxy(worker, {
      get: (target, prop) => {
        if (prop === 'execute') {
          return async (name: string, input: never, options: never) => {
            const out = await target.execute(name, input, options);
            if (name === 'ads.launch.begin') {
              await adminQuery((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [expRaceOwner]));
            }
            return out;
          };
        }
        if (prop === 'query') {
          return async (name: string, input: never, options: never) => {
            try {
              return await target.query(name, input, options);
            } catch (error) {
              if (name === 'kernel.channel.credential') {
                await target.execute('kernel.channel.mark_expired', { connectionId: expRaceConn, reason: 'token_expired' }, { actor: SYSTEM, orgId });
              }
              throw error;
            }
          };
        }
        const m = Reflect.get(target, prop, target) as unknown;
        return typeof m === 'function' ? (m as (...args: unknown[]) => unknown).bind(target) : m;
      },
    });
    await expect(runAdsLaunch({ runtime: expRaceWorker, broker: vault, writers: adLaunchWriters({ sandbox }) }, { orgId, launchId: expRaceLaunch })).resolves.toEqual({
      steps: 1,
      ended: 'CHANNEL_OWNER_LEFT',
    });
    expect(await connState(expRaceConn)).toEqual({ status: 'revoked', status_reason: 'member_left' });

    await app.execute('ads.write.disable', {}, { actor: asUser(owner), orgId });
  });
});
