// SPDX-License-Identifier: AGPL-3.0-only
// Automated Boost inside a monthly spending cap on PostgreSQL 17 (ads W6, #6511; owner decision 2026-12-04 "Làm, có trần chi tiêu"): an owner asks for a rule and another
// eligible person approves it behind a second factor (the approval IS the approval of the spend, up to the cap); the system's run of one post then queues a launch with no proposal
// of its own, and only as far as the database agrees (the rule is on, unexpired, its approval intact, no switch or kill switch holds, the amount is the frozen one, the month's cap
// holds at the cap itself and not one unit above, once per post, two runs racing for the last of the cap queue and the second sees the first). Over the cap nothing is queued: the
// draft waits for a person. Switching the rule off stops the next run and cancels what has not started. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run
// makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsAutoboostDueRule, AdsAutoboostRule, AdsAutoboostRuleView, AdsAutoboostRun } from '@ludy/kernel-contract';
import { mintContextToken, Runtime } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { addDays, adsCommands, adsQueries, autoboostRuleHash, todayIn } from '@ludy/mod-ads';
import { enqueueAdsAutoboostOrgs } from '../src/ads-autoboost.ts';
import { jobKey } from '../src/job-keys.ts';
import { JOB_SCHEMA, QUEUES } from '../src/jobs-schema.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'ads' };
const COPY = { headline: 'Giảm 20% cuối tuần', primaryText: 'Ghé quán hôm nay để nhận ưu đãi, bí mật qzk7373.' };
const LINK = 'https://example.com/khuyen-mai';

