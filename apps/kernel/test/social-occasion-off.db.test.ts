// SPDX-License-Identifier: AGPL-3.0-only
// Per-org switch to turn a campaign pack occasion wake off (#8318, follow-up of #8177):
// - default ON for all four pack occasions (tet, women_day, vietnam_women_day, black_friday);
// - owners and admins toggle off (insert) and back on (delete), idempotently; members and viewers read only (403 on set);
// - cross-org isolation: switching an occasion off in org A never affects org B;
// - wake sweep skips a switched-off occasion for org A while still waking org B, and wakes org A once switched back on;
// - fail-closed: when social.wake.occasions fails or returns a malformed answer, the feed emits zero social.occasion_ahead items.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EngageWakeOccasions, TodayItem } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { runWakeSweep } from '../src/mcp-wake-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
// 2027-01-16T05:00Z is inside Tết 2027's 21-day wake window (Tết 2027 falls on 2027-02-06).
const TET_2027_WAKE_AT = new Date('2027-01-16T05:00:00.000Z');

suite('Social per-org occasion pack wake switch (#8318)', () => {
  const dbName = `ludy_test_social_occ_off_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function makeOrg(tag: string) {
    const owner = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${tag}-${randomUUID().slice(0, 8)}@occ.test`, name: null })) as string;
    const admin = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `admin-${tag}-${randomUUID().slice(0, 8)}@occ.test`, name: null })) as string;
    const member = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `member-${tag}-${randomUUID().slice(0, 8)}@occ.test`, name: null })) as string;
    const viewer = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `viewer-${tag}-${randomUUID().slice(0, 8)}@occ.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, admin, member, viewer]);

    const wakeUp = async (scopes: string[] = ['ludy.read', 'ludy.social.draft']) => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $5, 'Uy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company')`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      return grantId;
    };
    const due = (grantId: string) => rows("UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '6 minutes' WHERE org_id = $1 AND grant_id = $2", [orgId, grantId]);
    const deliveries = (grantId: string) =>
      rows<{ type: string; body: { data: Record<string, string> } }>(
        'SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 ORDER BY created_at, id',
        [orgId, grantId],
      );
    return { orgId, owner, admin, member, viewer, wakeUp, due, deliveries };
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
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    db = createDb(appPool);
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('defaults all pack occasions to ON, lets owners and admins toggle idempotently, and refuses members and viewers on set while allowing off_list', async () => {
    const o = await makeOrg('roles');
    // Default ON: empty off list for all roles.
    for (const u of [o.owner, o.admin, o.member, o.viewer]) {
      expect(await rt.query<EngageWakeOccasions>('social.occasion.off_list', {}, { actor: asUser(u), orgId: o.orgId })).toEqual({ off: [] });
    }
    // Owner switches tet off; repeat off is idempotent (still one row).
    expect(await rt.execute('social.occasion.set', { occasion: 'tet', enabled: false }, { actor: asUser(o.owner), orgId: o.orgId })).toEqual({ occasion: 'tet', enabled: false });
    expect(await rt.execute('social.occasion.set', { occasion: 'tet', enabled: false }, { actor: asUser(o.owner), orgId: o.orgId })).toEqual({ occasion: 'tet', enabled: false });
    // Admin switches black_friday off.
    expect(await rt.execute('social.occasion.set', { occasion: 'black_friday', enabled: false }, { actor: asUser(o.admin), orgId: o.orgId })).toEqual({ occasion: 'black_friday', enabled: false });
    expect(await rt.query<EngageWakeOccasions>('social.occasion.off_list', {}, { actor: asUser(o.member), orgId: o.orgId })).toEqual({ off: ['black_friday', 'tet'] });

    // Member and viewer are refused 403 on set.
    await expect(rt.execute('social.occasion.set', { occasion: 'women_day', enabled: false }, { actor: asUser(o.member), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.execute('social.occasion.set', { occasion: 'women_day', enabled: false }, { actor: asUser(o.viewer), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });

    // Admin switches tet back on; repeat on is idempotent.
    expect(await rt.execute('social.occasion.set', { occasion: 'tet', enabled: true }, { actor: asUser(o.admin), orgId: o.orgId })).toEqual({ occasion: 'tet', enabled: true });
    expect(await rt.execute('social.occasion.set', { occasion: 'tet', enabled: true }, { actor: asUser(o.admin), orgId: o.orgId })).toEqual({ occasion: 'tet', enabled: true });
    expect(await rt.query<EngageWakeOccasions>('social.occasion.off_list', {}, { actor: asUser(o.owner), orgId: o.orgId })).toEqual({ off: ['black_friday'] });
  });

  it('skips social.occasion_ahead in the wake sweep when switched off in org A, still wakes org B, and wakes org A once switched back on', async () => {
    const a = await makeOrg('wakeA');
    const b = await makeOrg('wakeB');

    await rt.execute('social.occasion.set', { occasion: 'tet', enabled: false }, { actor: asUser(a.owner), orgId: a.orgId });
    const grantA = await a.wakeUp();
    const grantB = await b.wakeUp();

    const feed = engageWakeFeed(worker, () => TET_2027_WAKE_AT);
    const sweep = () => runWakeSweep({ runtime: worker, workerDb, send: async () => undefined, evaluate: async () => ({ items: [], complete: [] }), feeds: [feed] });

    await sweep();
    const delA1 = (await a.deliveries(grantA)).filter((d) => d.type === 'social.occasion_ahead');
    const delB1 = (await b.deliveries(grantB)).filter((d) => d.type === 'social.occasion_ahead');
    expect(delA1).toEqual([]);
    expect(delB1.map((d) => d.body.data)).toEqual([{ occasion: 'tet', on: '2027-02-06' }]);

    // Switching tet back on in org A inside the same window lets the next sweep wake org A once.
    await rt.execute('social.occasion.set', { occasion: 'tet', enabled: true }, { actor: asUser(a.owner), orgId: a.orgId });
    await a.due(grantA);
    await b.due(grantB);
    await sweep();
    const delA2 = (await a.deliveries(grantA)).filter((d) => d.type === 'social.occasion_ahead');
    const delB2 = (await b.deliveries(grantB)).filter((d) => d.type === 'social.occasion_ahead');
    expect(delA2.map((d) => d.body.data)).toEqual([{ occasion: 'tet', on: '2027-02-06' }]);
    expect(delB2).toHaveLength(1);

    // Repeat sweep does not wake org A a second time for Tết 2027.
    await a.due(grantA);
    await sweep();
    expect((await a.deliveries(grantA)).filter((d) => d.type === 'social.occasion_ahead')).toHaveLength(1);
  });

  it('hides the Home occasion line in social.today when switched off and restores it when switched back on', async () => {
    const a = await makeOrg('todayA');
    const b = await makeOrg('todayB');
    for (const o of [a, b]) {
      await rows(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by, status)
         VALUES ($1, $2, 'facebook_page', $3, 'Shop', $4, 'active')`,
        [o.orgId, randomUUID(), `ext-${o.orgId.slice(0, 8)}`, o.owner],
      );
    }

    const nowIso = TET_2027_WAKE_AT.toISOString();
    const packIds = (items: TodayItem[]) => items.filter((i) => i.id.startsWith('pack:')).map((i) => i.id);

    // Default ON: both orgs see the Tết 2027 Home line.
    expect(packIds(await rt.query<TodayItem[]>('social.today', { now: nowIso }, { actor: asUser(a.owner), orgId: a.orgId }))).toEqual(['pack:tet:2027-02-06']);
    expect(packIds(await rt.query<TodayItem[]>('social.today', { now: nowIso }, { actor: asUser(b.owner), orgId: b.orgId }))).toEqual(['pack:tet:2027-02-06']);

    // Switching tet off in org A removes the Home line for org A (owner & member) while org B keeps it.
    await rt.execute('social.occasion.set', { occasion: 'tet', enabled: false }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(packIds(await rt.query<TodayItem[]>('social.today', { now: nowIso }, { actor: asUser(a.owner), orgId: a.orgId }))).toEqual([]);
    expect(packIds(await rt.query<TodayItem[]>('social.today', { now: nowIso }, { actor: asUser(a.member), orgId: a.orgId }))).toEqual([]);
    expect(packIds(await rt.query<TodayItem[]>('social.today', { now: nowIso }, { actor: asUser(b.owner), orgId: b.orgId }))).toEqual(['pack:tet:2027-02-06']);

    // Switching tet back on in org A restores the Home line.
    await rt.execute('social.occasion.set', { occasion: 'tet', enabled: true }, { actor: asUser(a.admin), orgId: a.orgId });
    expect(packIds(await rt.query<TodayItem[]>('social.today', { now: nowIso }, { actor: asUser(a.owner), orgId: a.orgId }))).toEqual(['pack:tet:2027-02-06']);
  });
});
