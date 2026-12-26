// SPDX-License-Identifier: AGPL-3.0-only
// The brought-forward depreciation of the register against account 214 of the opening entry (#6792), on PostgreSQL 17: a reconciliation for the accountant, never a refusal. Per 214 account the register's total
// against the opening entry's net credit; the month close warns while they differ; an asset registered against an opening date that is no longer in force (the entry reversed and posted again) is flagged.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FixedAssetCreate, FixedAssetOpeningCheck, MonthClose } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('brought-forward depreciation against 214 of the opening entry (#6792)', () => {
  const dbName = `ludy_test_bf214_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@bf214.test`, name: null });

  interface Org {
    orgId: string;
    owner: string;
    member: string;
  }
  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  // An org with an owner who approves and a member who asks (P10, four-eyes), plus a second approver.
  async function newOrg(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const second = await person('admin');
    for (const [user, role] of [
      [member, 'member'],
      [second, 'admin'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
    return { orgId, owner, member };
  }

  const create = (o: Org, input: FixedAssetCreate) => rt.execute<{ assetId: string }>('finance.fixed_asset.create', input, { actor: asUser(o.member), orgId: o.orgId });
  const check = (o: Org) => rt.query<FixedAssetOpeningCheck | null>('finance.fixed_assets.opening_check', {}, { actor: asUser(o.member), orgId: o.orgId });
  const monthClose = (o: Org, month: string) => rt.query<MonthClose>('finance.month_close', { month }, { actor: asUser(o.member), orgId: o.orgId });
  const closeItem = async (o: Org, month: string) => (await monthClose(o, month)).items.find((i) => i.key === 'opening_depreciation');
  async function approve(o: Org, proposalId: string) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    return rt.execute('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });
  }
  async function ask(o: Org, command: string, input: unknown) {
    const { proposalId } = await rt.execute<{ proposalId: string }>('kernel.proposal.request', { command, input }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() });
    await approve(o, proposalId);
  }
  const row = (rowNo: number, accountCode: string, debit: string, credit: string) => ({ rowNo, accountCode, accountName: accountCode, debit, credit });
  // 211 at cost 180,000,000, 214 with the 48,000,000 depreciated before the books began, the rest (132,000,000) to equity.
  const postOpening = (o: Org, asOf: string) =>
    rt.execute<{ journalEntryId: string }>(
      'finance.opening_balance.post',
      { asOf, rows: [row(1, '2111', '180000000', ''), row(2, '2141', '', '48000000'), row(3, '4111', '', '132000000')] },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
  // Bought 2024-01 over 60 months: 24 months used by the opening date 2025-12-31, so the first month Ludy posts is 2026-01.
  const carried = (name: string, cost: string, amount: string): FixedAssetCreate => ({
    kind: 'fixed_asset',
    name,
    cost,
    assetAccount: '2111',
    accumulatedAccount: '2141',
    expenseAccount: '6422',
    startMonth: '2024-01',
    months: 60,
    broughtForward: { amount, months: 24 },
  });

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  describe('a register that matches, then drifts', () => {
    let o: Org;
    let second = '';

    beforeAll(async () => {
      o = await newOrg();
    });

    it('has nothing to check, and no month-close row, while no asset carries a brought-forward amount', async () => {
      expect(await check(o)).toBeNull();
      expect(await closeItem(o, '2026-01')).toBeUndefined();
    });

    it('reports a matching register as nothing open, with the account row and a done month-close row', async () => {
      await postOpening(o, '2025-12-31');
      await create(o, carried('Máy cắt CNC', '120000000', '48000000'));
      expect(await check(o)).toEqual({
        openingDate: '2025-12-31',
        accounts: [{ account: '2141', registered: '48000000', opening: '48000000', difference: '0' }],
        differences: [],
        moved: [],
        open: 0,
      });
      expect(await closeItem(o, '2026-01')).toEqual({ key: 'opening_depreciation', count: 0, period: null });
    });

    it('does not refuse an asset that makes the register state more than the entry: it shows the difference and the month close warns', async () => {
      second = (await create(o, carried('Máy tiện', '60000000', '10000000'))).assetId;
      expect(second).not.toBe('');
      const view = await check(o);
      expect(view).toMatchObject({
        openingDate: '2025-12-31',
        accounts: [{ account: '2141', registered: '58000000', opening: '48000000', difference: '10000000' }],
        differences: [{ code: 'fixed_asset.bf_214_mismatch', account: '2141', registered: '58000000', opening: '48000000', difference: '10000000' }],
        moved: [],
        open: 1,
      });
      expect(await closeItem(o, '2026-01')).toEqual({ key: 'opening_depreciation', count: 1, period: null });
      expect(await closeItem(o, '2026-02')).toEqual({ key: 'opening_depreciation', count: 1, period: null });
    });

    it('still counts an asset that was stopped after the opening date: it was in 214 at that date', async () => {
      await ask(o, 'finance.depreciation.record', { month: '2026-01' });
      await rt.execute('finance.fixed_asset.end', { assetId: second, month: '2026-01', reason: 'Bán đi' }, { actor: asUser(o.owner), orgId: o.orgId });
      expect(await check(o)).toMatchObject({ accounts: [{ account: '2141', registered: '58000000', opening: '48000000', difference: '10000000' }], open: 1 });
    });
  });

  describe('an opening entry reversed and posted again on another date', () => {
    let o: Org;
    let entryId = '';

    beforeAll(async () => {
      o = await newOrg();
      entryId = (await postOpening(o, '2025-12-31')).journalEntryId;
      await create(o, carried('Máy cắt CNC', '120000000', '48000000'));
    });

    it('flags every asset, and shows no account difference, once the opening entry is reversed and not posted again', async () => {
      await ask(o, 'finance.journal.reverse', { entryId, entryDate: '2025-12-31', reason: 'Sai ngày' });
      expect(await check(o)).toMatchObject({
        openingDate: null,
        differences: [],
        moved: [{ code: 'fixed_asset.bf_opening_moved', name: 'Máy cắt CNC', scheduledFrom: '2026-01', openingFrom: null }],
        open: 1,
      });
      expect(await closeItem(o, '2026-01')).toEqual({ key: 'opening_depreciation', count: 1, period: null });
    });

    it('flags the asset against the new opening date, and finds the amounts matching again', async () => {
      // Posted again as at 2025-11-30: the books now start in 2025-12, but the asset's schedule posts from 2026-01.
      await postOpening(o, '2025-11-30');
      expect(await check(o)).toMatchObject({
        openingDate: '2025-11-30',
        accounts: [{ account: '2141', registered: '48000000', opening: '48000000', difference: '0' }],
        differences: [],
        moved: [{ code: 'fixed_asset.bf_opening_moved', scheduledFrom: '2026-01', openingFrom: '2025-12' }],
        open: 1,
      });
    });
  });

  it('reads only the entity and org asked for (no row leaks between orgs)', async () => {
    const a = await newOrg();
    const b = await newOrg();
    await postOpening(a, '2025-12-31');
    await create(a, carried('Máy A', '120000000', '48000000'));
    expect(await check(b)).toBeNull();
    expect(await closeItem(b, '2026-01')).toBeUndefined();
  });

  it('reconciles brought-forward depreciation on 1510 for an international US GAAP (USD) org (#12202)', async () => {
    const owner = await person('us-owner');
    const { orgId } = await createOrg(rt, asUser(owner), `US GAAP Assets ${randomUUID().slice(0, 6)}`, randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const member = await person('us-member');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]));
    const usOrg: Org = { orgId, owner, member };

    await rt.execute(
      'finance.books.configure_global',
      { regime: 'us_gaap', fiscalYearEndMonth: 12 },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'finance.opening_balance.post',
      {
        asOf: '2025-12-31',
        rows: [
          row(1, '1500', '2400.00', ''),
          row(2, '1510', '', '800.50'),
          row(3, '3000', '', '1599.50'),
        ],
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    await create(usOrg, {
      kind: 'fixed_asset',
      name: 'MacBook Pro Fleet',
      cost: '2400.00',
      assetAccount: '1500',
      accumulatedAccount: '1510',
      expenseAccount: '6200',
      startMonth: '2025-01',
      months: 36,
      broughtForward: { amount: '800.50', months: 12 },
    });

    expect(await check(usOrg)).toEqual({
      openingDate: '2025-12-31',
      accounts: [{ account: '1510', registered: '800.5', opening: '800.5', difference: '0' }],
      differences: [],
      moved: [],
      open: 0,
    });
    expect(await closeItem(usOrg, '2026-01')).toEqual({ key: 'opening_depreciation', count: 0, period: null });
  });
});
