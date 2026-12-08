// SPDX-License-Identifier: AGPL-3.0-only
// Where a launch of the automatic Boost may come from (ads W6, issues #6511, #6539 and #6910; the rule is ludy_ads.ad_autoboost_rule, the judge is ludy_ads.autoboost_authorizes and the
// ledger's launch_guard asks it): a launch row that names a rule is born only inside the system's run of that rule, and only as the rule's own boost. Each condition is a test here,
// against a real PostgreSQL, in SQL where the claim is about the database and not about a command:
//   1. a person (an owner, an admin, a member) and an agent writing a launch row that names a rule that is on are refused, whatever the values, with the rule's standing approval intact;
//   2. the judge answers a launch of the system's own run of the rule and nothing else: the rule's draft, account, currency, daily budget and days, an amount that is exactly the budget
//      times the days, a flight that starts today or tomorrow in the account's zone;
//   3. it answers nothing for another draft (one of another post that the rule never dealt with, one of another rule, one that does not exist), for a different amount, daily budget or
//      number of days, for a start after tomorrow, for another currency or account, and for a rule that is switched off;
//   4. the ledger accepts the system's own launch row for the rule's boost (positive control) and refuses every deviation (draft, amount, daily budget alone or with amount, days, currency,
//      start window) with ADS_LAUNCH_FORBIDDEN;
//   5. it refuses an AI-worded draft (origin 'ai' or ai_fields set), a post outcome other than 'launched', a launch one unit above the rule's monthly cap (while the cap itself passes),
//      an engaged org or ads kill switch, writing switched off for the account or the org, a demoted or removed approver, an expired rule approval, and a rule-hash mismatch.
// Keep this directory self-contained: import code under test, not fixtures from outside it. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and
// drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsAutoboostRule, AdsAutoboostRun } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { adsCommands, adsManifest, adsQueries } from '@ludy/mod-ads';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { enterUser } from './fixtures/context-token.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const ZONE = 'Asia/Ho_Chi_Minh';
const SYSTEM = { type: 'system' as const, component: 'ads' };
const COPY = { headline: 'Giảm 20% cuối tuần', primaryText: 'Ghé quán hôm nay để nhận ưu đãi.' };
const LINK = 'https://example.com/khuyen-mai';
const PLAN_HASH = `sha256:${'0'.repeat(64)}`;

const suite = ADMIN ? describe : describe.skip;

interface Org {
  orgId: string;
  owner: string;
  admin: string;
  member: string;
  accountId: string;
  pageId: string;
}

// A rule the system ran for one post: its ids and what its launch row held.
interface Run {
  ruleId: string;
  proposalId: string;
  draftId: string;
  accountId: string;
  daily: string;
  amount: string;
  start: string;
  end: string;
}

interface SeedOpts {
  shift?: number;
  origin?: 'human' | 'ai';
  aiFields?: string[];
  outcome?: 'launched' | 'needs_approval';
}

