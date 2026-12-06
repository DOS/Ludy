// SPDX-License-Identifier: AGPL-3.0-only
// Who can reach the wake reads of wave 2, and what they give back (#6818, epic #3857; ADR-0051 decisions 11 to 13): `crm.wake.signals`, `social.wake.facts` and `kernel.wake.channels`, the ids-only reads the wake sweep runs
// as a company grant in its sealed context.
// - a company grant of an org reads that org's rows and none of another org's (the database's own policies, the sealed context), and the same grant asked in another org is refused;
// - a member-bound grant is refused by all three, and so is a person's own session (they are not for Home: the human screens show people the same rules), an owner's included;
// - each read answers ids, instants, a day and enum words with exactly those keys, and no word a customer, a deal, a quote, a post or a channel holds: the canary strings of the data never come back.
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/. Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, EngageWakeChannels, EngageWakeCrmSignals, EngageWakeSocial } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY = 'Nguyễn Văn Canary 7777';
const SYSTEM = { type: 'system' as const, component: 'crm.deal_stale' };
const HCM = 'Asia/Ho_Chi_Minh';
const SCOPES = ['ludy.read', 'ludy.engage.write', 'ludy.social.draft'];

suite('who reaches the wake reads of wave 2, and what they give back (#6818)', () => {
  const dbName = `ludy_test_wake_wave2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function org(name: string) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@reach.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${randomUUID().slice(0, 8)}@reach.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${name}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);
    const channel = randomUUID();
    await rows(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'facebook_page', $3, $4, $5)`, [orgId, channel, `ext-${channel.slice(0, 8)}`, `Trang ${CANARY}`, owner]);
    const thread = async () => {
      const id = randomUUID();
      const identity = randomUUID();
      await rows(`INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'facebook', $3, $4)`, [orgId, identity, `u-${id.slice(0, 8)}`, CANARY]);
      await rows(`INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, status, last_seq, last_inbound_at, reply_window_until) VALUES ($1, $2, $3, 'direct', $4, $5, 'new', 1, now() - interval '6 hours', now() + interval '90 minutes')`, [orgId, id, channel, `t-${id}`, identity]);
      await rows(`INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted) VALUES ($1, $2, $3, 'direct', 1, 'in', now() - interval '6 hours', now() - interval '6 hours', 'contact', $4, true)`, [orgId, id, channel, `${CANARY} cần báo giá gấp`]);
      return id;
    };
    const grant = async (scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? owner : null],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      return grantId;
    };
    const actor = (grantId: string, kind?: 'member'): UserActor => ({ type: 'user', userId: owner, aal: 'aal1', mcp: { grantId, clientId: 'wake-up', clientName: 'Wake-up', scopes: SCOPES, ...(kind ? { kind } : {}) } });
    return { orgId, owner, member, thread, grant, actor };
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
    const registered = { commands: [...kernelCommands, ...crmCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...socialQueries] };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  // One of each fact in an org: a post that failed, a queue that dipped, a channel whose sign-in expired, a quote a customer opened and a deal that went quiet. Every name and word is the canary.
  async function facts(o: Awaited<ReturnType<typeof org>>) {
    const exec = <T>(name: string, input: unknown) => rt.execute<T>(name, input, { actor: asUser(o.owner), orgId: o.orgId });
    const sandbox = randomUUID();
    await rows(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, $4, $5)`, [o.orgId, sandbox, `acct-${sandbox.slice(0, 8)}`, `Kênh ${CANARY}`, o.owner]);
    const post = await exec<{ postId: string }>('social.post.create', { body: `Bài ${CANARY}`, channels: [{ connectionId: sandbox }] });
    await rows("UPDATE ludy_social.post_variant SET status = 'failed', error_code = 'canary_error', updated_at = now() WHERE org_id = $1 AND post_id = $2", [o.orgId, post.postId]);
    const minute = (() => {
      const p = new Intl.DateTimeFormat('en-GB', { timeZone: HCM, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(Date.now());
      return (Number(p.find((x) => x.type === 'hour')?.value) * 60 + Number(p.find((x) => x.type === 'minute')?.value) + 120) % 1440;
    })();
    const queue = await exec<{ queueId: string }>('social.queue.set', { connectionId: sandbox, timeZone: HCM, slots: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, minute })), lowDays: 2 });
    await rows('UPDATE ludy_social.queue SET low_alerted_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, queue.queueId]);
    const broken = randomUUID();
    await rows(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by, status) VALUES ($1, $2, 'facebook_page', $3, $4, $5, 'expired')`, [o.orgId, broken, `ext-${broken.slice(0, 8)}`, `Trang ${CANARY}`, o.owner]);
    await exec('crm.pipeline.setup', {});
    const party = (await rows<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [o.orgId, CANARY]))[0]?.id;
    const viewedDeal = await exec<Deal>('crm.deal.create', { partyId: party, title: `Hợp đồng ${CANARY}`, amount: '15000000', expectedClose: null });
    const draft = await exec<{ id: string }>('crm.quote.save', { dealId: viewedDeal.id, lines: [{ kind: 'item', description: `Dòng ${CANARY}`, unit: 'cái', quantity: '1', unitPrice: '1000', vatRate: '10%' }] });
    await rows("UPDATE ludy_crm.quote SET status = 'sent', number = 'BG-2026-0002', sent_at = now() - interval '2 days', sent_via = 'link', valid_until = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30, first_viewed_at = now() - interval '1 day' WHERE org_id = $1 AND id = $2", [o.orgId, draft.id]);
    const staleDeal = await exec<Deal>('crm.deal.create', { partyId: party, title: `Thương vụ ${CANARY}`, amount: '9000000', expectedClose: null });
    await rows("UPDATE ludy_crm.deal SET updated_at = now() - interval '40 days' WHERE org_id = $1 AND id = $2", [o.orgId, staleDeal.id]);
    await worker.execute('crm.next_step.raise', {}, { actor: SYSTEM, orgId: o.orgId });
    return { variantPost: post.postId, queueId: queue.queueId, broken, quoteId: draft.id, viewedDealId: viewedDeal.id, staleDealId: staleDeal.id };
  }

  it('gives a company grant its own org\'s rows and none of another org\'s, refuses the same grant in another org, a member-bound grant and a person\'s own session', async () => {
    const a = await org('A');
    const b = await org('B');
    const mine = await facts(a);
    const theirs = await facts(b);
    const company = await a.grant(SCOPES);
    const as = a.actor(company);
    const crm = await worker.query<EngageWakeCrmSignals>('crm.wake.signals', {}, { actor: as, orgId: a.orgId });
    const social = await worker.query<EngageWakeSocial>('social.wake.facts', {}, { actor: as, orgId: a.orgId });
    const channels = await worker.query<EngageWakeChannels>('kernel.wake.channels', {}, { actor: as, orgId: a.orgId });
    expect(crm.quotesViewed.map((r) => r.quoteId)).toEqual([mine.quoteId]);
    expect(crm.dealsStale.map((r) => r.dealId)).toContain(mine.staleDealId);
    expect(social.postsFailed).toHaveLength(1);
    expect(social.queuesLow.map((r) => r.queueId)).toEqual([mine.queueId]);
    expect(channels.channels.map((r) => r.connectionId)).toEqual([mine.broken]);
    const text = JSON.stringify([crm, social, channels]);
    for (const other of [theirs.quoteId, theirs.staleDealId, theirs.queueId, theirs.broken, theirs.variantPost]) expect(text).not.toContain(other);
    const names = ['crm.wake.signals', 'social.wake.facts', 'kernel.wake.channels'] as const;
    for (const name of names) {
      await expect(worker.query(name, {}, { actor: as, orgId: b.orgId })).rejects.toBeTruthy();
      const bound = await a.grant(['ludy.read'], 'member');
      await expect(rt.query(name, {}, { actor: a.actor(bound, 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
      // A person's own session, the owner's included: the human screens show people these rules, so the wake reads are for a company grant alone.
      await expect(rt.query(name, {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
      await expect(rt.query(name, {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    }
  });

  it('answers ids, instants, a day and enum words with exactly those keys, and none of the words the data holds', async () => {
    const o = await org('C');
    await facts(o);
    const grantId = await o.grant(SCOPES);
    const as = o.actor(grantId);
    const crm = await worker.query<EngageWakeCrmSignals>('crm.wake.signals', {}, { actor: as, orgId: o.orgId });
    const social = await worker.query<EngageWakeSocial>('social.wake.facts', {}, { actor: as, orgId: o.orgId });
    const channels = await worker.query<EngageWakeChannels>('kernel.wake.channels', {}, { actor: as, orgId: o.orgId });
    expect(Object.keys(crm).sort()).toEqual(['dealsStale', 'quotesViewed']);
    expect(Object.keys(social).sort()).toEqual(['postsFailed', 'queuesLow']);
    expect(Object.keys(channels)).toEqual(['channels']);
    expect(crm.quotesViewed.length).toBeGreaterThan(0);
    expect(social.postsFailed.length).toBeGreaterThan(0);
    for (const r of crm.quotesViewed) expect(Object.keys(r).sort()).toEqual(['dealId', 'quoteId', 'viewedAt']);
    for (const r of crm.dealsStale) expect(Object.keys(r).sort()).toEqual(['dealId', 'reason', 'sinceOn', 'stepId']);
    for (const r of social.postsFailed) expect(Object.keys(r).sort()).toEqual(['failedAt', 'postId', 'variantId']);
    for (const r of social.queuesLow) expect(Object.keys(r).sort()).toEqual(['alertedAt', 'queueId']);
    for (const r of channels.channels) expect(Object.keys(r).sort()).toEqual(['connectionId', 'sinceAt', 'status']);
    const text = JSON.stringify([crm, social, channels]);
    for (const word of [CANARY, 'Canary', 'BG-2026', 'Hợp đồng', 'Thương vụ', 'canary_error', 'Kênh', 'Trang', 'Bài']) expect(text).not.toContain(word);
  });
});
