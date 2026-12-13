// The register of fixed assets and prepaid costs and its monthly depreciation (issue #919), on PostgreSQL 17: a member
// enters assets, asks for a month's depreciation through kernel.proposal.request, and an owner approves it (R3,
// four-eyes, fresh MFA); the approval posts one NVK and writes a depreciation line per asset. Refused: accounts of the
// wrong kind, a month already posted or locked, a stale proposal, an end before a posted month, and the tables written
// outside their commands.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FixedAsset, FixedAssetCreate, UnregisteredAssets, YearEnd } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('fixed assets and prepaid costs (#919)', () => {
  const dbName = `ludy_test_fa_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@fa.test`, name: null });

  const request = (month: string, user = o.member) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.depreciation.record', input: { month } }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const create = (input: FixedAssetCreate, user = o.member) => rt.execute<{ assetId: string }>('finance.fixed_asset.create', input, { actor: asUser(user), orgId: o.orgId });
  const list = () => rt.query<FixedAsset[]>('finance.fixed_assets.list', {}, { actor: asUser(o.member), orgId: o.orgId });

  async function approve(proposalId: string, user = o.owner) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId: o.orgId });
    return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(user), orgId: o.orgId },
    );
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = { orgId, owner, member: await person('member') };
    // A second approver, so the owner may approve what the member asked for (P10, four-eyes).
    const second = await person('admin');
    for (const [user, role] of [
      [o.member, 'member'],
      [second, 'admin'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const machine = (over: Partial<FixedAssetCreate> = {}): FixedAssetCreate => ({
    kind: 'fixed_asset',
    name: 'Máy in văn phòng',
    cost: '36000000',
    assetAccount: '2111',
    accumulatedAccount: '2141',
    expenseAccount: '6422',
    startMonth: '2026-08',
    months: 36,
    ...over,
  });
  const software = (over: Partial<FixedAssetCreate> = {}): FixedAssetCreate => ({
    kind: 'prepaid_cost',
    name: 'Bản quyền phần mềm 1 năm',
    cost: '10000000',
    assetAccount: '242',
    expenseAccount: '6421',
    startMonth: '2026-09',
    months: 3,
    ...over,
  });
  let printer = '';
  let licence = '';

  it('refuses accounts of the wrong kind', async () => {
    await expect(create(machine({ accumulatedAccount: null }))).rejects.toMatchObject({ code: 'ASSET_ACCOUNTS' });
    await expect(create(machine({ assetAccount: '242' }))).rejects.toMatchObject({ code: 'ASSET_ACCOUNTS' });
    await expect(create(software({ accumulatedAccount: '2141' }))).rejects.toMatchObject({ code: 'ASSET_ACCOUNTS' });
    await expect(create(machine({ expenseAccount: '511' }))).rejects.toMatchObject({ code: 'ASSET_ACCOUNTS' });
    expect(await list()).toEqual([]);
  });

  it('posts a month as one NVK approved by an owner, and records each asset once', async () => {
    printer = (await create(machine())).assetId;
    licence = (await create(software())).assetId;
    const { proposalId } = await request('2026-09');
    const inbox = await rt.query<{ total: string; issueDate: string; journalVoucher: { lines: unknown[] } }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(inbox).toMatchObject({
      total: '4333333',
      issueDate: '2026-09-30',
      journalVoucher: {
        lines: [
          { account: '6421', debit: '3333333', credit: '0' },
          { account: '6422', debit: '1000000', credit: '0' },
          { account: '2141', debit: '0', credit: '1000000' },
          { account: '242', debit: '0', credit: '3333333' },
        ],
      },
    });
    // The member asked, so the member cannot approve it (four-eyes).
    await expect(approve(proposalId, o.member)).rejects.toMatchObject({ status: 403 });
    const posted = await approve(proposalId);
    expect(posted.code).toBe('NVK00001');
    const rows = await admin(async (c) => (await c.query('SELECT asset_id, month::text AS month, amount::text AS amount, entry_id FROM ludy_finance.depreciation_line WHERE org_id = $1 ORDER BY amount', [o.orgId])).rows);
    expect(rows).toEqual([
      { asset_id: printer, month: '2026-09-01', amount: '1000000.0000', entry_id: posted.journalEntryId },
      { asset_id: licence, month: '2026-09-01', amount: '3333333.0000', entry_id: posted.journalEntryId },
    ]);
    const entry = await admin(async (c) => (await c.query('SELECT entry_date::text AS date FROM ludy_finance.journal_entry WHERE id = $1', [posted.journalEntryId])).rows);
    expect(entry).toEqual([{ date: '2026-09-30' }]);
    await expect(request('2026-09')).rejects.toMatchObject({ code: 'DEPRECIATION_DONE' });
    // August has the printer only, not yet posted.
    await expect(request('2026-07')).rejects.toMatchObject({ code: 'DEPRECIATION_EMPTY' });

    const register = await list();
    expect(register.find((a) => a.id === printer)).toMatchObject({ posted: '1000000', postedMonths: 1, remaining: '35000000', lastPostedMonth: '2026-09', lastMonth: '2029-07' });
    expect(register.find((a) => a.id === licence)).toMatchObject({ posted: '3333333', remaining: '6666667', lastMonth: '2026-11', accumulatedAccount: null });
  });

  it('refuses a proposal the register changed under', async () => {
    const { proposalId } = await request('2026-10');
    await create(machine({ name: 'Máy chiếu', cost: '12000000', months: 12, startMonth: '2026-10' }));
    await expect(approve(proposalId)).rejects.toMatchObject({ code: 'DEPRECIATION_STALE' });
    const { rows } = await admin((c) => c.query(`SELECT count(*)::int AS n FROM ludy_finance.depreciation_line WHERE org_id = $1 AND month = '2026-10-01'`, [o.orgId]));
    expect(rows).toEqual([{ n: 0 }]);
  });

  it('ends a schedule once, not before a posted month, and restricts ending to managers', async () => {
    await expect(
      rt.execute('finance.fixed_asset.end', { assetId: printer, month: '2026-10', reason: 'Thanh lý' }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const end = (month: string) => rt.execute('finance.fixed_asset.end', { assetId: printer, month, reason: 'Thanh lý' }, { actor: asUser(o.owner), orgId: o.orgId });
    await expect(end('2026-08')).rejects.toMatchObject({ code: 'ASSET_END_BEFORE_POSTED' });
    await end('2026-10');
    await expect(end('2026-11')).rejects.toMatchObject({ code: 'ASSET_ENDED' });
    expect((await list()).find((a) => a.id === printer)?.ended).toEqual({ month: '2026-10', reason: 'Thanh lý' });
  });

  it('refuses finance.fixed_asset.export for an unknown or unauthorized legalEntityId', async () => {
    await expect(
      rt.execute('finance.fixed_asset.export', { assets: 1, legalEntityId: randomUUID() }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
  });

  it('refuses a locked month', async () => {
    await rt.execute('finance.period.lock', { month: '2026-08' }, { actor: asMfa(o.owner), orgId: o.orgId });
    await expect(request('2026-08')).rejects.toMatchObject({ code: 'PERIOD_LOCKED', status: 409 });
  });

  it('keeps depreciation lines append-only and the register fixed but for its end', async () => {
    await expect(admin((c) => c.query(`UPDATE ludy_finance.depreciation_line SET amount = 1 WHERE org_id = $1`, [o.orgId]))).rejects.toThrow();
    await expect(admin((c) => c.query(`DELETE FROM ludy_finance.depreciation_line WHERE org_id = $1`, [o.orgId]))).rejects.toThrow();
    await expect(admin((c) => c.query(`UPDATE ludy_finance.fixed_asset SET name = 'x' WHERE org_id = $1 AND id = $2`, [o.orgId, licence]))).rejects.toThrow(/only the end/);
    await expect(admin((c) => c.query(`UPDATE ludy_finance.fixed_asset SET end_reason = 'y' WHERE org_id = $1 AND id = $2`, [o.orgId, printer]))).rejects.toThrow(/already ended/);
  });
  // #6641: a purchase line booked to 211, 213 or 242 that no register entry names is listed, so a person can enter it; nothing is created for them.
  // A posted purchase written by the database owner with triggers off (the books insist a document is posted with its entry, which this read does not look at).
  async function purchased(entity: string | null, date: string, lines: Array<{ account: string; amount: string; description: string }>, over: { direction?: string; voided?: boolean; replaces?: string; correction?: { kind: 'replacement' | 'adjustment'; of: string } } = {}): Promise<string> {
    return admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const target = entity ?? (await c.query<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default ORDER BY created_at LIMIT 1', [o.orgId])).rows[0]?.id;
      const doc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction, replaces_document_id, correction_kind, corrects_document_id, corrected_series, corrected_number)
           VALUES ($1, $2, $3, 'AA', $4, $5::date, 100, 0, 100, $6, $7, $8, $9, $10, $11) RETURNING id`,
          [o.orgId, target, randomUUID(), randomUUID().slice(0, 8), date, over.direction ?? 'purchase', over.replaces ?? null, over.correction?.kind ?? null, over.correction?.of ?? null, over.correction ? 'AA' : null, over.correction ? 'GOC' : null],
        )
      ).rows[0];
      let no = 0;
      for (const l of lines) {
        no += 1;
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [o.orgId, doc?.id, no, l.description, l.amount, l.account, target],
        );
      }
      if (over.voided) {
        await c.query(`INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, legal_entity_id) VALUES ($1, $2, $3, 'Hủy hóa đơn', $4)`, [o.orgId, doc?.id, randomUUID(), target]);
      }
      return doc?.id as string;
    });
  }
  // Voids a document that is already recorded, as the reversal of its entry does (the register entry that names it stays).
  const voidDocument = (documentId: string) =>
    admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const entity = (await c.query<{ legal_entity_id: string }>('SELECT legal_entity_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2', [o.orgId, documentId])).rows[0]?.legal_entity_id;
      await c.query(`INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, legal_entity_id) VALUES ($1, $2, $3, 'Hủy hóa đơn', $4)`, [o.orgId, documentId, randomUUID(), entity]);
    });
  const unregistered = (legalEntityId?: string, user = o.member) =>
    rt.query<UnregisteredAssets>('finance.fixed_assets.unregistered', legalEntityId ? { legalEntityId } : {}, { actor: asUser(user), orgId: o.orgId });
  const yearEnd = (year: number) => rt.query<YearEnd>('finance.year_end', { year }, { actor: asUser(o.member), orgId: o.orgId });

  it('lists the purchase lines on 211, 213 or 242 that the register does not know, and drops each once it is entered, voided or of another entity (#6641)', async () => {
    expect(await unregistered()).toEqual({ lines: [], total: 0, covered: 0 });
    const laptop = await purchased(null, '2026-10-05', [
      { account: '2111', amount: '45000000', description: 'Laptop Dell' },
      { account: '6422', amount: '500000', description: 'Cước internet' },
      { account: '242', amount: '12000000', description: 'Phần mềm 1 năm' },
    ]);
    // None of these is a line to enter: a sale, a voided purchase, a line of no amount, and an account that is not an asset account.
    await purchased(null, '2026-10-06', [{ account: '2111', amount: '9000000', description: 'Bán máy' }], { direction: 'sale' });
    await purchased(null, '2026-10-07', [{ account: '2112', amount: '9000000', description: 'Hóa đơn đã hủy' }], { voided: true });
    await purchased(null, '2026-10-08', [{ account: '2111', amount: '0', description: 'Dòng không tiền' }, { account: '156', amount: '800000', description: 'Hàng hóa' }]);
    // Another legal entity's purchase is in that entity's list only.
    const branch = (
      await admin((c) =>
        c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh thử', 'branch', $2) RETURNING id`, [o.orgId, o.owner]),
      )
    ).rows[0]?.id as string;
    const inBranch = await purchased(branch, '2026-10-09', [{ account: '2131', amount: '7000000', description: 'Phần mềm chi nhánh' }]);

    const found = await unregistered();
    expect(found.total).toBe(2);
    expect(found.lines).toEqual([
      { documentId: laptop, lineNo: 1, description: 'Laptop Dell', invoiceDate: '2026-10-05', account: '2111', amount: '45000000', kind: 'fixed_asset', adjustment: false },
      { documentId: laptop, lineNo: 3, description: 'Phần mềm 1 năm', invoiceDate: '2026-10-05', account: '242', amount: '12000000', kind: 'prepaid_cost', adjustment: false },
    ]);
    expect(await unregistered(branch)).toEqual({
      total: 1,
      covered: 0,
      lines: [{ documentId: inBranch, lineNo: 1, description: 'Phần mềm chi nhánh', invoiceDate: '2026-10-09', account: '2131', amount: '7000000', kind: 'fixed_asset', adjustment: false }],
    });
    // Every member reads it, as the register: the owner sees the same list.
    expect((await unregistered(undefined, o.owner)).total).toBe(2);

    // The year-end depreciation item counts them by the invoices up to the year's last day, and says nothing for a year before them.
    const item = (checklist: YearEnd) => checklist.items.find((i) => i.key === 'depreciation');
    expect(item(await yearEnd(2026))).toMatchObject({ state: 'open', waiting: false, unregistered: 2 });
    expect(item(await yearEnd(2025))?.unregistered).toBeUndefined();

    // Entering the laptop from its line (with the line as `source`) takes it off the list, and a stopped entry still names its line.
    const entered = await create({ kind: 'fixed_asset', name: 'Laptop Dell', cost: '45000000', assetAccount: '2111', accumulatedAccount: '2141', expenseAccount: '6422', startMonth: '2026-10', months: 36, source: { documentId: laptop, lineNo: 1 } });
    expect((await list()).find((a) => a.id === entered.assetId)?.source).toEqual({ documentId: laptop, lineNo: 1 });
    expect((await unregistered()).lines.map((l) => l.lineNo)).toEqual([3]);
    expect(item(await yearEnd(2026))).toMatchObject({ unregistered: 1 });
    await expect(create({ kind: 'fixed_asset', name: 'Laptop Dell lần nữa', cost: '45000000', assetAccount: '2111', accumulatedAccount: '2141', expenseAccount: '6422', startMonth: '2026-10', months: 36, source: { documentId: laptop, lineNo: 1 } })).rejects.toMatchObject({ code: 'ASSET_EXISTS' });
    await rt.execute('finance.fixed_asset.end', { assetId: entered.assetId, month: '2026-11', reason: 'Thanh lý' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect((await unregistered()).total).toBe(1);
    // The software line is entered too: the list is empty, and the year-end item has no line to say.
    await create({ kind: 'prepaid_cost', name: 'Phần mềm 1 năm', cost: '12000000', assetAccount: '242', expenseAccount: '6421', startMonth: '2026-10', months: 12, source: { documentId: laptop, lineNo: 3 } });
    expect(await unregistered()).toEqual({ lines: [], total: 0, covered: 0 });
    expect(item(await yearEnd(2026))?.unregistered).toBeUndefined();
  });

  // #6654: a replacement of a document that a register entry names is not asked for again (a second entry would be a second asset), and an adjustment invoice is listed with its mark and counted, never covered.
  it('leaves off the list the lines of a replacement whose voided original a register entry names, through a chain too, counts them, and keeps an unregistered original, an adjustment and its mark (#6654)', async () => {
    const item = (checklist: YearEnd) => checklist.items.find((i) => i.key === 'depreciation');
    const register = (documentId: string, name: string) =>
      create({ kind: 'fixed_asset', name, cost: '30000000', assetAccount: '2111', accumulatedAccount: '2141', expenseAccount: '6422', startMonth: '2026-11', months: 36, source: { documentId, lineNo: 1 } });
    const line = (description: string, amount = '30000000') => [{ account: '2111', amount, description }];
    expect(await unregistered()).toEqual({ lines: [], total: 0, covered: 0 });

    // The same supplier invoice recorded again (replaces_document_id): its original was entered in the register, then voided, so the second recording is covered by that entry.
    const first = await purchased(null, '2026-11-02', line('Máy khoan'));
    await register(first, 'Máy khoan');
    await voidDocument(first);
    const again = await purchased(null, '2026-11-03', line('Máy khoan ghi lại'), { replaces: first });
    expect(await unregistered()).toEqual({ lines: [], total: 0, covered: 1 });
    expect(item(await yearEnd(2026))?.unregistered).toBeUndefined();

    // The recording that replaced it is voided in turn and recorded again: the entry still names the first document, and the chain reaches it.
    await voidDocument(again);
    await purchased(null, '2026-11-04', line('Máy khoan ghi lần ba'), { replaces: again });
    expect(await unregistered()).toEqual({ lines: [], total: 0, covered: 1 });

    // A replacement invoice of the supplier (correction_kind 'replacement'), whose original was entered and then voided, is covered too.
    const original = await purchased(null, '2026-11-05', line('Máy cắt'));
    await register(original, 'Máy cắt');
    await voidDocument(original);
    await purchased(null, '2026-11-06', line('Máy cắt thay thế'), { correction: { kind: 'replacement', of: original } });
    expect(await unregistered()).toEqual({ lines: [], total: 0, covered: 2 });

    // A replacement whose original was never entered stays listed, as before: no entry names the voided document, so nothing covers it.
    const never = await purchased(null, '2026-11-10', line('Máy hàn'));
    await voidDocument(never);
    const replacement = await purchased(null, '2026-11-11', line('Máy hàn thay thế'), { correction: { kind: 'replacement', of: never } });

    // An adjustment invoice of an asset in force is listed with its mark (no new entry is offered for it on the screen), and it counts at year end.
    const base = await purchased(null, '2026-11-12', line('Dây chuyền'));
    await register(base, 'Dây chuyền');
    const adjustment = await purchased(null, '2026-11-13', line('Tăng nguyên giá dây chuyền', '5000000'), { correction: { kind: 'adjustment', of: base } });

    const found = await unregistered();
    expect(found).toEqual({
      total: 2,
      covered: 2,
      lines: [
        { documentId: replacement, lineNo: 1, description: 'Máy hàn thay thế', invoiceDate: '2026-11-11', account: '2111', amount: '30000000', kind: 'fixed_asset', adjustment: false },
        { documentId: adjustment, lineNo: 1, description: 'Tăng nguyên giá dây chuyền', invoiceDate: '2026-11-13', account: '2111', amount: '5000000', kind: 'fixed_asset', adjustment: true },
      ],
    });
    // The year-end item counts the lines still to look at (the covered ones are not among them) and the adjustment is one of them.
    expect(item(await yearEnd(2026))).toMatchObject({ state: 'open', unregistered: 2 });
    // The register entries keep their source: nothing was re-pointed.
    const sources = (await list()).map((a) => a.source?.documentId).filter((d): d is string => d !== undefined);
    expect(sources).toEqual(expect.arrayContaining([first, original, base]));
    expect(sources).not.toContain(again);
  });
});