suite('where a launch of the automatic Boost may come from (#6511, #6539)', () => {
  const dbName = `ludy_test_adsautoboostlaunch_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ ...asUser(userId), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const admin = <T>(fn: (c: pg.Client) => Promise<T>) => withClient(adminUrl, fn);
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const person = async (name: string) => (await upsertIdentity(createDb(appPool), { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@autoboost-launch.test`, name: null })) as string;

  // An ad account (VND, Ho Chi Minh time) of the org turned on for writing; the switches are seeded as the table's owner with their guard off, because they belong to their own
  // commands and this file is about the launch.
  async function addAccount(orgId: string, owner: string): Promise<string> {
    const connectionId = randomUUID();
    const accountId = randomUUID();
    await rows("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, 'Quảng cáo thử', $4)", [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, owner]);
    await rows(
      "INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone) VALUES ($1, $2, $3, 'sandbox_ads', $4, 'Tài khoản thử', '2025-10-01', 'VND', $5)",
      [orgId, accountId, connectionId, `act-${randomUUID().slice(0, 8)}`, ZONE],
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

  // An org with an owner, an admin and a member, writing on for ads, one account and one active Facebook Page, and a spend cap in force (no cap, no launch).
  async function org(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const [adm, member] = [await person('admin'), await person('member')];
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [orgId, adm, member]);
    const pageId = randomUUID();
    await rows("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'facebook_page', $3, 'Trang thử', $4)", [orgId, pageId, String(100_000_000 + Math.floor(Math.random() * 899_999_999)), owner]);
    await rows("INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by) VALUES ($1, $2, 'org', 'daily', '1000000', 'VND', $4), ($1, $3, 'org', 'monthly', '50000000', 'VND', $4)", [orgId, randomUUID(), randomUUID(), owner]);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false)', [orgId]);
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    const accountId = await addAccount(orgId, owner);
    return { orgId, owner, admin: adm, member, accountId, pageId };
  }

  const rule = (o: Org, accountId: string): AdsAutoboostRule => ({
    adAccountId: accountId,
    goal: 'traffic',
    audience: 'vn_all',
    pageConnectionId: o.pageId,
    currency: 'VND',
    monthlyCap: '5000000',
    dailyBudget: '100000',
    days: 3,
    threshold: '2',
    withinDays: 7,
  });
  // The whole of turning a rule on (the owner asks, an admin approves behind a second factor) and of the system's run of one post of it: the rule's launch is queued.
  async function runOf(o: Org, accountId: string, overrides?: Partial<AdsAutoboostRule>): Promise<Run> {
    const cfg = { ...rule(o, accountId), ...overrides };
    const made = await rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'ads.autoboost.enable', input: cfg }, { actor: asMfa(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.approve', { id: made.proposalId, revision: 1 }, { actor: asMfa(o.admin), orgId: o.orgId });
    const [found] = await rows<{ id: string; proposal_id: string }>('SELECT id, proposal_id FROM ludy_ads.ad_autoboost_rule WHERE org_id = $1 AND ad_account_id = $2', [o.orgId, accountId]);
    const ruleId = found?.id as string;
    const proposalId = found?.proposal_id as string;
    const amount = (BigInt(cfg.dailyBudget) * BigInt(cfg.days)).toString();
    const done = await worker.execute<AdsAutoboostRun>('ads.autoboost.run_one', { ruleId, postId: randomUUID(), creative: COPY, linkUrl: LINK }, { actor: SYSTEM, orgId: o.orgId });
    expect(done).toMatchObject({ outcome: 'launched', amount, currency: cfg.currency });
    const [launch] = await rows<{ draft_id: string; start_on: string; end_on: string }>('SELECT draft_id, start_on::text, end_on::text FROM ludy_ads.ad_launch WHERE org_id = $1 AND autoboost_rule_id = $2', [o.orgId, ruleId]);
    return { ruleId, proposalId, draftId: launch?.draft_id as string, accountId, daily: cfg.dailyBudget, amount, start: launch?.start_on as string, end: launch?.end_on as string };
  }

  // The judge, asked as the table's owner inside the system's context of the org (the function is the definer's: no login can call it).
  interface Ask {
    rule: string;
    draft: string;
    account: string;
    currency: string;
    daily: string;
    start: string;
    end: string;
    amount: string;
  }
  async function judged(o: Org, ask: Ask, checkCap = false): Promise<boolean> {
    return admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
        const { rows: out } = await c.query<{ ok: boolean }>(
          'SELECT o_proposal IS NOT NULL AS ok FROM ludy_ads.autoboost_authorizes($1::uuid, $2::uuid, $3::uuid, $4::text, $5::numeric, $6::date, $7::date, $8::numeric, $9::boolean)',
          [ask.rule, ask.draft, ask.account, ask.currency, ask.daily, ask.start, ask.end, ask.amount, checkCap],
        );
        return out[0]?.ok === true;
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    });
  }
  const own = (r: Run): Ask => ({ rule: r.ruleId, draft: r.draftId, account: r.accountId, currency: 'VND', daily: r.daily, start: r.start, end: r.end, amount: r.amount });
  const addDays = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

  // A second post the rule dealt with, with an approved draft of the rule's own proposal and amount (seeded as the table's owner with campaign_draft_guard disabled, matching switch_guard
  // above). With default options it has no launch row yet and satisfies every table constraint and launch_guard check (the positive control); overriding a single option isolates that condition.
  async function seededBoost(o: Org, r: Run, opts: SeedOpts = {}): Promise<Ask> {
    const shift = opts.shift ?? 0;
    const draft = randomUUID();
    const start = addDays(r.start, shift);
    const end = addDays(r.end, shift);
    const post = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft DISABLE TRIGGER campaign_draft_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, status, page_connection_id, daily_budget, start_on, end_on, source_post_id, origin, ai_fields, max_spend, proposal_id, approved_at, created_by)
           VALUES ($1, $2, $3, 'Của bài đến sau', 'traffic', 'approved', $4, $5::numeric, $6::date, $7::date, $8, $9, $10::text[], $11::numeric, $12, pg_catalog.now(), $13)`,
          [o.orgId, draft, r.accountId, o.pageId, r.daily, start, end, post, opts.origin ?? 'human', opts.aiFields ?? [], r.amount, r.proposalId, o.owner],
        );
        await c.query('ALTER TABLE ludy_ads.ad_campaign_draft ENABLE ALWAYS TRIGGER campaign_draft_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    });
    await rows(
      'INSERT INTO ludy_ads.ad_autoboost_post (org_id, rule_id, ad_account_id, post_id, outcome, draft_id, amount) VALUES ($1, $2, $3, $4, $5, $6, $7::numeric)',
      [o.orgId, r.ruleId, r.accountId, post, opts.outcome ?? 'launched', draft, r.amount],
    );
    return { ...own(r), draft, start, end };
  }
  const shifted = (o: Org, r: Run, shift: number) => seededBoost(o, r, { shift });

  // The launch row a caller writes that names a rule, as the statement the system's run makes; rolled back, so the refusal (or acceptance) is what is read.
  const launchInsert = (o: Org, a: Ask, createdBy: string): [string, unknown[]] => [
    `INSERT INTO ludy_ads.ad_launch (org_id, ad_account_id, legal_entity_id, draft_id, proposal_id, plan_hash, currency, daily_budget, start_on, end_on, amount, created_by, autoboost_rule_id)
     VALUES ($1, $2, (SELECT legal_entity_id FROM ludy_ads.ad_account WHERE org_id = $1 AND id = $2), $3, $4, $5, $6, $7::numeric, $8::date, $9::date, $10::numeric, $11, $12)`,
    [o.orgId, a.account, a.draft, randomUUID(), PLAN_HASH, a.currency, a.daily, a.start, a.end, a.amount, createdBy, a.rule],
  ];
  async function writtenAsUser(o: Org, who: string, a: Ask): Promise<void> {
    await withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await enterUser(c, who, o.orgId);
        await c.query(...launchInsert(o, a, who));
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    });
  }
  async function writtenAsSystem(o: Org, a: Ask): Promise<void> {
    await withClient(workerUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
        await c.query(...launchInsert(o, a, o.owner));
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    });
  }
  async function writtenAsAgent(o: Org, agentId: string, runId: string, a: Ask): Promise<void> {
    await withClient(workerUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [o.orgId, agentId, runId]);
        await c.query(...launchInsert(o, a, o.owner));
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const loginUrl = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    appUrl = loginUrl('ludy_app', 'test-app-pw');
    workerUrl = loginUrl('ludy_worker', 'test-worker-pw');
    appPool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl, max: 4 }, dbIds);
    // Finance is registered too: the agent of the case below is installed from a finance template, which needs its module on.
    const registered = { commands: [...kernelCommands, ...adsCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries, ...financeQueries] };
    const manifests = [...TEST_MANIFESTS, adsManifest.tables];
    rt = new Runtime(createDb(appPool), { manifests, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests }).register(registered);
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

  it('answers the system’s own run of the rule, to the cent, and nothing that differs from it', async () => {
    const o = await org();
    const r = await runOf(o, o.accountId);
    // The rule's own boost: its draft, account, currency, daily budget, three days and the amount that is exactly their product, starting tomorrow.
    expect(await judged(o, own(r))).toBe(true);
    // A different amount (one unit more or less, or a budget times days that does not add up), daily budget or number of days.
    for (const amount of ['300001', '299999', '600000', '100000']) expect(await judged(o, { ...own(r), amount })).toBe(false);
    for (const daily of ['100001', '99999', '200000']) expect(await judged(o, { ...own(r), daily })).toBe(false);
    for (const end of [addDays(r.end, 1), addDays(r.end, -1), r.start]) expect(await judged(o, { ...own(r), end })).toBe(false);
    // A start after tomorrow (the same three days, two days later): spend could fall in a month the cap was not computed for. The draft is the rule's own for that start (a launched post of the
    // rule, every other value the rule's), so the start window alone refuses it; the same draft starting tomorrow is the control that the judge answers.
    expect(await judged(o, await shifted(o, r, 0))).toBe(true);
    expect(await judged(o, await shifted(o, r, 2))).toBe(false);
    // And a start in the past (the draft of that start is just as much the rule's).
    expect(await judged(o, await shifted(o, r, -3))).toBe(false);
    // Another currency or another account.
    expect(await judged(o, { ...own(r), currency: 'USD' })).toBe(false);
    expect(await judged(o, { ...own(r), account: randomUUID() })).toBe(false);
  });

  it('answers nothing for a draft that is not the rule’s: one that does not exist, one of a post the rule never dealt with, one of another rule', async () => {
    const o = await org();
    const r = await runOf(o, o.accountId);
    expect(await judged(o, { ...own(r), draft: randomUUID() })).toBe(false);
    // A draft with every value of the rule's boost, written for a post the rule never dealt with: nothing ties it to the rule's own run.
    const stranger = randomUUID();
    await rows(
      `INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, page_connection_id, daily_budget, start_on, end_on, source_post_id, origin, created_by)
       VALUES ($1, $2, $3, 'Của bài khác', 'traffic', $4, '100000', $5::date, $6::date, $7, 'human', $8)`,
      [o.orgId, stranger, o.accountId, o.pageId, r.start, r.end, randomUUID(), o.owner],
    );
    expect(await judged(o, { ...own(r), draft: stranger })).toBe(false);
    // The draft of another rule (another account of the org, its own approval and run) is not this rule's, though it is a genuine launched draft.
    const second = await addAccount(o.orgId, o.owner);
    const other = await runOf(o, second);
    expect(await judged(o, own(other))).toBe(true);
    expect(await judged(o, { ...own(r), draft: other.draftId })).toBe(false);
    expect(await judged(o, { ...own(other), draft: r.draftId })).toBe(false);
  });

  it('answers nothing once the rule is switched off, and nothing for a rule that does not exist', async () => {
    const o = await org();
    const r = await runOf(o, o.accountId);
    expect(await judged(o, own(r))).toBe(true);
    expect(await judged(o, { ...own(r), rule: randomUUID() })).toBe(false);
    await rt.execute('ads.autoboost.disable', { adAccountId: o.accountId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await judged(o, own(r))).toBe(false);
  });

  it('refuses a person and an agent who write a launch row naming a rule that is on, with the rule’s own values', async () => {
    const o = await org();
    const r = await runOf(o, o.accountId);
    for (const who of [o.owner, o.admin, o.member]) await expect(writtenAsUser(o, who, own(r))).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ADS_LAUNCH_FORBIDDEN') });
    // An agent of the org, in a live run, is not the system either: agent_write_guard fires first (alphabetically before launch_guard) and refuses the write with AGENT_FORBIDDEN.
    const installed = await rt.execute<{ agentId: string; positionId: string }>('kernel.agent.template.install', { templateKey: 'finance.chief_accountant', reportsTo: null }, { actor: asMfa(o.owner), orgId: o.orgId });
    await rt.execute('kernel.task.create', { title: 'Kiểm tra quy tắc đẩy bài', assigneePositionId: installed.positionId }, { actor: asUser(o.owner), orgId: o.orgId });
    const started = await worker.execute<{ runId: string | null }>('kernel.agent.run.start', { agentId: installed.agentId }, { actor: SYSTEM, orgId: o.orgId });
    expect(started.runId).toEqual(expect.any(String));
    await expect(writtenAsAgent(o, installed.agentId, started.runId as string, own(r))).rejects.toMatchObject({ code: '42501', message: 'AGENT_FORBIDDEN' });
    const [held] = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_ads.ad_launch WHERE org_id = $1', [o.orgId]);
    expect(held?.n).toBe('1');
  });

  it('accepts the system’s own launch row for the rule’s boost, and refuses at the ledger any deviation in draft, amount, daily budget, days, currency or start', async () => {
    const o = await org();
    const r = await runOf(o, o.accountId);
    const second = await addAccount(o.orgId, o.owner);
    const other = await runOf(o, second);
    // Positive control: a fresh approved draft of the rule's own boost is accepted by launch_guard and every table constraint, proving the refusals below come from the guard.
    const fresh = await seededBoost(o, r);
    await expect(writtenAsSystem(o, fresh), 'positive control: the rule’s own boost').resolves.toBeUndefined();
    const cases: Array<[string, Ask]> = [
      ['a draft that does not exist', { ...fresh, draft: randomUUID() }],
      ['the draft of another rule', { ...fresh, draft: other.draftId }],
      ['one unit more', { ...fresh, amount: '300001' }],
      ['one unit less', { ...fresh, amount: '299999' }],
      ['a daily-budget-only deviation above the rule', { ...fresh, daily: '100001' }],
      ['a daily-budget-only deviation below the rule', { ...fresh, daily: '99999' }],
      ['a larger daily budget with matching amount', { ...fresh, daily: '200000', amount: '600000' }],
      ['one day more', { ...fresh, end: addDays(r.end, 1), amount: '400000' }],
      ['one day less', { ...fresh, end: addDays(r.end, -1), amount: '200000' }],
      ['a start the draft does not have', { ...fresh, start: addDays(r.start, 2), end: addDays(r.end, 2) }],
      ['another currency', { ...fresh, currency: 'USD' }],
      // The draft of a launched post of the rule whose start is after tomorrow: only the start window refuses it.
      ['a start after tomorrow, with a draft of that start', await shifted(o, r, 2)],
    ];
    for (const [label, ask] of cases) {
      await expect(writtenAsSystem(o, ask), label).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ADS_LAUNCH_FORBIDDEN') });
    }
    // Nothing of the refused rows (nor the rolled-back positive control) was kept: the ledger holds the two runs' launches and no more.
    const [held] = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_ads.ad_launch WHERE org_id = $1', [o.orgId]);
    expect(held?.n).toBe('2');
  });

  it('refuses an AI-worded draft and a post outcome other than launched, at the judge and at the ledger', async () => {
    const o = await org();
    const r = await runOf(o, o.accountId);
    const control = await seededBoost(o, r);
    expect(await judged(o, control)).toBe(true);
    await expect(writtenAsSystem(o, control), 'positive control: human-worded launched post').resolves.toBeUndefined();

    const cases: Array<[string, Ask]> = [
      ['origin ai', await seededBoost(o, r, { origin: 'ai' })],
      ['ai_fields set on a human-origin draft', await seededBoost(o, r, { origin: 'human', aiFields: ['headline'] })],
      ['post outcome needs_approval', await seededBoost(o, r, { outcome: 'needs_approval' })],
    ];
    for (const [label, ask] of cases) {
      expect(await judged(o, ask), `judge: ${label}`).toBe(false);
      await expect(writtenAsSystem(o, ask), `ledger: ${label}`).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ADS_LAUNCH_FORBIDDEN') });
    }
  });

  it('enforces the rule’s monthly cap at the ledger: the cap itself passes, one unit above is refused', async () => {
    const o = await org();
    // A 1-day flight never straddles a month boundary, so committed + new falls in one calendar month on every day of the year.
    const rAtCap = await runOf(o, o.accountId, { days: 1, dailyBudget: '100000', monthlyCap: '200000' });
    const atCap = await seededBoost(o, rAtCap);
    expect(await judged(o, atCap, true)).toBe(true);
    await expect(writtenAsSystem(o, atCap), 'exact monthly cap (100000 + 100000 = 200000)').resolves.toBeUndefined();

    const second = await addAccount(o.orgId, o.owner);
    const rOverCap = await runOf(o, second, { days: 1, dailyBudget: '100000', monthlyCap: '199999' });
    const overByOne = await seededBoost(o, rOverCap);
    // Without the cap check, every other condition of the boost holds; with it (and at the ledger), one unit above the cap is refused.
    expect(await judged(o, overByOne, false)).toBe(true);
    expect(await judged(o, overByOne, true)).toBe(false);
    await expect(writtenAsSystem(o, overByOne), 'one unit above monthly cap (100000 + 100000 = 200000 > 199999)').rejects.toMatchObject({
      code: '42501',
      message: expect.stringContaining('ADS_LAUNCH_FORBIDDEN'),
    });
  });

  it('refuses when standing approval breaks: kill switch, switches off, demoted or removed approver, expired approval, or rule-hash mismatch', async () => {
    const o = await org();
    const r = await runOf(o, o.accountId);
    const fresh = await seededBoost(o, r);
    const assertAccepted = async (label: string) => {
      expect(await judged(o, fresh), `judge accepts (${label})`).toBe(true);
      await expect(writtenAsSystem(o, fresh), `ledger accepts (${label})`).resolves.toBeUndefined();
    };
    const assertRefusedBoth = async (label: string) => {
      expect(await judged(o, fresh), `judge refuses (${label})`).toBe(false);
      await expect(writtenAsSystem(o, fresh), `ledger refuses (${label})`).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ADS_LAUNCH_FORBIDDEN') });
    };
    await assertAccepted('initial control');

    // Kill switch of scope 'module' for 'ads', then of scope 'org' for '*'.
    for (const [scope, target] of [['module', 'ads'], ['org', '*']] as const) {
      const ksId = randomUUID();
      await rows('INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by) VALUES ($1, $2, $3, $4, $5, $6)', [o.orgId, ksId, scope, target, 'test', o.owner]);
      await assertRefusedBoth(`kill switch ${scope}:${target}`);
      await rows('UPDATE ludy_kernel.kill_switch SET released_at = pg_catalog.now(), released_by = $2 WHERE org_id = $1 AND id = $3', [o.orgId, o.owner, ksId]);
      await assertAccepted(`kill switch ${scope}:${target} released`);
    }

    // Writing switched off for the ad account (refused by both the judge and launch_guard).
    const setAccountWrite = async (on: boolean) => {
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query('UPDATE ludy_ads.ad_account SET write_enabled = $3 WHERE org_id = $1 AND id = $2', [o.orgId, o.accountId, on]);
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      });
    };
    await setAccountWrite(false);
    await assertRefusedBoth('account write_enabled = false');
    await setAccountWrite(true);
    await assertAccepted('account write_enabled restored');

    // Writing switched off for the org (checked by launch_guard on ad_org_setting).
    const setOrgWrite = async (on: boolean) => {
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
        await c.query('UPDATE ludy_ads.ad_org_setting SET write_enabled = $2 WHERE org_id = $1', [o.orgId, on]);
        await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      });
    };
    await setOrgWrite(false);
    await expect(writtenAsSystem(o, fresh), 'ledger refuses (org write_enabled = false)').rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ADS_LAUNCH_FORBIDDEN') });
    await setOrgWrite(true);
    await assertAccepted('org write_enabled restored');

    // Approver (o.admin) demoted to member, then removed from the org.
    await rows("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.admin]);
    await assertRefusedBoth('approver demoted to member');
    await rows('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, o.admin]);
    await assertRefusedBoth('approver removed');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [o.orgId, o.admin]);
    await assertAccepted('approver restored as admin');

    // Expired rule approval.
    await rows("UPDATE ludy_ads.ad_autoboost_rule SET expires_at = pg_catalog.now() - interval '1 second' WHERE org_id = $1 AND id = $2", [o.orgId, r.ruleId]);
    await assertRefusedBoth('expired rule approval');
    await rows("UPDATE ludy_ads.ad_autoboost_rule SET expires_at = pg_catalog.now() + interval '30 days' WHERE org_id = $1 AND id = $2", [o.orgId, r.ruleId]);
    await assertAccepted('rule expiry restored');

    // Rule-hash mismatch against the approved enable proposal.
    await rows(
      "UPDATE ludy_ads.ad_autoboost_rule SET rule_hash = 'sha256:' || CASE WHEN pg_catalog.substr(rule_hash, 8, 1) = '0' THEN '1' ELSE '0' END || pg_catalog.substr(rule_hash, 9) WHERE org_id = $1 AND id = $2",
      [o.orgId, r.ruleId],
    );
    await assertRefusedBoth('rule-hash mismatch');
  });
});