suite('the automated Boost within a monthly cap on PostgreSQL (ads W6, #6511)', () => {
  const dbName = `ludy_test_ads_autoboost_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let worker: Runtime;
  let db: Db;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ ...asUser(userId), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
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
  const person = async (name: string) => (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@autoboost.test`, name: null })) as string;

  interface Org {
    orgId: string;
    owner: string;
    admin: string;
    member: string;
    viewer: string;
    accountId: string;
    pageId: string;
  }
  // An org with writing on, one ad account (VND, Ho Chi Minh time) turned on for writing, and an active Facebook Page. The switches are seeded as the admin with their guard off: they belong to
  // their own commands, and this test is about the rule.
  async function org(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const [adm, member, viewer] = [await person('admin'), await person('member'), await person('viewer')];
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adm, member, viewer]);
    const connectionId = randomUUID();
    const accountId = randomUUID();
    const pageId = randomUUID();
    await rows("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, 'Quảng cáo thử', $4)", [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, owner]);
    await rows("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'facebook_page', $3, 'Trang thử', $4)", [orgId, pageId, String(100_000_000 + Math.floor(Math.random() * 899_999_999)), owner]);
    await rows("INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone) VALUES ($1, $2, $3, 'sandbox_ads', $4, 'Tài khoản thử', '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')", [orgId, accountId, connectionId, `act-${randomUUID().slice(0, 8)}`]);
    // A launch needs a spend cap in force (no cap, no launch): the org's own, well above the rule's.
    await rows("INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by) VALUES ($1, $2, 'org', 'daily', '1000000', 'VND', $4), ($1, $3, 'org', 'monthly', '50000000', 'VND', $4)", [orgId, randomUUID(), randomUUID(), owner]);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
      await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false)', [orgId]);
      await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = $1 AND id = $2', [orgId, accountId]);
      await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    return { orgId, owner, admin: adm, member, viewer, accountId, pageId };
  }

  const rule = (o: Org, over: Partial<AdsAutoboostRule> = {}): AdsAutoboostRule => ({
    adAccountId: o.accountId,
    goal: 'traffic',
    audience: 'vn_all',
    pageConnectionId: o.pageId,
    currency: 'VND',
    monthlyCap: '1000000',
    dailyBudget: '100000',
    days: 3,
    threshold: '2',
    withinDays: 7,
    ...over,
  });
  const request = (o: Org, who: string, over: Partial<AdsAutoboostRule> = {}) => rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'ads.autoboost.enable', input: rule(o, over) }, { actor: asMfa(who), orgId: o.orgId });
  const approve = (o: Org, who: string, proposalId: string) => rt.execute('kernel.proposal.approve', { id: proposalId, revision: 1 }, { actor: asMfa(who), orgId: o.orgId });
  // The whole of turning a rule on: the owner asks, an admin approves with a second factor. Returns the rule's id.
  async function enable(o: Org, over: Partial<AdsAutoboostRule> = {}): Promise<string> {
    const made = await request(o, o.owner, over);
    await approve(o, o.admin, made.proposalId);
    const found = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, o.accountId]);
    return found[0]?.id as string;
  }
  const runOne = (o: Org, ruleId: string, postId: string, over: Record<string, unknown> = {}) =>
    worker.execute<AdsAutoboostRun>('ads.autoboost.run_one', { ruleId, postId, creative: COPY, linkUrl: LINK, ...over }, { actor: SYSTEM, orgId: o.orgId });
  const disable = (o: Org, who: string) => rt.execute<{ disabled: boolean; launchesCancelled: number }>('ads.autoboost.disable', { adAccountId: o.accountId }, { actor: asUser(who), orgId: o.orgId });
  const stateOf = (o: Org, who: string) => rt.query<AdsAutoboostRuleView[]>('ads.autoboost.state', {}, { actor: asUser(who), orgId: o.orgId });
  const launchesOf = (o: Org) => rows<{ id: string; state: string; amount: string; daily_budget: string; start_on: string; end_on: string; proposal_id: string; autoboost_rule_id: string | null; stop_reason: string | null }>(
    "SELECT id, state, amount::text, daily_budget::text, start_on::text, end_on::text, proposal_id, autoboost_rule_id, stop_reason FROM ludy_ads.ad_launch WHERE org_id = $1 ORDER BY id", [o.orgId]);
  const tomorrow = () => addDays(todayIn('Asia/Ho_Chi_Minh', new Date()), 1);
  // What the stored flights commit in the current month, the only one the state reports: less than a whole flight, or nothing, at a month's end.
  const committedNow = (launches: Array<{ daily_budget: string; start_on: string; end_on: string }>) => {
    const month = todayIn('Asia/Ho_Chi_Minh', new Date()).slice(0, 7);
    return launches.reduce((total, l) => {
      let sum = total;
      for (let day = l.start_on; day <= l.end_on; day = addDays(day, 1)) if (day.startsWith(month)) sum = sum.plus(l.daily_budget);
      return sum;
    }, money('0'));
  };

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
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 6 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 6 });
    const registered = { commands: [...kernelCommands, ...adsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('asks like a cap: only the owner asks, nothing is stored until another person approves, and the approval freezes the rule under the hash the screen can recompute', async () => {
    const o = await org();
    // Members and viewers cannot ask, and an admin cannot ask either (a spend cap is the owner's).
    for (const who of [o.member, o.viewer, o.admin]) await expect(request(o, who)).rejects.toMatchObject({ status: 403 });
    const made = await request(o, o.owner);
    expect(await rows('SELECT 1 FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1', [o.orgId])).toHaveLength(0);
    // One question at a time.
    await expect(request(o, o.owner)).rejects.toMatchObject({ code: 'ADS_REQUEST_OPEN' });
    // The author does not approve her own request when someone else can.
    await expect(approve(o, o.owner, made.proposalId)).rejects.toMatchObject({ status: 403 });
    await approve(o, o.admin, made.proposalId);
    const [stored] = await rows<{ enabled: boolean; rule_hash: string; approved_by: string; monthly_cap: string; daily_budget: string; days: number; objective: string; audience: string; page_connection_id: string; expiry_days: string; proposal_id: string }>(
      `SELECT enabled, rule_hash, approved_by, monthly_cap::text, daily_budget::text, days, objective, audience, page_connection_id, round(extract(epoch FROM expires_at - approved_at) / 86400)::text AS expiry_days, proposal_id
       FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1`,
      [o.orgId],
    );
    expect(stored).toMatchObject({ enabled: true, approved_by: o.admin, monthly_cap: '1000000', daily_budget: '100000', days: 3, objective: 'traffic', audience: 'vn_all', page_connection_id: o.pageId, expiry_days: '90', proposal_id: made.proposalId });
    // The database's hash of the frozen values is the one the module computes: the screen and the approval agree.
    expect(stored?.rule_hash).toBe(autoboostRuleHash(rule(o)));
    const [view] = await stateOf(o, o.owner);
    expect(view).toMatchObject({ enabled: true, lapsed: false, goal: 'traffic', monthlyCap: '1000000', dailyBudget: '100000', days: 3, committedThisMonth: '0', roomThisMonth: '1000000', posts: [] });
    expect(JSON.stringify(view)).not.toContain('sha256');
    // Members and viewers do not read it; another org's owner does not see this org's rule.
    for (const who of [o.member, o.viewer]) await expect(stateOf(o, who)).rejects.toMatchObject({ status: 403 });
    const other = await org();
    expect(await stateOf(other, other.owner)).toEqual([]);
  });

  it('refuses a rule the account cannot run: a cap below one boost, a daily budget finer than the currency, another currency, a Page that is not the org’s', async () => {
    const o = await org();
    await expect(request(o, o.owner, { monthlyCap: '200000' })).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_CAP_BELOW_BOOST' });
    await expect(request(o, o.owner, { dailyBudget: '100000.5' })).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_DAILY_DECIMALS' });
    await expect(request(o, o.owner, { currency: 'USD' })).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_CURRENCY' });
    await expect(request(o, o.owner, { pageConnectionId: randomUUID() })).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_PAGE_NEEDED' });
  });

  it('queues a launch for a qualifying post with no proposal of its own: the frozen amount, tomorrow, the rule’s standing approval on the ledger row, once per post', async () => {
    const o = await org();
    const ruleId = await enable(o);
    const post = randomUUID();
    const got = await runOne(o, ruleId, post);
    expect(got).toMatchObject({ outcome: 'launched', amount: '300000', currency: 'VND' });
    const [launch] = await launchesOf(o);
    expect(launch).toMatchObject({ state: 'queued', amount: '300000', daily_budget: '100000', start_on: tomorrow(), end_on: addDays(tomorrow(), 2), autoboost_rule_id: ruleId });
    // The ledger row rides on the rule's own approved proposal, never on a proposal of its own.
    const [stored] = await rows<{ proposal_id: string }>('SELECT proposal_id FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1', [o.orgId]);
    expect(launch?.proposal_id).toBe(stored?.proposal_id);
    expect(await rows("SELECT 1 FROM ludy_kernel.proposal WHERE org_id = $1 AND command = 'ads.campaign.launch'", [o.orgId])).toHaveLength(0);
    const [draft] = await rows<{ status: string; origin: string; source_post_id: string; max_spend: string }>('SELECT status, origin, source_post_id, max_spend::text FROM ludy_ads.ad_campaign_draft WHERE org_id = $1', [o.orgId]);
    expect(draft).toMatchObject({ status: 'approved', origin: 'human', source_post_id: post, max_spend: '300000' });
    const [handled] = await rows<{ outcome: string; launch_id: string }>('SELECT outcome, launch_id FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND post_id = $2', [o.orgId, post]);
    expect(handled).toMatchObject({ outcome: 'launched', launch_id: launch?.id });
    // The launch job is triggered the way an approval triggers it.
    expect(await rows("SELECT 1 FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'ads.launch.queued'", [o.orgId])).toHaveLength(1);
    // Once per post: the same post again does nothing, and nothing of the post's words reached an audit row.
    expect(await runOne(o, ruleId, post)).toEqual({ outcome: 'skipped', reason: 'already_handled' });
    expect(await launchesOf(o)).toHaveLength(1);
    const audit = await rows<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'ads.autoboost.%'", [o.orgId]);
    expect(JSON.stringify(audit)).not.toMatch(/qzk7373|Giảm 20/);
    // The state says what the rule holds: a launch of three days, the days of this month counted in this month.
    const [view] = await stateOf(o, o.owner);
    expect(view?.posts).toEqual([expect.objectContaining({ postId: post, outcome: 'launched', amount: '300000' })]);
    const held = committedNow(await launchesOf(o));
    expect(view).toMatchObject({ committedThisMonth: held.toFixed(), roomThisMonth: money('1000000').minus(held).toFixed() });
  });

  it('holds the monthly cap at the cap and not one unit above: two one-day boosts fill a cap of two, the third waits for a person with its draft saved and nothing queued', async () => {
    const o = await org();
    // One day a boost, so a flight is always one month and the arithmetic does not depend on the date the test runs.
    const ruleId = await enable(o, { days: 1, monthlyCap: '200000' });
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    expect(await runOne(o, ruleId, a)).toMatchObject({ outcome: 'launched', amount: '100000' });
    // Exactly at the cap it still passes.
    expect(await runOne(o, ruleId, b)).toMatchObject({ outcome: 'launched', amount: '100000' });
    const over = await runOne(o, ruleId, c);
    expect(over).toMatchObject({ outcome: 'needs_approval', amount: '100000' });
    expect(await launchesOf(o)).toHaveLength(2);
    const [waiting] = await rows<{ status: string; proposal_id: string | null }>("SELECT status, proposal_id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2", [o.orgId, c]);
    expect(waiting).toMatchObject({ status: 'draft', proposal_id: null });
    const [row] = await rows<{ outcome: string; launch_id: string | null }>('SELECT outcome, launch_id FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND post_id = $2', [o.orgId, c]);
    expect(row).toEqual({ outcome: 'needs_approval', launch_id: null });
    const [view] = await stateOf(o, o.owner);
    const held = committedNow(await launchesOf(o));
    expect(view).toMatchObject({ committedThisMonth: held.toFixed(), roomThisMonth: money('200000').minus(held).toFixed() });
    // The waiting draft is a draft like any other: a person submits it for approval the normal way.
    const submitted = await rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'ads.campaign.launch', input: { draftId: (await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [o.orgId, c]))[0]?.id } }, { actor: asMfa(o.owner), orgId: o.orgId });
    expect(submitted.proposalId).toBeTruthy();
    // A launch that is cancelled commits nothing any more: the room comes back.
    await disable(o, o.owner);
    expect((await launchesOf(o)).every((l) => l.state === 'cancelled')).toBe(true);
  });

  const waitingOf = (o: Org) => worker.query<Array<{ postId: string; draftId: string }>>('ads.autoboost.waiting', {}, { actor: SYSTEM, orgId: o.orgId });
  const askAbout = (o: Org, draftId: string) => worker.execute<{ proposalId: string }>('kernel.proposal.request_system', { command: 'ads.campaign.launch', input: { draftId } }, { actor: SYSTEM, orgId: o.orgId });

  it('files an Inbox item for a post that went over its cap: the system asks once, only the system asks, an owner or an admin approves behind a second factor and a launch is queued the normal way', async () => {
    const o = await org();
    const ruleId = await enable(o, { days: 1, monthlyCap: '100000' });
    const [a, b] = [randomUUID(), randomUUID()];
    expect(await runOne(o, ruleId, a)).toMatchObject({ outcome: 'launched' });
    expect(await runOne(o, ruleId, b)).toMatchObject({ outcome: 'needs_approval' });
    const [draft] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [o.orgId, b]);
    const draftId = draft?.id as string;
    // Only the post over its cap waits (the launched one does not), and only the system reads or asks.
    expect(await waitingOf(o)).toEqual([{ postId: b, draftId }]);
    for (const who of [o.owner, o.admin, o.member, o.viewer]) {
      await expect(rt.query('ads.autoboost.waiting', {}, { actor: asUser(who), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
      await expect(rt.execute('kernel.proposal.request_system', { command: 'ads.campaign.launch', input: { draftId } }, { actor: asMfa(who), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
      await expect(rt.execute('ads.autoboost.prepare_approval', { draftId }, { actor: asMfa(who), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    }
    // The system's request is an ordinary launch proposal authored by the system alone, with the draft as its input.
    const asked = await askAbout(o, draftId);
    const [proposal] = await rows<{ kind: string; command: string; status: string; authors: Array<{ type: string }>; request_input: { draftId: string } }>(
      'SELECT kind, command, status, authors, request_input FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, asked.proposalId]);
    expect(proposal).toMatchObject({ kind: 'ads.campaign_launch', command: 'ads.campaign.launch', status: 'pending', request_input: { draftId } });
    expect(proposal?.authors).toEqual([expect.objectContaining({ type: 'system' })]);
    // Asked once: the list is empty now, and a second ask for the same draft is refused.
    expect(await waitingOf(o)).toEqual([]);
    await expect(askAbout(o, draftId)).rejects.toMatchObject({ code: expect.stringMatching(/ADS_REQUEST_OPEN|ADS_AUTOBOOST_NOT_WAITING/) });
    // Nothing is spent until a person approves; the approval needs a second factor, and a member cannot give it.
    expect(await launchesOf(o)).toHaveLength(1);
    await expect(approve(o, o.member, asked.proposalId)).rejects.toMatchObject({ status: 403 });
    await expect(rt.execute('kernel.proposal.approve', { id: asked.proposalId, revision: 1 }, { actor: asUser(o.admin), orgId: o.orgId })).rejects.toBeDefined();
    await approve(o, o.admin, asked.proposalId);
    const launches = await launchesOf(o);
    expect(launches).toHaveLength(2);
    expect(launches.find((l) => l.proposal_id === asked.proposalId)).toMatchObject({ state: 'queued', autoboost_rule_id: null });
  });

  it('files nothing for a rule that is switched off, a draft a person already submitted, or a draft that is no longer a draft', async () => {
    const o = await org();
    const ruleId = await enable(o, { days: 1, monthlyCap: '100000' });
    await runOne(o, ruleId, randomUUID());
    const over = randomUUID();
    expect(await runOne(o, ruleId, over)).toMatchObject({ outcome: 'needs_approval' });
    const [draft] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [o.orgId, over]);
    const draftId = draft?.id as string;
    // A person submitted it by hand first: the system does not ask again.
    await rt.execute('kernel.proposal.request', { command: 'ads.campaign.launch', input: { draftId } }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await waitingOf(o)).toEqual([]);
    await expect(askAbout(o, draftId)).rejects.toMatchObject({ code: expect.stringMatching(/ADS_REQUEST_OPEN|ADS_AUTOBOOST_NOT_WAITING/) });
    // A made-up draft id and another org's draft are never asked about.
    await expect(askAbout(o, randomUUID())).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_NOT_WAITING' });
    const other = await org();
    await expect(askAbout(other, draftId)).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_NOT_WAITING' });
    // A rule switched off lists nothing and refuses a late ask.
    const p = await org();
    const ruleP = await enable(p, { days: 1, monthlyCap: '100000' });
    await runOne(p, ruleP, randomUUID());
    const overP = randomUUID();
    expect(await runOne(p, ruleP, overP)).toMatchObject({ outcome: 'needs_approval' });
    const [draftP] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [p.orgId, overP]);
    expect(await waitingOf(p)).toHaveLength(1);
    await disable(p, p.owner);
    expect(await waitingOf(p)).toEqual([]);
    await expect(askAbout(p, draftP?.id as string)).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_NOT_WAITING' });
  });

  it('leaves a draft a person changed to that person: it is not listed and the system does not ask about it', async () => {
    const o = await org();
    const ruleId = await enable(o, { days: 1, monthlyCap: '100000' });
    await runOne(o, ruleId, randomUUID());
    const over = randomUUID();
    expect(await runOne(o, ruleId, over)).toMatchObject({ outcome: 'needs_approval' });
    const [draft] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [o.orgId, over]);
    const draftId = draft?.id as string;
    expect(await waitingOf(o)).toHaveLength(1);
    // A member changes the plan the ordinary way (any member may save a draft): the draft's revision goes up and the draft is the member's from then on.
    const saved = await rt.execute<{ revision: number }>('ads.campaign.draft_save', { draftId, adAccountId: o.accountId, plan: { name: 'Tên mới', objective: 'traffic' } }, { actor: asUser(o.member), orgId: o.orgId });
    expect(saved.revision).toBeGreaterThan(1);
    expect(await waitingOf(o)).toEqual([]);
    await expect(askAbout(o, draftId)).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_NOT_WAITING' });
  });

  it('locks the draft row before checking revision so a concurrent edit cannot slip a revision > 1 draft into a system proposal (#6539)', async () => {
    const o = await org();
    const ruleId = await enable(o, { days: 1, monthlyCap: '100000' });
    await runOne(o, ruleId, randomUUID());
    const over = randomUUID();
    expect(await runOne(o, ruleId, over)).toMatchObject({ outcome: 'needs_approval' });
    const [draft] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [o.orgId, over]);
    const draftId = draft?.id as string;

    // Hold an uncommitted user edit on the draft row (which locks the row and bumps revision to 2 in the uncommitted version),
    // then start askAbout so it must block on FOR UPDATE, see revision = 2 after COMMIT, and refuse without filing a proposal.
    type AskOutcome = { ok: true; value: { proposalId: string } } | { ok: false; error: unknown };
    let settled = false;
    const outcome = await admin<AskOutcome>(async (c) => {
      await c.query('BEGIN');
      let committed = false;
      try {
        const token = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', { userId: o.member, orgId: o.orgId, sessionId: null, aal: 'aal1', mfaAt: null });
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, token]);
        await c.query("UPDATE ludy_ads.ad_campaign_draft SET name = 'Tên sửa đồng thời' WHERE org_id = $1 AND id = $2", [o.orgId, draftId]);
        const askPromise: Promise<AskOutcome> = askAbout(o, draftId).then(
          (value) => {
            settled = true;
            return { ok: true as const, value };
          },
          (error: unknown) => {
            settled = true;
            return { ok: false as const, error };
          },
        );
        const deadline = Date.now() + 5000;
        let sawWait = false;
        while (Date.now() < deadline && !settled) {
          const blocked = await rows<{ n: string }>(
            "SELECT count(*)::text AS n FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid WHERE a.datname = current_database() AND NOT l.granted AND l.locktype IN ('transactionid', 'tuple')",
          );
          if (Number(blocked[0]?.n ?? '0') > 0) {
            sawWait = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(sawWait).toBe(true);
        expect(settled).toBe(false);
        await c.query('COMMIT');
        committed = true;
        return await askPromise;
      } finally {
        if (!committed) await c.query('ROLLBACK').catch(() => undefined);
      }
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatchObject({ code: 'ADS_AUTOBOOST_NOT_WAITING' });
    expect(await rows("SELECT 1 FROM ludy_kernel.proposal WHERE org_id = $1 AND command = 'ads.campaign.launch'", [o.orgId])).toHaveLength(0);

    // Direct race between draft_save and askAbout: never produces a system-authored proposal for revision > 1.
    const o2 = await org();
    const ruleId2 = await enable(o2, { days: 1, monthlyCap: '100000' });
    await runOne(o2, ruleId2, randomUUID());
    const over2 = randomUUID();
    expect(await runOne(o2, ruleId2, over2)).toMatchObject({ outcome: 'needs_approval' });
    const [draft2] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [o2.orgId, over2]);
    const draftId2 = draft2?.id as string;
    const [editResult, askResult] = await Promise.allSettled([
      rt.execute<{ revision: number }>('ads.campaign.draft_save', { draftId: draftId2, adAccountId: o2.accountId, plan: { name: 'Tên đua', objective: 'traffic' } }, { actor: asUser(o2.member), orgId: o2.orgId }),
      askAbout(o2, draftId2),
    ]);
    const proposals = await rows<{ revision: number }>("SELECT (payload->>'revision')::int AS revision FROM ludy_kernel.proposal WHERE org_id = $1 AND command = 'ads.campaign.launch'", [o2.orgId]);
    if (askResult.status === 'fulfilled') {
      expect(proposals).toEqual([{ revision: 1 }]);
    } else {
      expect(editResult.status).toBe('fulfilled');
      expect(askResult.reason).toMatchObject({ code: 'ADS_AUTOBOOST_NOT_WAITING' });
      expect(proposals).toHaveLength(0);
    }
  });

  it('serialises two runs racing for the last of the cap: one launches, the other waits for a person; the same post twice launches once', async () => {
    const o = await org();
    const ruleId = await enable(o, { days: 1, monthlyCap: '100000' });
    const [a, b] = [randomUUID(), randomUUID()];
    const raced = await Promise.all([runOne(o, ruleId, a), runOne(o, ruleId, b)]);
    expect(raced.map((r) => r.outcome).sort()).toEqual(['launched', 'needs_approval']);
    expect(await launchesOf(o)).toHaveLength(1);
    const o2 = await org();
    const ruleId2 = await enable(o2, { days: 1, monthlyCap: '1000000' });
    const same = randomUUID();
    const twice = await Promise.all([runOne(o2, ruleId2, same), runOne(o2, ruleId2, same)]);
    expect(twice.map((r) => r.outcome).sort()).toEqual(['launched', 'skipped']);
    expect(await launchesOf(o2)).toHaveLength(1);
    expect(await rows('SELECT 1 FROM ludy_ads.ad_autoboost_post WHERE org_id = $1', [o2.orgId])).toHaveLength(1);
  });

  it('is switched off by an owner or an admin and by nobody else: the next run does nothing and the launches that have not started are cancelled', async () => {
    const o = await org();
    const ruleId = await enable(o);
    expect(await runOne(o, ruleId, randomUUID())).toMatchObject({ outcome: 'launched' });
    for (const who of [o.member, o.viewer]) await expect(disable(o, who)).rejects.toMatchObject({ status: 403 });
    expect(await disable(o, o.admin)).toEqual({ disabled: true, launchesCancelled: 1 });
    const [launch] = await launchesOf(o);
    expect(launch).toMatchObject({ state: 'cancelled', stop_reason: 'switch_off' });
    const [stored] = await rows<{ enabled: boolean; switched_off_by: string }>('SELECT enabled, switched_off_by FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1', [o.orgId]);
    expect(stored).toEqual({ enabled: false, switched_off_by: o.admin });
    expect(await runOne(o, ruleId, randomUUID())).toEqual({ outcome: 'skipped', reason: 'rule_off' });
    expect(await launchesOf(o)).toHaveLength(1);
    // Turning it on again is a new approval, never a quiet switch.
    const made = await request(o, o.owner);
    await approve(o, o.admin, made.proposalId);
    expect(await runOne(o, ruleId, randomUUID())).toMatchObject({ outcome: 'launched' });
  });

  it('lists for the sweep only the rules that may run now, with the values the approval froze and the posts already dealt with, to the system alone (#6539)', async () => {
    const o = await org();
    const due = () => worker.query<AdsAutoboostDueRule[]>('ads.autoboost.due', {}, { actor: SYSTEM, orgId: o.orgId });
    // No rule yet: nothing is due.
    expect(await due()).toEqual([]);
    const ruleId = await enable(o);
    const frozen = rule(o);
    expect(await due()).toEqual([{ ruleId, pageConnectionId: frozen.pageConnectionId, goal: frozen.goal, threshold: frozen.threshold, withinDays: frozen.withinDays, handledPostIds: [] }]);
    // A post the rule dealt with is named, so the sweep does not offer it again.
    const post = randomUUID();
    expect(await runOne(o, ruleId, post)).toMatchObject({ outcome: 'launched' });
    expect((await due())[0]?.handledPostIds).toEqual([post]);
    // A person (member, admin, owner) cannot read the sweep's list: it is the system's own.
    for (const who of [o.owner, o.admin, o.member]) await expect(rt.query('ads.autoboost.due', {}, { actor: asUser(who), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    // Switched off, or with the kill switch on, nothing is due.
    await disable(o, o.admin);
    expect(await due()).toEqual([]);
    const made = await request(o, o.owner);
    await approve(o, o.admin, made.proposalId);
    expect(await due()).toHaveLength(1);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('UPDATE ludy_ads.ad_org_setting SET launches_blocked = true WHERE org_id = $1', [o.orgId]);
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    expect(await due()).toEqual([]);
  });

  it('records a refused plan once as a handled post with its reason, so it is not offered again, and a new approval makes it eligible again (#8201)', async () => {
    const o = await org();
    const ruleId = await enable(o);
    const post = randomUUID();
    // A traffic boost needs the post's own link: without one the plan rules refuse it.
    expect(await runOne(o, ruleId, post, { linkUrl: null })).toEqual({ outcome: 'skipped', reason: 'plan_refused' });
    const [refused] = await rows<{ outcome: string; refusal: string | null; launch_id: string | null; draft_id: string | null }>('SELECT outcome, refusal, launch_id, draft_id FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND post_id = $2', [o.orgId, post]);
    expect(refused).toEqual({ outcome: 'refused', refusal: 'link_needed', launch_id: null, draft_id: null });
    // Handled: the second run does not try again, and the sweep's list of handled posts holds it, so the candidate slot goes to a post that can be boosted.
    expect(await runOne(o, ruleId, post, { linkUrl: null })).toEqual({ outcome: 'skipped', reason: 'already_handled' });
    const due = await worker.query<AdsAutoboostDueRule[]>('ads.autoboost.due', {}, { actor: SYSTEM, orgId: o.orgId });
    expect(due[0]?.handledPostIds).toContain(post);
    // The rule's history says it, with the reason.
    expect((await stateOf(o, o.owner))[0]?.posts).toEqual([expect.objectContaining({ postId: post, outcome: 'refused', refusal: 'link_needed' })]);
    // A new approval of the rule releases the refusal: the post is eligible again, once per rule version, and the audit detail records the released post ids (#8427).
    const again = await request(o, o.owner, { monthlyCap: '2000000' });
    await approve(o, o.admin, again.proposalId);
    expect(await rows('SELECT 1 FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND post_id = $2', [o.orgId, post])).toHaveLength(0);
    const [enableAudit] = await rows<{ detail: { postsReleased: number; releasedCount: number; releasedPostIds: string[] } }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'ads.autoboost.enable' ORDER BY occurred_at DESC, id DESC LIMIT 1",
      [o.orgId],
    );
    expect(enableAudit?.detail).toMatchObject({ postsReleased: 1, releasedCount: 1, releasedPostIds: [post] });
    expect(await runOne(o, ruleId, post)).toMatchObject({ outcome: 'launched' });
  });

  it('caps releasedPostIds at 50 in ads.autoboost.enable audit detail while still releasing all inert rows (#8427)', async () => {
    const o = await org();
    const ruleId = await enable(o);
    const total = 55;
    const seeded: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const postId = randomUUID();
      seeded.push(postId);
      await rows(
        "INSERT INTO ludy_ads.ad_autoboost_post (org_id, rule_id, ad_account_id, post_id, outcome, refusal, amount, created_at) VALUES ($1, $2, $3, $4, 'refused', 'link_needed', 300000, pg_catalog.now() - make_interval(mins => $5))",
        [o.orgId, ruleId, o.accountId, postId, total - i],
      );
    }
    const again = await request(o, o.owner, { monthlyCap: '2000000' });
    await approve(o, o.admin, again.proposalId);
    expect(await rows('SELECT 1 FROM ludy_ads.ad_autoboost_post WHERE org_id = $1', [o.orgId])).toHaveLength(0);
    const [enableAudit] = await rows<{ detail: { postsReleased: number; releasedCount: number; releasedPostIds: string[] } }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'ads.autoboost.enable' ORDER BY occurred_at DESC, id DESC LIMIT 1",
      [o.orgId],
    );
    expect(enableAudit?.detail.postsReleased).toBe(total);
    expect(enableAudit?.detail.releasedCount).toBe(total);
    expect(enableAudit?.detail.releasedPostIds).toHaveLength(50);
    // Newest 50 refused posts come first (seeded[54] down to seeded[5]).
    expect(enableAudit?.detail.releasedPostIds).toEqual(seeded.slice(5).reverse());
  });

  it('scopes refusals per rule so a refusal under rule A does not block rule B, while still preventing cross-rule duplicate boosts (#8427)', async () => {
    const o = await org();
    const secondConnId = randomUUID();
    const secondAccountId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, 'Quảng cáo 2', $4)",
      [o.orgId, secondConnId, `act-${randomUUID().slice(0, 8)}`, o.owner],
    );
    await rows(
      "INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone) VALUES ($1, $2, $3, 'sandbox_ads', $4, 'Tài khoản 2', '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')",
      [o.orgId, secondAccountId, secondConnId, `act-${randomUUID().slice(0, 8)}`],
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
      await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = $1 AND id = $2', [o.orgId, secondAccountId]);
      await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });

    // Rule A (traffic, needs link) and Rule B (messages, needs no link) share the org and the same Facebook Page.
    const ruleA = await enable(o, { goal: 'traffic' });
    const reqB = await request(o, o.owner, { adAccountId: secondAccountId, goal: 'messages' });
    await approve(o, o.admin, reqB.proposalId);
    const [foundB] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, secondAccountId]);
    const ruleB = foundB?.id as string;

    const postNoLink = randomUUID();
    // Rule A refuses the linkless post; due() excludes it for Rule A alone, never for Rule B.
    expect(await runOne(o, ruleA, postNoLink, { linkUrl: null })).toEqual({ outcome: 'skipped', reason: 'plan_refused' });
    const due1 = await worker.query<AdsAutoboostDueRule[]>('ads.autoboost.due', {}, { actor: SYSTEM, orgId: o.orgId });
    expect(due1.find((r) => r.ruleId === ruleA)?.handledPostIds).toContain(postNoLink);
    expect(due1.find((r) => r.ruleId === ruleB)?.handledPostIds).not.toContain(postNoLink);

    // Rule B evaluates the same post and launches it without waiting for Rule A to be re-approved.
    expect(await runOne(o, ruleB, postNoLink, { linkUrl: null })).toMatchObject({ outcome: 'launched' });
    const rowsForPost = await rows<{ rule_id: string; outcome: string }>('SELECT rule_id, outcome FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND post_id = $2 ORDER BY outcome', [o.orgId, postNoLink]);
    expect(rowsForPost).toEqual([
      { rule_id: ruleB, outcome: 'launched' },
      { rule_id: ruleA, outcome: 'refused' },
    ]);

    // Re-approving Rule A releases only Rule A's refusal row (never Rule B's launch), and Rule A still skips the post because Rule B already launched it.
    const renewA = await request(o, o.owner, { goal: 'traffic', monthlyCap: '2000000' });
    await approve(o, o.admin, renewA.proposalId);
    expect(await rows<{ rule_id: string; outcome: string }>('SELECT rule_id, outcome FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND post_id = $2', [o.orgId, postNoLink])).toEqual([
      { rule_id: ruleB, outcome: 'launched' },
    ]);
    const due2 = await worker.query<AdsAutoboostDueRule[]>('ads.autoboost.due', {}, { actor: SYSTEM, orgId: o.orgId });
    expect(due2.find((r) => r.ruleId === ruleA)?.handledPostIds).toContain(postNoLink);
    expect(await runOne(o, ruleA, postNoLink)).toEqual({ outcome: 'skipped', reason: 'already_handled' });

    // Cross-rule active protection: a post launched under Rule A cannot be launched again under Rule B, and raw SQL cannot insert a second non-refused row for the same post.
    const postWithLink = randomUUID();
    expect(await runOne(o, ruleA, postWithLink)).toMatchObject({ outcome: 'launched' });
    expect(await runOne(o, ruleB, postWithLink)).toEqual({ outcome: 'skipped', reason: 'already_handled' });
    await expect(
      rows(
        "INSERT INTO ludy_ads.ad_autoboost_post (org_id, rule_id, ad_account_id, post_id, outcome, amount) VALUES ($1, $2, $3, $4, 'needs_approval', 300000)",
        [o.orgId, ruleB, secondAccountId, postWithLink],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('does not record a refusal that is the account’s and not the post’s: a cap too low stops the rule’s pass and the next run asks again (#8201)', async () => {
    const o = await org();
    const ruleId = await enable(o);
    const post = randomUUID();
    // The org's daily cap is below one boost's daily budget: every plan is refused for the cap, whatever the post.
    await rows("UPDATE ludy_ads.ad_spend_cap SET amount = '50000' WHERE org_id = $1 AND period = 'daily'", [o.orgId]);
    expect(await runOne(o, ruleId, post)).toEqual({ outcome: 'skipped', reason: 'account_cap' });
    expect(await rows('SELECT 1 FROM ludy_ads.ad_autoboost_post WHERE org_id = $1', [o.orgId])).toHaveLength(0);
    // The owner raises the cap: the same post goes out, with no new approval of the rule.
    await rows("UPDATE ludy_ads.ad_spend_cap SET amount = '1000000' WHERE org_id = $1 AND period = 'daily'", [o.orgId]);
    expect(await runOne(o, ruleId, post)).toMatchObject({ outcome: 'launched' });
  });

  it('a re-approval releases the posts whose queued launches it cancelled, and so does an approval after a switch-off, so they are boosted again (#8201)', async () => {
    const o = await org();
    const ruleId = await enable(o);
    const [a, b] = [randomUUID(), randomUUID()];
    expect(await runOne(o, ruleId, a)).toMatchObject({ outcome: 'launched' });
    // The owner raises the cap: the new approval cancels the queued launch, and its post must not stay handled.
    const raised = await request(o, o.owner, { monthlyCap: '2000000' });
    await approve(o, o.admin, raised.proposalId);
    expect((await launchesOf(o)).map((l) => l.state)).toEqual(['cancelled']);
    expect(await rows('SELECT 1 FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND post_id = $2', [o.orgId, a])).toHaveLength(0);
    expect(await runOne(o, ruleId, a)).toMatchObject({ outcome: 'launched' });
    // A switch-off cancels the queued launch of the second post and leaves its row; the next approval releases it as well.
    expect(await runOne(o, ruleId, b)).toMatchObject({ outcome: 'launched' });
    expect(await disable(o, o.owner)).toMatchObject({ launchesCancelled: 2 });
    const back = await request(o, o.owner, { monthlyCap: '3000000' });
    await approve(o, o.admin, back.proposalId);
    expect(await rows('SELECT 1 FROM ludy_ads.ad_autoboost_post WHERE org_id = $1', [o.orgId])).toHaveLength(0);
    expect(await runOne(o, ruleId, b)).toMatchObject({ outcome: 'launched' });
  });

  it('releases nothing unless this very transaction approved the rule again, by the caller, and then only that rule’s inert rows (#8201)', async () => {
    const o = await org();
    const ruleId = await enable(o);
    // One live queued launch (never released) and one refused row (the inert one).
    expect(await runOne(o, ruleId, randomUUID())).toMatchObject({ outcome: 'launched' });
    await rows(
      "INSERT INTO ludy_ads.ad_autoboost_post (org_id, rule_id, ad_account_id, post_id, outcome, refusal, amount) VALUES ($1, $2, $3, $4, 'refused', 'link_needed', 1)",
      [o.orgId, ruleId, o.accountId, randomUUID()],
    );
    const key = process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '';
    type Who = 'nobody' | 'system' | string;
    // Calls the definer in a transaction that is rolled back; `freshBy` makes that transaction the one that approved the rule (the rule's own guard is off for the test only, as its stamp is the Runtime's).
    const release = (who: Who, over: { freshBy?: string; rule?: string } = {}) =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          if (over.freshBy) {
            await c.query('ALTER TABLE ludy_ads.ad_autoboost_rule DISABLE TRIGGER autoboost_rule_guard');
            await c.query('UPDATE ludy_ads.ad_autoboost_rule SET approved_by = $3, approved_at = pg_catalog.clock_timestamp() WHERE org_id = $1 AND id = $2', [o.orgId, ruleId, over.freshBy]);
          }
          if (who === 'system') await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
          else if (who !== 'nobody') {
            const token = mintContextToken(key, { userId: who, orgId: o.orgId, sessionId: null, aal: 'aal1', mfaAt: null });
            await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, token]);
          }
          const { rows: got } = await c.query<{ n: number }>('SELECT ludy_ads.autoboost_release_posts($1::uuid) AS n', [over.rule ?? ruleId]);
          const { rows: left } = await c.query<{ outcome: string }>('SELECT outcome FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 ORDER BY outcome', [o.orgId]);
          return { n: got[0]?.n, left: left.map((r) => r.outcome) };
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      });
    const untouched = { n: 0, left: ['launched', 'refused'] };
    // No sealed context, a system actor, or an approval from an earlier transaction (the one that enabled the rule): nothing.
    expect(await release('nobody')).toEqual(untouched);
    expect(await release('system', { freshBy: o.admin })).toEqual(untouched);
    expect(await release(o.admin)).toEqual(untouched);
    // This transaction approved it, but another person is the caller: nothing.
    expect(await release(o.owner, { freshBy: o.admin })).toEqual(untouched);
    // This transaction approved it, by the caller, but for another rule's id: nothing.
    expect(await release(o.admin, { freshBy: o.admin, rule: randomUUID() })).toEqual(untouched);
    // The right person in the approving transaction: the refused row goes and the live launch's row stays.
    expect(await release(o.admin, { freshBy: o.admin })).toEqual({ n: 1, left: ['launched'] });
    // Who is granted EXECUTE directly: the tenant role alone (not PUBLIC, not the app or worker login). The app login reaches it only through the tenant role it inherits, and with no sealed context it does nothing.
    for (const sig of ['ludy_ads.autoboost_release_posts(uuid)', 'ludy_ads.autoboost_release_posts_detail(uuid)']) {
      const direct = await rows<{ grantee: string }>(
        `SELECT DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee
         FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
         WHERE p.oid = $1::regprocedure AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner`,
        [sig],
      );
      expect(direct, sig).toEqual([{ grantee: 'ludy_tenant' }]);
    }
    expect((await pool.query<{ n: number }>('SELECT ludy_ads.autoboost_release_posts($1::uuid) AS n', [ruleId])).rows).toEqual([{ n: 0 }]);
    expect((await pool.query<{ released_count: number; released_post_ids: string[] }>('SELECT released_count, released_post_ids FROM ludy_ads.autoboost_release_posts_detail($1::uuid)', [ruleId])).rows).toEqual([
      { released_count: 0, released_post_ids: [] },
    ]);
  });

  it('enforces the caller legal-entity scope on autoboost_release_posts and autoboost_release_posts_detail via enter_context and scoped role_assignment (#8427)', async () => {
    const o = await org();
    const ruleId = await enable(o);
    const refusedPost = randomUUID();
    await rows(
      "INSERT INTO ludy_ads.ad_autoboost_post (org_id, rule_id, ad_account_id, post_id, outcome, refusal, amount) VALUES ($1, $2, $3, $4, 'refused', 'link_needed', 300000)",
      [o.orgId, ruleId, o.accountId, refusedPost],
    );
    const [ruleEntityRow] = await rows<{ legal_entity_id: string }>('SELECT legal_entity_id FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1 AND id = $2', [o.orgId, ruleId]);
    const ruleEntity = ruleEntityRow?.legal_entity_id as string;
    const [otherEntityRow] = await rows<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh khác', 'branch', $2) RETURNING id", [o.orgId, o.owner]);
    const otherEntity = otherEntityRow?.id as string;
    const [scopedOther, scopedRule] = [await person('scoped-other'), await person('scoped-rule')];
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')", [o.orgId, scopedOther, scopedRule]);
    await rows(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $5), ($1, $4, 'external_accountant', $6, $5)",
      [o.orgId, scopedOther, otherEntity, scopedRule, o.owner, ruleEntity],
    );

    const callScoped = (who: string, mode: 'count' | 'detail') =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('ALTER TABLE ludy_ads.ad_autoboost_rule DISABLE TRIGGER autoboost_rule_guard');
          await c.query('UPDATE ludy_ads.ad_autoboost_rule SET approved_by = $3, approved_at = pg_catalog.clock_timestamp() WHERE org_id = $1 AND id = $2', [o.orgId, ruleId, who]);
          await c.query('SELECT ludy_kernel.enter_context($1::uuid, $2::uuid)', [who, o.orgId]);
          const { rows: scopeRows } = await c.query<{ scope: string[] }>('SELECT ludy_kernel.ctx_le_scope()::text[] AS scope');
          if (mode === 'count') {
            const { rows: got } = await c.query<{ n: number }>('SELECT ludy_ads.autoboost_release_posts($1::uuid) AS n', [ruleId]);
            const { rows: left } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND rule_id = $2', [o.orgId, ruleId]);
            return { scope: scopeRows[0]?.scope, count: got[0]?.n, postIds: null as string[] | null, left: left[0]?.n };
          }
          const { rows: got } = await c.query<{ released_count: number; released_post_ids: string[] }>('SELECT released_count, released_post_ids FROM ludy_ads.autoboost_release_posts_detail($1::uuid)', [ruleId]);
          const { rows: left } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_ads.ad_autoboost_post WHERE org_id = $1 AND rule_id = $2', [o.orgId, ruleId]);
          return { scope: scopeRows[0]?.scope, count: got[0]?.released_count, postIds: got[0]?.released_post_ids, left: left[0]?.n };
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      });

    // Member scoped to another legal entity: scope is [otherEntity], releases 0 rows on both functions.
    expect(await callScoped(scopedOther, 'count')).toEqual({ scope: [otherEntity], count: 0, postIds: null, left: 1 });
    expect(await callScoped(scopedOther, 'detail')).toEqual({ scope: [otherEntity], count: 0, postIds: [], left: 1 });
    // Member scoped to the rule's legal entity: scope is [ruleEntity], releases the refused row on both functions.
    expect(await callScoped(scopedRule, 'count')).toEqual({ scope: [ruleEntity], count: 1, postIds: null, left: 0 });
    expect(await callScoped(scopedRule, 'detail')).toEqual({ scope: [ruleEntity], count: 1, postIds: [refusedPost], left: 0 });
  });

  it('stops at the kill switch, at blocked launches and at an expired approval, and an approval is renewed by approving the same rule again', async () => {
    const o = await org();
    const ruleId = await enable(o);
    // The kill switch of the org (or of the ads module) stops the run at the database.
    const [kill] = await rows<{ id: string }>("INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'module', 'ads', 'test', $2) RETURNING id", [o.orgId, o.owner]);
    expect(await runOne(o, ruleId, randomUUID())).toEqual({ outcome: 'skipped', reason: 'rule_off' });
    await rows('UPDATE ludy_kernel.kill_switch SET released_by = $3, released_at = pg_catalog.now() WHERE org_id = $1 AND id = $2', [o.orgId, kill?.id, o.owner]);
    expect(await runOne(o, ruleId, randomUUID())).toMatchObject({ outcome: 'launched' });
    // Launches blocked by the org's switch (ads.pause_all).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('UPDATE ludy_ads.ad_org_setting SET launches_blocked = true WHERE org_id = $1', [o.orgId]);
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    expect(await runOne(o, ruleId, randomUUID())).toEqual({ outcome: 'skipped', reason: 'switches_off' });
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('UPDATE ludy_ads.ad_org_setting SET launches_blocked = false WHERE org_id = $1', [o.orgId]);
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    // An approval lapses after 90 days: run past it and nothing is queued.
    await rows("UPDATE ludy_ads.ad_autoboost_rule SET expires_at = pg_catalog.now() - interval '1 minute' WHERE org_id = $1", [o.orgId]);
    expect(await runOne(o, ruleId, randomUUID())).toEqual({ outcome: 'skipped', reason: 'rule_off' });
    // It says so where the switch is: not enabled, lapsed.
    expect((await stateOf(o, o.owner))[0]).toMatchObject({ enabled: false, lapsed: true });
    // The same rule approved again renews it (the request is allowed once the approval has lapsed).
    const again = await request(o, o.owner);
    await approve(o, o.admin, again.proposalId);
    const [renewed] = await rows<{ live: boolean }>('SELECT expires_at > pg_catalog.now() AS live FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1', [o.orgId]);
    expect(renewed?.live).toBe(true);
    expect(await runOne(o, ruleId, randomUUID())).toMatchObject({ outcome: 'launched' });
    // While it is live and unchanged there is nothing to ask for.
    await expect(request(o, o.owner)).rejects.toMatchObject({ code: 'ADS_AUTOBOOST_UNCHANGED' });
  });

  it('never launches words the AI reworded: the boost is saved as the AI’s draft and waits for a person, whatever room the cap has', async () => {
    const o = await org();
    const ruleId = await enable(o);
    const post = randomUUID();
    expect(await runOne(o, ruleId, post, { aiWorded: true })).toMatchObject({ outcome: 'needs_approval', amount: '300000' });
    expect(await launchesOf(o)).toHaveLength(0);
    const [draft] = await rows<{ status: string; origin: string; ai_fields: string[] }>('SELECT status, origin, ai_fields FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [o.orgId, post]);
    expect(draft).toEqual({ status: 'draft', origin: 'ai', ai_fields: ['variants'] });
  });

  it('refuses in the database a launch whose draft the AI worded, even when the application would let it through', async () => {
    const o = await org();
    const ruleId = await enable(o);
    const post = randomUUID();
    expect(await runOne(o, ruleId, post)).toMatchObject({ outcome: 'launched' });
    const [launch] = await launchesOf(o);
    const [draft] = await rows<{ id: string }>('SELECT id FROM ludy_ads.ad_campaign_draft WHERE org_id = $1 AND source_post_id = $2', [o.orgId, post]);
    const authorizes = async (aiWorded: boolean) =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
          if (aiWorded) {
            // The draft's own guard freezes an approved draft, so the test swaps the words with that one trigger off (rolled back below): the question is what the launch guard's judge says of such a draft.
            await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
            await c.query("UPDATE ludy_ads.ad_campaign_draft SET origin = 'ai', ai_fields = ARRAY['variants']::text[] WHERE org_id = $1 AND id = $2", [o.orgId, draft?.id]);
          }
          const { rows: got } = await c.query<{ o_proposal: string | null }>(
            'SELECT o_proposal FROM ludy_ads.autoboost_authorizes($1::uuid, $2::uuid, $3::uuid, $4, $5::numeric, $6::date, $7::date, $8::numeric, false)',
            [ruleId, draft?.id, o.accountId, 'VND', '100000', launch?.start_on, launch?.end_on, '300000'],
          );
          return got[0]?.o_proposal ?? null;
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      });
    // The human draft of the rule's own boost is authorized; the same draft worded by the AI is not.
    expect(await authorizes(false)).not.toBeNull();
    expect(await authorizes(true)).toBeNull();
  });

  it('counts a launch the way the ledger does: one stopped before its objects are paused still holds its days, so the room does not come back early', async () => {
    const o = await org();
    const ruleId = await enable(o);
    expect(await runOne(o, ruleId, randomUUID())).toMatchObject({ outcome: 'launched' });
    const start = tomorrow();
    const end = addDays(start, 2);
    const committed = () =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
          return (await c.query<{ n: string }>('SELECT ludy_ads.autoboost_committed($1::uuid, $2::date, $3::date)::text AS n', [ruleId, start, end])).rows[0]?.n;
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      });
    expect(await committed()).toBe('300000');
    // The owner stops it on its first day: its commitment is cut to that day, but until the platform confirms the pause the ledger holds it to the end of its flight.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_launch DISABLE TRIGGER launch_guard');
      await c.query("UPDATE ludy_ads.ad_launch SET state = 'stopped', step = 'stopped', started_at = pg_catalog.now(), finished_at = pg_catalog.now(), commit_until = start_on, stop_reason = 'switch_off' WHERE org_id = $1", [o.orgId]);
      await c.query('ALTER TABLE ludy_ads.ad_launch ENABLE ALWAYS TRIGGER launch_guard');
      await c.query('COMMIT');
    });
    expect(await committed()).toBe('300000');
  });

  it('follows its account to another legal entity: the cascade is never blocked by the rule or its post rows, and the rule stays readable and switchable there', async () => {
    const o = await org();
    const ruleId = await enable(o);
    expect(await runOne(o, ruleId, randomUUID())).toMatchObject({ outcome: 'launched' });
    const [entity] = await rows<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh quảng cáo', 'branch', $2) RETURNING id", [o.orgId, o.owner]);
    await rows('UPDATE ludy_ads.ad_account SET legal_entity_id = $3 WHERE org_id = $1 AND id = $2', [o.orgId, o.accountId, entity?.id]);
    const moved = await rows<{ r: string; p: string }>(
      `SELECT (SELECT legal_entity_id::text FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1) AS r, (SELECT legal_entity_id::text FROM ludy_ads.ad_autoboost_post WHERE org_id = $1) AS p`,
      [o.orgId],
    );
    expect(moved[0]).toEqual({ r: entity?.id, p: entity?.id });
    expect((await stateOf(o, o.owner))[0]).toMatchObject({ id: ruleId });
  });

  it('refuses a user who writes a launch for a rule that is on, whatever the role', async () => {
    const o = await org();
    const ruleId = await enable(o);
    for (const who of [o.owner, o.admin]) {
      await expect(
        admin(async (c) => {
          await c.query('BEGIN');
          try {
            const token = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', { userId: who, orgId: o.orgId, sessionId: null, aal: 'aal1', mfaAt: null });
            await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, token]);
            await c.query(
              `INSERT INTO ludy_ads.ad_launch (org_id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, currency, daily_budget, start_on, end_on, amount, created_by, autoboost_rule_id)
               VALUES ($1, $2, (SELECT legal_entity_id FROM ludy_ads.ad_account WHERE org_id = $1 AND id = $2), $3, $4, 'sha256:x', 'VND', '100000', $5::date, $5::date, '100000', $6, $7)`,
              [o.orgId, o.accountId, randomUUID(), randomUUID(), tomorrow(), who, ruleId],
            );
          } finally {
            await c.query('ROLLBACK').catch(() => undefined);
          }
        }),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('is refused by the database outside the approved paths: a rule written without its approval, a launch for a rule that is off, and the system alone runs a post', async () => {
    const o = await org();
    // No tenant statement writes a rule that is on without the approved execution of its own proposal, whatever role runs it.
    const contextual = async (statement: string, params: unknown[]) =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
          await c.query(statement, params);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      });
    await expect(
      contextual(
        `INSERT INTO ludy_ads.ad_autoboost_rule (org_id, ad_account_id, legal_entity_id, enabled, currency, monthly_cap, daily_budget, days, objective, audience, page_connection_id, threshold, within_days)
         VALUES ($1, $2, (SELECT legal_entity_id FROM ludy_ads.ad_account WHERE org_id = $1 AND id = $2), true, 'VND', '1000000', '100000', 3, 'traffic', 'vn_all', $3, '2', 7)`,
        [o.orgId, o.accountId, o.pageId],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // A user (and so a member or an agent acting as one) cannot run a post; only the system.
    await expect(rt.execute('ads.autoboost.run_one', { ruleId: randomUUID(), postId: randomUUID(), creative: COPY, linkUrl: LINK }, { actor: asMfa(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    // A launch that names a rule, with no standing approval behind it, is refused at the ledger.
    const ruleId = await enable(o);
    await disable(o, o.owner);
    await expect(
      contextual(
        `INSERT INTO ludy_ads.ad_launch (org_id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, currency, daily_budget, start_on, end_on, amount, created_by, autoboost_rule_id)
         VALUES ($1, $2, (SELECT legal_entity_id FROM ludy_ads.ad_account WHERE org_id = $1 AND id = $2), $3, $4, 'sha256:x', 'VND', '100000', $5::date, $5::date, '100000', $6, $7)`,
        [o.orgId, o.accountId, randomUUID(), randomUUID(), tomorrow(), o.owner, ruleId],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('fans out one stately pg-boss job per org with org-scoped singletonKey coalescing (#6832)', async () => {
    const u = new URL(adminUrl);
    u.username = 'ludy_worker';
    u.password = 'test-worker-pw';
    const boss = new PgBoss({ connectionString: u.toString(), schema: JOB_SCHEMA, migrate: false, createSchema: false, supervise: false, schedule: false });
    boss.on('error', () => {});
    await boss.start();
    try {
      const orgA = randomUUID();
      const orgB = randomUUID();
      const orgC = randomUUID();
      // First sweep enqueues orgA and orgB once each (deduping repeated orgA in the same sweep).
      expect(await enqueueAdsAutoboostOrgs(boss, [orgA, orgB, orgA])).toBe(2);
      // An overlapping sweep coalesces orgA (already queued) while still enqueueing orgC.
      expect(await enqueueAdsAutoboostOrgs(boss, [orgA, orgC])).toBe(1);
      const queued = await rows<{ singleton_key: string; data: { orgId: string } }>(
        `SELECT singleton_key, data FROM ${JOB_SCHEMA}.job WHERE name = $1 AND state = 'created' ORDER BY singleton_key`,
        [QUEUES.adsAutoboost],
      );
      expect(queued).toEqual(
        [orgA, orgB, orgC]
          .map((orgId) => ({ singleton_key: jobKey(orgId, QUEUES.adsAutoboost, 'sweep'), data: { orgId } }))
          .sort((a, b) => a.singleton_key.localeCompare(b.singleton_key)),
      );
    } finally {
      await boss.stop({ graceful: false });
    }
  });
});
