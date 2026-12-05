// SPDX-License-Identifier: AGPL-3.0-only
// The ad flights read of the Social calendar (ads W5, #6491), on real PostgreSQL: ads.flights lists the campaign drafts being built, the ones whose request waits for
// approval and the launches going or running that overlap a range of days, and nothing else (no discarded draft, no draft without dates, no cancelled, failed or stopped
// launch, nothing of another org, nothing outside the range). Money leaves as a decimal string in the account's currency. Owners, admins and members read it; a viewer is refused.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsFlightView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const PLAN_HASH = `sha256:${'b'.repeat(64)}`;

suite('ads.flights (W5, #6491)', () => {
  const dbName = `ludy_test_ads_flights_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let api: Runtime;
  let owner = '';
  let member = '';
  let viewer = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let accountA = '';
  const ids: Record<string, string> = {};

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  // An ad account of the org (sandbox platform, VND), and the draft and launch rows below, written as the admin with the guards off: the guards belong to the commands, this test reads.
  async function seedAccount(orgId: string, who: string): Promise<{ accountId: string; entity: string }> {
    const connectionId = randomUUID();
    const accountId = randomUUID();
    return admin(async (c) => {
      const entity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId])).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, scopes, connected_by)
         VALUES ($1, $2, 'sandbox_ads', $3, 'Sandbox Ads', '{}', $4)`,
        [orgId, connectionId, `act-${connectionId.slice(0, 8)}`, who],
      );
      await c.query(
        `INSERT INTO ludy_ads.ad_account (org_id, id, legal_entity_id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
         VALUES ($1, $2, $3, $4, 'sandbox_ads', $5, 'Sandbox Account', '2026-01-01', 'VND', 'Asia/Ho_Chi_Minh')`,
        [orgId, accountId, entity, connectionId, `act-${connectionId.slice(0, 8)}`],
      );
      return { accountId, entity };
    });
  }

  interface DraftSeed {
    name: string;
    status?: 'draft' | 'approved' | 'discarded';
    origin?: 'human' | 'ai';
    budget?: string | null;
    startOn?: string | null;
    endOn?: string | null;
    sourcePostId?: string | null;
    launch?: { state: string; startOn: string; endOn: string; dailyBudget: string };
    pending?: boolean;
  }

  async function seedDraft(orgId: string, who: string, accountId: string, seed: DraftSeed): Promise<string> {
    const draftId = randomUUID();
    const status = seed.status ?? (seed.launch ? 'approved' : 'draft');
    const proposalId = randomUUID();
    await admin(async (c) => {
      const entity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true', [orgId])).rows[0]?.id as string;
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
        await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_campaign_draft
             (org_id, id, ad_account_id, legal_entity_id, name, objective, status, daily_budget, start_on, end_on, origin, source_post_id, proposal_id, approved_at, created_by)
           VALUES ($1, $2, $3, $4, $5, 'traffic', $6, $7, $8, $9, $10, $11, $12, ${status === 'approved' ? 'pg_catalog.now()' : 'NULL'}, $13)`,
          [orgId, draftId, accountId, entity, seed.name, status, seed.budget ?? null, seed.startOn ?? null, seed.endOn ?? null, seed.origin ?? 'human', seed.sourcePostId ?? null, status === 'approved' ? proposalId : null, who],
        );
        if (seed.launch) {
          await c.query(
            `INSERT INTO ludy_ads.ad_launch
               (org_id, id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, state, step, currency, daily_budget, start_on, end_on, amount, commit_until, created_by, finished_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8 = 'queued' THEN NULL ELSE $8 END, 'VND', $9, $10, $11, $9::numeric * ($11::date - $10::date + 1), $11, $12, CASE WHEN $8 IN ('stopped', 'failed', 'cancelled') THEN pg_catalog.now() END)`,
            [orgId, randomUUID(), accountId, entity, draftId, proposalId, PLAN_HASH, seed.launch.state, seed.launch.dailyBudget, seed.launch.startOn, seed.launch.endOn, who],
          );
        }
        if (seed.pending) {
          await c.query(
            `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors)
             VALUES ($1, 'ads.campaign_launch', 'ads.campaign.launch', 'Launch', $2::jsonb, ARRAY[$3::uuid], '[]')`,
            [orgId, JSON.stringify({ draftId }), who],
          );
        }
        await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
    return draftId;
  }

  const flights = (userId: string, orgId: string, from: string, to: string) => api.query<AdsFlightView[]>('ads.flights', { from, to }, { actor: asUser(userId), orgId });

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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    const db = createDb(pool);
    api = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    });
    const identity = (tag: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${tag}-${randomUUID().slice(0, 8)}@flights.test`, name: null });
    owner = await identity('owner');
    member = await identity('member');
    viewer = await identity('viewer');
    ownerB = await identity('owner-b');
    orgA = (await createOrg(api, asUser(owner), 'Org A Flights')).orgId;
    orgB = (await createOrg(api, asUser(ownerB), 'Org B Flights')).orgId;
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgA, member, viewer]);
    });
    accountA = (await seedAccount(orgA, owner)).accountId;
    const accountB = (await seedAccount(orgB, ownerB)).accountId;
    const post = randomUUID();
    ids.human = await seedDraft(orgA, owner, accountA, { name: 'Human draft', budget: '150000', startOn: '2027-03-10', endOn: '2027-03-14', sourcePostId: post });
    ids.ai = await seedDraft(orgA, owner, accountA, { name: 'Uy draft', origin: 'ai', budget: '99000.5', startOn: '2027-03-12', endOn: '2027-03-20' });
    ids.waiting = await seedDraft(orgA, owner, accountA, { name: 'Waiting', budget: '200000', startOn: '2027-03-05', endOn: '2027-03-08', pending: true });
    ids.noDates = await seedDraft(orgA, owner, accountA, { name: 'No dates' });
    ids.discarded = await seedDraft(orgA, owner, accountA, { name: 'Discarded', status: 'discarded', budget: '1', startOn: '2027-03-10', endOn: '2027-03-11' });
    ids.outside = await seedDraft(orgA, owner, accountA, { name: 'Outside', budget: '1', startOn: '2027-06-01', endOn: '2027-06-05' });
    ids.live = await seedDraft(orgA, owner, accountA, { name: 'Live', launch: { state: 'live', startOn: '2027-02-25', endOn: '2027-03-06', dailyBudget: '300000' }, startOn: '2027-02-25', endOn: '2027-03-06', budget: '300000' });
    ids.queued = await seedDraft(orgA, owner, accountA, { name: 'Queued', launch: { state: 'queued', startOn: '2027-03-25', endOn: '2027-03-30', dailyBudget: '120000' }, startOn: '2027-03-25', endOn: '2027-03-30', budget: '120000' });
    ids.cancelled = await seedDraft(orgA, owner, accountA, { name: 'Cancelled', launch: { state: 'cancelled', startOn: '2027-03-10', endOn: '2027-03-12', dailyBudget: '1' }, startOn: '2027-03-10', endOn: '2027-03-12', budget: '1' });
    ids.stopped = await seedDraft(orgA, owner, accountA, { name: 'Stopped', launch: { state: 'stopped', startOn: '2027-03-10', endOn: '2027-03-12', dailyBudget: '1' }, startOn: '2027-03-10', endOn: '2027-03-12', budget: '1' });
    ids.other = await seedDraft(orgB, ownerB, accountB, { name: 'Other org', budget: '1', startOn: '2027-03-10', endOn: '2027-03-12' });
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists the drafts, the waiting request and the launches going or running that overlap the range, and nothing else', async () => {
    const got = await flights(owner, orgA, '2027-03-01', '2027-03-31');
    expect(got.map((g) => g.draftId)).toEqual([ids.live, ids.waiting, ids.human, ids.ai, ids.queued]);
    const by = Object.fromEntries(got.map((g) => [g.draftId, g]));
    expect(by[ids.human as string]).toMatchObject({ state: 'draft', origin: 'human', name: 'Human draft', startOn: '2027-03-10', endOn: '2027-03-14', dailyBudget: '150000', currency: 'VND', launchId: null });
    expect(by[ids.ai as string]).toMatchObject({ state: 'draft', origin: 'ai', dailyBudget: '99000.5' });
    expect(by[ids.waiting as string]).toMatchObject({ state: 'waiting' });
    expect(by[ids.live as string]).toMatchObject({ state: 'live', startOn: '2027-02-25', endOn: '2027-03-06', dailyBudget: '300000' });
    expect(by[ids.live as string]?.launchId).not.toBeNull();
    expect(by[ids.queued as string]).toMatchObject({ state: 'queued' });
    // Money is text, never a number.
    for (const g of got) expect(typeof g.dailyBudget === 'string' || g.dailyBudget === null).toBe(true);
  });

  it('a flight that crosses the range edge is listed, and one wholly outside is not', async () => {
    expect((await flights(owner, orgA, '2027-03-14', '2027-03-14')).map((g) => g.draftId)).toEqual([ids.human, ids.ai]);
    expect((await flights(owner, orgA, '2027-06-02', '2027-06-02')).map((g) => g.draftId)).toEqual([ids.outside]);
    expect(await flights(owner, orgA, '2027-04-10', '2027-04-20')).toEqual([]);
  });

  it('a member reads it, a viewer does not, and another org sees nothing of this one', async () => {
    expect((await flights(member, orgA, '2027-03-01', '2027-03-31')).length).toBe(5);
    await expect(flights(viewer, orgA, '2027-03-01', '2027-03-31')).rejects.toMatchObject({ status: 403 });
    expect((await flights(ownerB, orgB, '2027-03-01', '2027-03-31')).map((g) => g.draftId)).toEqual([ids.other]);
  });

  it('refuses a range that is reversed or longer than 62 days', async () => {
    await expect(flights(owner, orgA, '2027-03-31', '2027-03-01')).rejects.toBeTruthy();
    await expect(flights(owner, orgA, '2027-01-01', '2027-06-30')).rejects.toBeTruthy();
  });
});
