// SPDX-License-Identifier: AGPL-3.0-only
// The payment vouchers of an approved and posted pay run (#2532, payroll plan 6.4, ADR-0046) on a real PostgreSQL 17, through the finance proposal path:
// - an owner or an admin asks for the payment of the net pay or of a remittance (kernel.proposal.request, `finance.payroll_payment.record`), the HR module builds the voucher from the frozen run, an owner,
//   an admin or a member holding finance.proposal.approve org-wide approves it (#2751), and approving records one voucher that names the run and the kind of payment, with its entry (Dr the payable, Cr the bank or cash account);
// - one voucher per run and kind (the command and the database both hold it), only after the run was posted, never while the account map is unconfirmed, never for a draft run;
// - a payment of the net pay in cash is flagged when a net pay is 5 million or more, a bank payment is not, and the flag keeps the proposal out of bulk approval;
// - a stored proposal that differs from the run is refused at approval; no person's name is stored anywhere.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { normalizeStatementAmount, type BankPayrollMatch, type BankPayrollMatches, type BankStatementRow, type HrRunPaymentAmounts, type HrRunSheet, type HrRunWritten, type HrWritten, type PayrollSettlement } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { PAYROLL_POSTING_MAPS, PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './manifests.ts';

// Every rule of the shipped set, and every account map of the posting, is `commentary` until the accountant confirms it (#2535), so a real approval or posting cannot pass yet: the tests confirm the
// rows for themselves (see hr-payroll-run), and one test leaves the maps as shipped to show the posting is refused.
vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })),
    PAYROLL_POSTING_MAPS: Object.fromEntries(Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [regime, { ...map }])) as typeof real.PAYROLL_POSTING_MAPS,
  };
});
const setMapStatus = (status: 'confirmed' | 'commentary') => {
  for (const map of Object.values(PAYROLL_POSTING_MAPS)) {
    (map as { status: string }).status = status;
    // The rule for how an adjustment line is booked is confirmed with the rest (it is shared with the real maps: the mocked copies are shallow).
    (map.adjustments as { status: string }).status = status;
  }
};

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const MONTH = '2026-03';
const TEAM: { name: string; wage: string; payFunction?: string }[] = [
  { name: 'Nguyễn Thị Hằng Canary', wage: '15000000' },
  { name: 'Trần Văn Hai Canary', wage: '9000000', payFunction: 'sales' },
  { name: 'Lê Thu Cúc Canary', wage: '30000000', payFunction: 'production' },
];

suite('the payment of a pay run on PostgreSQL (#2532)', () => {
  const dbName = `ludy_test_hrpayment_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => withAdmin(async (c) => (await c.query<T>(sql, params)).rows);

  async function org(regime: 'tt133' | 'tt99' = 'tt133', people: 'standard' | 'trio' | 'solo' = 'standard') {
    const tag = randomUUID().slice(0, 8);
    const person = (name: string) => upsertIdentity(createDb(pool), { issuer: 'hrpayment', subject: `${name}-${tag}`, email: `${name}-${tag}@hr.test`, name: null });
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const { orgId } = await createOrg(rt, asUser(owner), `Hạch toán lương ${tag}`);
    await withAdmin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgId, admin, member]));
    // Three people may approve a posting (an owner and two admins), or the owner alone.
    const admin2 = await person('admin2');
    if (people === 'trio') await withAdmin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgId, admin2]));
    if (people === 'solo') await withAdmin((c) => c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = ANY ($2::uuid[])`, [orgId, [admin, member]]));
    if (regime === 'tt99') {
      await withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
           SELECT $1, id, 'tt99', '2026.1', '2026-01-01' FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`,
          [orgId],
        ),
      );
    }
    const exec = <O>(userId: string, name: string, input: unknown = {}, actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId)) =>
      rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) => rt.query<O>(name, input, { actor: asUser(userId), orgId });
    for (const t of TEAM) {
      await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        displayName: t.name,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: t.wage, ...(t.payFunction ? { payFunction: t.payFunction } : {}) },
      });
    }
    return { orgId, owner, admin, admin2, member, exec, query };
  }
  type Org = Awaited<ReturnType<typeof org>>;

  // Opens, calculates and approves a month (the rules confirmed for the test), returning the run and its totals as approved.
  async function approvedRun(o: Org, month = MONTH, beforeApprove?: (runId: string) => Promise<void>) {
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month });
    await beforeApprove?.(run.runId as string);
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', { runId: run.runId, fingerprint: sheet.fingerprint, acceptFlags: true }, asMfa(o.owner));
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'commentary';
    return { runId: run.runId as string, totals: sheet.totals };
  }
  const ask = (o: Org, runId: string, user = o.admin) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.payroll_posting.record', input: { runId } }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  async function approve(o: Org, proposalId: string, user = o.owner) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId: o.orgId });
    return rt.execute<{ voucherId: string; journalEntryId: string; code: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(user), orgId: o.orgId });
  }
  const entry = async (o: Org, entryId: string) =>
    Object.fromEntries(
      (
        await rows<{ account_code: string; debit: string; credit: string }>(
          'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2',
          [o.orgId, entryId],
        )
      ).map((l) => [l.account_code, l.debit !== '0' ? `Dr ${l.debit}` : `Cr ${l.credit}`]),
    );

  beforeEach(() => setMapStatus('confirmed'));
  afterEach(() => setMapStatus('commentary'));

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault: new SubjectVault(new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO)),
      readAuditKey: randomBytes(32),
    }).register({ commands: [...kernelCommands, ...hrCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries] });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootDb.end();
  });

  // The posting of the run first (the payments rest on it), by a lone owner in the one-person path.
  async function postedRun(o: Org, people: 'solo' | 'trio' = 'solo', month = MONTH) {
    const approved = await approvedRun(o, month);
    // The owner froze the run, so in a trio the admin asks and the other admin approves (the owner is a co-author, the admin an author).
    const { proposalId } = await ask(o, approved.runId, people === 'trio' ? o.admin : o.owner);
    await approve(o, proposalId, people === 'trio' ? o.admin2 : o.owner);
    return approved;
  }
  type Kind = 'net_pay' | 'insurance' | 'union' | 'tax';
  const pay = (o: Org, runId: string, kind: Kind, extra: Record<string, unknown> = {}, user = o.owner) =>
    rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.payroll_payment.record', input: { runId, kind, type: 'bank_debit', date: '2026-03-31', cashAccount: '1121', ...extra } },
      { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
  const voucherOf = (o: Org, runId: string, kind: Kind) =>
    rows<{ id: string; voucher_type: string; cash_account: string; amount: string; proposal_id: string }>(
      'SELECT id, voucher_type, cash_account, amount::bigint::text AS amount, proposal_id FROM ludy_finance.cash_voucher WHERE org_id = $1 AND payroll_run_id = $2 AND payroll_payment_kind = $3',
      [o.orgId, runId, kind],
    );

  it('records the net pay of a posted run: one voucher naming the run, Dr 334 and Cr the bank, the amount equal to the approved net', async () => {
    const o = await org('tt133', 'solo');
    const { runId, totals } = await postedRun(o);
    const { proposalId } = await pay(o, runId, 'net_pay');
    const done = await approve(o, proposalId);
    const lines = await entry(o, done.journalEntryId);
    expect(lines['334']).toBe(`Dr ${money(totals.net).toFixed(0)}`);
    expect(lines['1121']).toBe(`Cr ${money(totals.net).toFixed(0)}`);
    const [voucher] = await voucherOf(o, runId, 'net_pay');
    expect(voucher).toMatchObject({ voucher_type: 'bank_debit', cash_account: '1121', amount: money(totals.net).toFixed(0), proposal_id: proposalId });
    // The proposal is shown as a voucher in the Inbox, and names the run.
    const detail = await rt.query<{ voucher: { type: string; total: string } | null }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(detail.voucher).toMatchObject({ type: 'bank_debit', total: money(totals.net).toFixed(0) });
  });

  it('records each remittance with the payables it clears, and nothing else: insurance, union fee and tax, each once', async () => {
    const o = await org('tt133', 'solo');
    const { runId, totals } = await postedRun(o);
    const expected: Record<Exclude<Kind, 'net_pay'>, { accounts: string[]; total: string }> = {
      insurance: { accounts: ['3383', '3384', '3385'], total: money(totals.employeeInsurance).plus(totals.employerInsurance).toFixed(0) },
      union: { accounts: ['3382'], total: money(totals.unionFee).toFixed(0) },
      tax: { accounts: ['3335'], total: money(totals.pit).toFixed(0) },
    };
    for (const kind of ['insurance', 'union', 'tax'] as const) {
      const { proposalId } = await pay(o, runId, kind);
      const done = await approve(o, proposalId);
      const lines = await entry(o, done.journalEntryId);
      expect(Object.keys(lines).sort(), kind).toEqual([...expected[kind].accounts, '1121'].sort());
      const [voucher] = await voucherOf(o, runId, kind);
      expect(voucher?.amount, kind).toBe(expected[kind].total);
    }
    // One of a kind: asking again is refused, and so is a second voucher of the run and kind written straight into the table.
    await expect(pay(o, runId, 'tax')).rejects.toMatchObject({ code: 'HR_PAYMENT_DONE' });
    await expect(
      rows(
        `INSERT INTO ludy_finance.cash_voucher (org_id, voucher_type, number, voucher_date, cash_account, description, amount, proposal_id, payroll_run_id, payroll_payment_kind)
         SELECT org_id, voucher_type, 0, voucher_date, cash_account, description, amount, proposal_id, payroll_run_id, payroll_payment_kind FROM ludy_finance.cash_voucher WHERE org_id = $1 AND payroll_run_id = $2 AND payroll_payment_kind = 'tax'`,
        [o.orgId, runId],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('refuses a payment before the run is posted, for a draft run and an unknown run; a member cannot ask', async () => {
    const o = await org('tt133', 'standard');
    const draft = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-02' });
    await expect(pay(o, draft.runId, 'net_pay')).rejects.toMatchObject({ code: 'HR_RUN_NOT_APPROVED' });
    await expect(pay(o, randomUUID(), 'net_pay')).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND' });
    const { runId } = await approvedRun(o);
    await expect(pay(o, runId, 'net_pay')).rejects.toMatchObject({ code: 'HR_PAYMENT_NOT_POSTED' });
    await expect(pay(o, runId, 'net_pay', {}, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('lets two requests for the same run and kind take turns, keeps another kind free, and holds the account map gate', async () => {
    const o = await org('tt133', 'trio');
    const { runId } = await postedRun(o, 'trio');
    const results = await Promise.allSettled([pay(o, runId, 'net_pay', {}, o.admin), pay(o, runId, 'net_pay', {}, o.owner)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'HR_PAYMENT_OPEN' });
    // The id written in capitals is the same run; another kind is a different payment.
    await expect(pay(o, runId.toUpperCase(), 'net_pay')).rejects.toMatchObject({ code: 'HR_PAYMENT_OPEN' });
    await expect(pay(o, runId, 'tax')).resolves.toMatchObject({ proposalId: expect.any(String) });
    // While the accountant has not confirmed the map (#2535), nothing is asked for.
    setMapStatus('commentary');
    await expect(pay(o, runId, 'union')).rejects.toMatchObject({ code: 'HR_POSTING_MAP_UNCONFIRMED' });
  });

  it('flags a net pay paid in cash at 5 million or more, not a bank payment or a remittance, and keeps the flag out of bulk approval', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    const cash = await pay(o, runId, 'net_pay', { type: 'cash_payment', cashAccount: '1111' });
    const flagged = await rows<{ checks: { id: string; status: string; code: string; params: { count: string } }[] }>('SELECT payload -> \'checks\' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, cash.proposalId]);
    // The three people of the test are paid 5 million or more net: the flag counts them and names nobody.
    expect(flagged[0]?.checks).toEqual([expect.objectContaining({ id: 'anomaly_cash', status: 'warn', code: 'anomaly_cash.payroll_limit', params: { count: '3' } })]);
    const detail = await rt.query<{ checks: { code?: string }[] }>('kernel.inbox.get', { id: cash.proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(JSON.stringify(detail)).not.toMatch(/Canary/);
    const bank = await pay(o, runId, 'tax', { type: 'cash_payment', cashAccount: '1111' });
    const none = await rows<{ checks: unknown }>('SELECT payload -> \'checks\' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, bank.proposalId]);
    expect(none[0]?.checks ?? null).toBeNull();
  });

  it('stores no person: no name in any proposal, voucher, entry, audit row or event of the payments', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    for (const kind of ['net_pay', 'insurance', 'union', 'tax'] as const) await approve(o, (await pay(o, runId, kind)).proposalId);
    for (const table of ['ludy_kernel.proposal', 'ludy_finance.cash_voucher', 'ludy_finance.journal_entry', 'ludy_kernel.audit_event', 'ludy_kernel.outbox_event']) {
      const hit = await rows(`SELECT 1 FROM ${table} t WHERE t.org_id = $1 AND t::text ILIKE '%canary%'`, [o.orgId]);
      expect(hit, table).toHaveLength(0);
    }
  });

  it('rebuilds the obligation from the frozen run when it records, and refuses a stored proposal that differs from it', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    const { proposalId } = await pay(o, runId, 'net_pay');
    // A proposal row written some other way than by the preparer (raw SQL, staff here): the amount of the first line is raised, still a valid voucher.
    await rows(
      `UPDATE ludy_kernel.proposal
          SET payload = jsonb_set(jsonb_set(payload, '{lines,0,amount}', to_jsonb((((payload #>> '{lines,0,amount}')::bigint) + 1)::text)), '{total}', to_jsonb((((payload ->> 'total')::bigint) + 1)::text))
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, proposalId],
    );
    await expect(approve(o, proposalId)).rejects.toMatchObject({ code: 'HR_POSTING_MISMATCH' });
    expect(await voucherOf(o, runId, 'net_pay')).toHaveLength(0);
    expect((await rows<{ status: string }>('SELECT status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, proposalId]))[0]?.status).toBe('pending');
    // A stored proposal whose amounts and accounts match the run, but whose description was changed (for example to free text or a person's name, #2853), is refused too.
    const tax = await pay(o, runId, 'tax');
    await rows(`UPDATE ludy_kernel.proposal SET payload = jsonb_set(payload, '{description}', '"Chi lương Nguyễn Thị Hằng Canary"') WHERE org_id = $1 AND id = $2`, [o.orgId, tax.proposalId]);
    await expect(approve(o, tax.proposalId)).rejects.toMatchObject({ code: 'HR_POSTING_MISMATCH', details: { what: 'description' } });
    expect(await voucherOf(o, runId, 'tax')).toHaveLength(0);
    expect((await rows<{ status: string }>('SELECT status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, tax.proposalId]))[0]?.status).toBe('pending');
  });

  it('rebuilds the cash flag when it records: a stored proposal without it, with a changed count, or with one on a bank payment is refused', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    const rawChecks = (proposalId: string, checks: string) =>
      rows(`UPDATE ludy_kernel.proposal SET payload = jsonb_set(payload, '{checks}', $3::jsonb) WHERE org_id = $1 AND id = $2`, [o.orgId, proposalId, checks]);
    // A cash payment of the net pay raises the flag; the same row without it (raw SQL, staff here) cannot be approved, so it cannot slip into a bulk approval.
    const cash = await pay(o, runId, 'net_pay', { type: 'cash_payment', cashAccount: '1111' });
    await rawChecks(cash.proposalId, '[]');
    await expect(approve(o, cash.proposalId)).rejects.toMatchObject({ code: 'HR_POSTING_MISMATCH', details: { what: 'checks' } });
    // A flag naming another count is refused too.
    await rawChecks(cash.proposalId, JSON.stringify([{ id: 'anomaly_cash', status: 'warn', code: 'anomaly_cash.payroll_limit', message: 'x', params: { count: '1' } }]));
    await expect(approve(o, cash.proposalId)).rejects.toMatchObject({ code: 'HR_POSTING_MISMATCH', details: { what: 'checks' } });
    // A bank payment carries no such flag: one written onto it is refused.
    const bank = await pay(o, runId, 'tax');
    await rawChecks(bank.proposalId, JSON.stringify([{ id: 'anomaly_cash', status: 'warn', code: 'anomaly_cash.payroll_limit', message: 'x', params: { count: '3' } }]));
    await expect(approve(o, bank.proposalId)).rejects.toMatchObject({ code: 'HR_POSTING_MISMATCH', details: { what: 'checks' } });
    expect(await voucherOf(o, runId, 'net_pay')).toHaveLength(0);
    expect(await voucherOf(o, runId, 'tax')).toHaveLength(0);
    // The flag the preparer wrote is the one that passes: ask again after the raw rows are rejected, and approve it as it is.
    await rt.execute('kernel.proposal.reject', { id: cash.proposalId, reason: 'test' }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.reject', { id: bank.proposalId, reason: 'test' }, { actor: asUser(o.owner), orgId: o.orgId });
    const again = await pay(o, runId, 'net_pay', { type: 'cash_payment', cashAccount: '1111' });
    await expect(approve(o, again.proposalId)).resolves.toMatchObject({ journalEntryId: expect.any(String) });
  });

  it('shows a payment proposal as the proposal of its bank line: the line is proposed, and a voucher of another kind is refused for it', async () => {
    const o = await org('tt133', 'solo');
    const { runId, totals } = await postedRun(o);
    const net = money(totals.net).toFixed(0);
    // An outgoing line of the bank account for the net pay, on the payment's date (what the statement of the pay day shows).
    const [line] = await rows<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount, bank_ref)
       VALUES ($1, '1121', $2, 1, '2026-03-31', 'Chi luong thang 03', $3, 'FTPAY1') RETURNING id`,
      [o.orgId, randomUUID(), `-${net}`],
    );
    const lineId = line?.id as string;
    const lineStates = async () =>
      new Map(
        (await o.query<{ lines: { id: string; state: { status: string; proposalId?: string } }[] }>(o.owner, 'finance.bank.lines', { bankAccount: '1121', period: '2026-03' })).lines.map((l) => [l.id, l.state] as const),
      );
    expect((await lineStates()).get(lineId)).toEqual({ status: 'open' });
    const { proposalId } = await pay(o, runId, 'net_pay', { bankLineId: lineId });
    expect((await lineStates()).get(lineId)).toEqual({ status: 'proposed', proposalId });
    // Another voucher for the same line, asked for by hand, is refused while the payment waits.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        { command: 'finance.voucher.record', input: { type: 'bank_debit', date: '2026-03-31', cashAccount: '1121', description: 'trùng', lines: [{ account: '642', amount: net }], bankLineId: lineId } },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_PROPOSED' });
    // And a second payment proposal of the same line too; approving the first settles the line.
    await expect(pay(o, runId, 'net_pay', { bankLineId: lineId })).rejects.toMatchObject({ code: 'HR_PAYMENT_OPEN' });
    await approve(o, proposalId);
    expect((await lineStates()).get(lineId)).toMatchObject({ status: 'matched' });
  });

  it('lets a chief accountant who is a member approve a payment from the run\'s totals, and the owner who froze the run is held back (#2751)', async () => {
    const o = await org('tt133', 'trio');
    const chief = await upsertIdentity(createDb(pool), { issuer: 'hrpayment', subject: `chief-${randomUUID()}`, email: `chief-${randomUUID().slice(0, 6)}@hr.test`, name: null });
    await withAdmin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o.orgId, chief]);
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'finance.chief_accountant', NULL, $3)`, [o.orgId, chief, o.owner]);
    });
    const approved = await approvedRun(o);
    const posting = await ask(o, approved.runId, o.admin);
    await approve(o, posting.proposalId, o.admin2);
    const { proposalId } = await pay(o, approved.runId, 'tax', {}, o.admin);
    // The owner froze the run, so they are a co-author of its payment and held back while another may approve (the chief counts as eligible).
    await expect(approve(o, proposalId, o.owner)).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    await expect(approve(o, proposalId, chief)).resolves.toMatchObject({ journalEntryId: expect.any(String) });
    expect(await voucherOf(o, approved.runId, 'tax')).toHaveLength(1);
  });

  it('does not offer the payments of a run whose stored fund shares were changed (#2918): the offer and the posting agree', async () => {
    const o = await org('tt133', 'solo');
    const march = await approvedRun(o);
    const [good] = await o.query<HrRunPaymentAmounts[]>(o.owner, 'hr.payroll.payment.amounts', { runIds: [march.runId] });
    expect(good?.amounts.net_pay).toBeDefined();
    // A raw session that lifts the freeze of an approved run (outside the commands) changes one fund's share: the funds no longer add to the insurance the lines carry.
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_hr.payroll_line DISABLE TRIGGER frozen_row');
      const done = await c.query(
        `UPDATE ludy_hr.payroll_line SET breakdown = jsonb_set(breakdown, '{insurance,funds,0,employee}', '"1"') WHERE org_id = $1 AND run_id = $2 AND kind = 'pay' AND breakdown #> '{insurance,funds,0}' IS NOT NULL`,
        [o.orgId, march.runId],
      );
      await c.query('ALTER TABLE ludy_hr.payroll_line ENABLE ALWAYS TRIGGER frozen_row');
      await c.query('COMMIT');
      expect(done.rowCount).toBeGreaterThan(0);
    });
    expect(await o.query<HrRunPaymentAmounts[]>(o.owner, 'hr.payroll.payment.amounts', { runIds: [march.runId] })).toEqual([]);
    await expect(ask(o, march.runId, o.owner)).rejects.toMatchObject({ code: 'HR_POSTING_MISMATCH' });
  });

  it('pays a month that carries corrections from the signed totals: the amounts add the corrections, the voucher equals the entry, and a kind the corrections take below zero is refused', async () => {
    const o = await org('tt133', 'solo');
    const [employee] = await rows<{ id: string }>('SELECT id FROM ludy_hr.payroll_employee WHERE org_id = $1 ORDER BY created_at, id LIMIT 1', [o.orgId]);
    const march = await approvedRun(o);
    const april = await approvedRun(o, '2026-04', async (runId) => {
      await o.exec(o.owner, 'hr.payroll.line.adjust', {
        runId, adjustsRunId: march.runId, employeeId: employee?.id, note: 'Điều chỉnh', gross: '500000', pit: '25000', employeeInsurance: '52500', employerInsurance: '108000',
        funds: [{ fund: 'retirement_death', employee: '40000', employer: '88000' }, { fund: 'health', employee: '7500', employer: '15000' }, { fund: 'unemployment', employee: '5000', employer: '5000' }],
      });
    });
    const { proposalId } = await ask(o, april.runId, o.owner);
    await approve(o, proposalId, o.owner);
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: april.runId });
    // The amounts offered are the totals with the corrections in them, and each payment is the same figure.
    const [got] = await o.query<HrRunPaymentAmounts[]>(o.owner, 'hr.payroll.payment.amounts', { runIds: [april.runId] });
    expect(got?.amounts.net_pay).toBe(money(sheet.totals.net).toFixed(0));
    expect(got?.amounts.tax).toBe(money(sheet.totals.pit).toFixed(0));
    expect(got?.amounts.insurance).toBe(money(sheet.totals.employeeInsurance).plus(sheet.totals.employerInsurance).toFixed(0));
    const net = await pay(o, april.runId, 'net_pay');
    await approve(o, net.proposalId, o.owner);
    expect((await voucherOf(o, april.runId, 'net_pay'))[0]?.amount).toBe(money(sheet.totals.net).toFixed(0));
    // A month whose corrections take a kind below zero has nothing to pay of it: not offered, and asking for it says why.
    const may = await approvedRun(o, '2026-05', async (runId) => {
      await o.exec(o.owner, 'hr.payroll.line.adjust', { runId, adjustsRunId: march.runId, employeeId: employee?.id, note: 'Hoàn lại', gross: '-900000000', pit: '-100000000' });
    });
    const askedMay = await ask(o, may.runId, o.owner);
    await approve(o, askedMay.proposalId, o.owner);
    await expect(pay(o, may.runId, 'tax')).rejects.toMatchObject({ code: 'HR_PAYMENT_NEGATIVE' });
    const [mayAmounts] = await o.query<HrRunPaymentAmounts[]>(o.owner, 'hr.payroll.payment.amounts', { runIds: [may.runId] });
    expect(mayAmounts?.amounts.tax).toBeUndefined();
  });

  it('counts the cash limit per person: a person whose pay is over it and whose corrections take the total under it is no longer counted', async () => {
    const o = await org('tt133', 'solo');
    // Pick a fixed person by name rather than ORDER BY created_at, id or the first pay line, so uuid_v7 ties never mix two employees across runs.
    const [employee] = await rows<{ id: string }>('SELECT id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND display_name = $2', [o.orgId, TEAM[0]?.name]);
    expect(employee?.id).toBeTruthy();
    const march = await approvedRun(o);
    const verified = (runId: string) => o.exec<{ cashLarge: number }>(o.owner, 'hr.payroll.payment.verify', { runId, kind: 'net_pay' });
    const { proposalId } = await ask(o, march.runId, o.owner);
    await approve(o, proposalId, o.owner);
    const over = (await verified(march.runId)).cashLarge;
    expect(over).toBeGreaterThan(0);
    // April: the same person's pay line is over the limit, and a correction of March takes their total for the month down to 1,000,000 dong.
    let payNet = '0';
    const april = await approvedRun(o, '2026-04', async (runId) => {
      const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId });
      const payLine = sheet.lines.find((l) => l.kind === 'pay' && l.employeeId === employee?.id);
      expect(payLine).toBeDefined();
      payNet = payLine?.figures?.net ?? '0';
      await o.exec(o.owner, 'hr.payroll.line.adjust', { runId, adjustsRunId: march.runId, employeeId: employee?.id, note: 'Hoàn lại', gross: money(payNet).minus(1000000).negated().toFixed(0), pit: '0' });
    });
    // The person's own pay line is over the limit (the premise of this test), whatever the correction does to their total.
    expect(money(payNet).greaterThanOrEqualTo(5000000)).toBe(true);
    const askedApril = await ask(o, april.runId, o.owner);
    await approve(o, askedApril.proposalId, o.owner);
    // The people of the month paid at or over the limit are the same as in March but for this one, whose total is now under it.
    expect((await verified(april.runId)).cashLarge).toBe(over - 1);
  });

  const settlementOf = (o: Org, runId: string, user = o.owner) => o.query<PayrollSettlement>(user, 'finance.payroll.settlement', { runId });

  it('tells the card of the month where the posting and each payment stand, from the books and the open proposals, and names no person', async () => {
    const o = await org('tt133', 'solo');
    const approved = await approvedRun(o);
    const none = { status: 'none', proposalId: null };
    expect(await settlementOf(o, approved.runId)).toEqual({ runId: approved.runId, posting: none, payments: { net_pay: none, insurance: none, union: none, tax: none } });
    // Asked: the posting waits in the Inbox, and the card can link to it.
    const asked = await ask(o, approved.runId, o.owner);
    expect((await settlementOf(o, approved.runId)).posting).toEqual({ status: 'pending', proposalId: asked.proposalId });
    await approve(o, asked.proposalId);
    expect((await settlementOf(o, approved.runId)).posting).toEqual({ status: 'posted', proposalId: null });
    // A payment: pending with its proposal, then recorded; the other kinds are untouched.
    const net = await pay(o, approved.runId, 'net_pay');
    let state = await settlementOf(o, approved.runId);
    expect(state.payments.net_pay).toEqual({ status: 'pending', proposalId: net.proposalId });
    expect([state.payments.insurance.status, state.payments.union.status, state.payments.tax.status]).toEqual(['none', 'none', 'none']);
    await approve(o, net.proposalId);
    state = await settlementOf(o, approved.runId);
    expect(state.payments.net_pay).toEqual({ status: 'recorded', proposalId: null });
    // Only these keys, with ids and states: no amount and no name.
    expect(Object.keys(state).sort()).toEqual(['payments', 'posting', 'runId']);
    expect(JSON.stringify(state)).not.toMatch(/canary/i);
  });

  it('shows a reversed posting as reversed, hides the card data from a member, and never shows another org\'s run', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    const [posting] = await rows<{ id: string }>(
      `SELECT e.id FROM ludy_finance.journal_entry e JOIN ludy_finance.journal_voucher j ON j.org_id = e.org_id AND j.id = e.source_id AND e.source_type = 'finance.journal_voucher'
        WHERE j.org_id = $1 AND j.payroll_run_id = $2 AND e.reverses_entry_id IS NULL`,
      [o.orgId, runId],
    );
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: posting?.id, entryDate: '2026-03-31', reason: 'Lập lại bảng lương' } },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(o, asked.proposalId);
    expect((await settlementOf(o, runId)).posting.status).toBe('reversed');
    const team = await org('tt133', 'standard');
    await expect(settlementOf(team, runId, team.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A run of another org reads as nothing asked for: the books and the proposals are the org's own.
    expect((await settlementOf(team, runId, team.owner)).posting).toEqual({ status: 'none', proposalId: null });
  });

  it('counts the person who approved the run as a co-author of its payment, and refuses a stored proposal that lost it', async () => {
    const o = await org('tt133', 'trio');
    const { runId } = await postedRun(o, 'trio');
    const { proposalId } = await pay(o, runId, 'union', {}, o.admin);
    const [stored] = await rows<{ co_authors: string[] }>('SELECT co_authors FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [o.orgId, proposalId]);
    expect(stored?.co_authors).toEqual([o.owner]);
    await expect(approve(o, proposalId, o.owner)).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });
    // A proposal row written some other way without the co-author (raw SQL, staff here) is refused when it records, even by the other admin.
    await rows('UPDATE ludy_kernel.proposal SET co_authors = NULL WHERE org_id = $1 AND id = $2', [o.orgId, proposalId]);
    await expect(approve(o, proposalId, o.admin2)).rejects.toMatchObject({ code: 'HR_POSTING_MISMATCH', details: { what: 'coAuthors' } });
    expect(await voucherOf(o, runId, 'union')).toHaveLength(0);
  });

  // The matching of a bank statement line with a payment of a posted run (#2532): the amount decides, the words only rank, and nothing names a person.
  const vn = (value: string) => money(value).toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  let rowNo = 1;
  async function statement(o: Org, lines: { out?: string; in?: string; description: string }[]): Promise<string[]> {
    const rowsIn: BankStatementRow[] = lines.map((l) => ({ rowNo: rowNo++, date: '31/03/2026', description: l.description, moneyIn: normalizeStatementAmount(l.in ?? ''), moneyOut: normalizeStatementAmount(l.out ?? ''), balance: '', reference: `FT${rowNo}` }));
    const before = new Set((await rows<{ id: string }>('SELECT id FROM ludy_finance.bank_line WHERE org_id = $1', [o.orgId])).map((r) => r.id));
    await o.exec(o.owner, 'finance.bank.import', { bankAccount: '1121', filename: 'sao-ke-03.xlsx', rows: rowsIn });
    const after = await rows<{ id: string; position: number }>('SELECT id, position FROM ludy_finance.bank_line WHERE org_id = $1 ORDER BY import_id, position', [o.orgId]);
    return after.filter((r) => !before.has(r.id)).map((r) => r.id);
  }
  const matchOf = (o: Org, bankLineId: string, user = o.owner) => o.query<BankPayrollMatch>(user, 'finance.bank.payroll_match', { bankLineId });

  it('shows the payment a money-out line equals: by the amount, the words of the description only rank it, and no person is named', async () => {
    const o = await org('tt133', 'solo');
    const { runId, totals } = await postedRun(o);
    const insurance = money(totals.employeeInsurance).plus(totals.employerInsurance).toFixed(0);
    const [net, wording, plain, other, inbound] = await statement(o, [
      { out: vn(totals.net), description: 'CK TRA LUONG THANG 03' },
      { out: vn(insurance), description: 'Nop BHXH T03' },
      { out: vn(totals.pit), description: 'Giao dich' },
      { out: '1.234.567', description: 'Chuyen khoan' },
      { in: vn(totals.net), description: 'Hoan tien' },
    ]) as [string, string, string, string, string];
    expect(await matchOf(o, net)).toEqual({ bankLineId: net, date: '2026-03-31', candidates: [{ runId, month: MONTH, kind: 'net_pay', amount: money(totals.net).toFixed(0), reason: 'amount_note' }] });
    expect((await matchOf(o, wording)).candidates).toEqual([{ runId, month: MONTH, kind: 'insurance', amount: insurance, reason: 'amount_note' }]);
    // No words that name the payment: the amount alone is the reason.
    expect((await matchOf(o, plain)).candidates).toEqual([{ runId, month: MONTH, kind: 'tax', amount: money(totals.pit).toFixed(0), reason: 'amount' }]);
    // An amount nothing owes, and a money-in line, have no candidate.
    expect((await matchOf(o, other)).candidates).toEqual([]);
    expect((await matchOf(o, inbound)).candidates).toEqual([]);
    // A candidate carries these keys and no others, so nothing in it can name a person.
    for (const c of (await matchOf(o, net)).candidates) expect(Object.keys(c).sort()).toEqual(['amount', 'kind', 'month', 'reason', 'runId']);
  });

  it('stops offering a payment once it is asked for or recorded, and a member, a viewer and another org see nothing of it', async () => {
    const o = await org('tt133', 'solo');
    const { runId, totals } = await postedRun(o);
    const [line, second] = await statement(o, [{ out: vn(totals.net), description: 'Tra luong' }, { out: vn(totals.net), description: 'Tra luong lan 2' }]) as [string, string];
    expect((await matchOf(o, line)).candidates).toHaveLength(1);
    // Asked for with the line: the line is proposed, and the same payment is not offered to the other line either.
    const { proposalId } = await pay(o, runId, 'net_pay', { bankLineId: line });
    expect((await matchOf(o, line)).candidates).toEqual([]);
    expect((await matchOf(o, second)).candidates).toEqual([]);
    await approve(o, proposalId);
    expect((await matchOf(o, line)).candidates).toEqual([]);
    expect((await matchOf(o, second)).candidates).toEqual([]);
    // Only owners and admins ask for a payment, so only they are shown the candidates.
    // (a standard org keeps its admin and member; the owner alone is the whole of a solo one)
    const team = await org('tt133', 'standard');
    await expect(matchOf(team, randomUUID(), team.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(matchOf(team, line)).rejects.toMatchObject({ code: 'BANK_LINE_NOT_FOUND' });
  });

  it('does not offer a payment of a run whose posting was reversed (#2854)', async () => {
    const o = await org('tt133', 'solo');
    const { runId, totals } = await postedRun(o);
    const [line] = (await statement(o, [{ out: vn(totals.net), description: 'Tra luong' }])) as [string];
    expect((await matchOf(o, line)).candidates).toHaveLength(1);
    const [posting] = await rows<{ id: string }>(
      `SELECT e.id FROM ludy_finance.journal_entry e JOIN ludy_finance.journal_voucher j ON j.org_id = e.org_id AND j.id = e.source_id AND e.source_type = 'finance.journal_voucher'
        WHERE j.org_id = $1 AND j.payroll_run_id = $2 AND e.reverses_entry_id IS NULL`,
      [o.orgId, runId],
    );
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: posting?.id, entryDate: '2026-03-31', reason: 'Lập lại bảng lương' } },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(o, asked.proposalId);
    // The run is still approved and hr still offers its amounts, so it is the finance filter on the reversed posting that hides the candidate.
    expect((await rows<{ status: string }>('SELECT status FROM ludy_hr.payroll_run WHERE org_id = $1 AND id = $2', [o.orgId, runId]))[0]?.status).toBe('approved');
    expect(await o.query<HrRunPaymentAmounts[]>(o.owner, 'hr.payroll.payment.amounts', { runIds: [runId] })).toHaveLength(1);
    expect((await matchOf(o, line)).candidates).toEqual([]);
  });

  // Reverses one journal entry through the ordinary path: a proposal of finance.journal.reverse that the owner approves.
  async function reverseEntry(o: Org, entryId: string | undefined, date = '2026-03-31') {
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId, entryDate: date, reason: 'Lập lại' } },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(o, asked.proposalId);
  }
  const postingEntry = async (o: Org, runId: string) =>
    (
      await rows<{ id: string }>(
        `SELECT e.id FROM ludy_finance.journal_entry e JOIN ludy_finance.journal_voucher j ON j.org_id = e.org_id AND j.id = e.source_id AND e.source_type = 'finance.journal_voucher'
          WHERE j.org_id = $1 AND j.payroll_run_id = $2 AND e.reverses_entry_id IS NULL`,
        [o.orgId, runId],
      )
    )[0]?.id;
  const paymentEntry = async (o: Org, voucherId: string) =>
    (await rows<{ id: string }>(`SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1 AND source_type = 'finance.cash_voucher' AND source_id = $2 AND reverses_entry_id IS NULL`, [o.orgId, voucherId]))[0]?.id;

  it('refuses a payment request, and the record of a request made before, once the posting of the run was reversed, and records nothing (#2854)', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    // Asked while the posting stood: it waits for approval.
    const waiting = await pay(o, runId, 'tax');
    await reverseEntry(o, await postingEntry(o, runId));
    // A new request is refused, and so is the approval of the one that was waiting: the posting it rests on is gone.
    await expect(pay(o, runId, 'net_pay')).rejects.toMatchObject({ code: 'HR_PAYMENT_POSTING_REVERSED', status: 409 });
    await expect(approve(o, waiting.proposalId)).rejects.toMatchObject({ code: 'HR_PAYMENT_POSTING_REVERSED' });
    expect(await voucherOf(o, runId, 'tax')).toHaveLength(0);
    expect(await voucherOf(o, runId, 'net_pay')).toHaveLength(0);
  });

  it('lets the same run and kind be recorded again once its payment voucher was reversed, and still refuses a second live voucher of it, in the command and in the table (#2854)', async () => {
    const o = await org('tt133', 'solo');
    const { runId, totals } = await postedRun(o);
    const first = await approve(o, (await pay(o, runId, 'net_pay')).proposalId);
    const [firstVoucher] = await voucherOf(o, runId, 'net_pay');
    // A live voucher holds the kind: refused by the command, and by the table for a row written some other way (a raw insert, whatever its proposal).
    await expect(pay(o, runId, 'net_pay')).rejects.toMatchObject({ code: 'HR_PAYMENT_DONE' });
    const other = (await pay(o, runId, 'union')).proposalId;
    const insert = (proposal: string) =>
      rows(
        `INSERT INTO ludy_finance.cash_voucher (org_id, voucher_type, number, voucher_date, cash_account, description, amount, proposal_id, payroll_run_id, payroll_payment_kind)
         VALUES ($1, 'bank_debit', 0, '2026-03-31', '1121', 'chi', 1000, $2, $3, 'net_pay')`,
        [o.orgId, proposal, runId],
      );
    await expect(insert(other)).rejects.toMatchObject({ code: '23505', constraint: 'cash_voucher_payroll_payment_uq' });
    // The voucher is reversed (its entry has a reversal): the kind is free, so the payment is asked for and recorded again, and the new voucher is the live one.
    await reverseEntry(o, await paymentEntry(o, firstVoucher?.id as string));
    const again = await approve(o, (await pay(o, runId, 'net_pay')).proposalId);
    expect(again.voucherId).not.toBe(first.voucherId);
    const vouchers = await voucherOf(o, runId, 'net_pay');
    expect(vouchers).toHaveLength(2);
    expect(vouchers.every((v) => money(v.amount).equals(money(totals.net)))).toBe(true);
    // Two live vouchers of one run and kind are still refused: the second record is HR_PAYMENT_DONE, and a raw insert is the table's unique violation.
    await expect(pay(o, runId, 'net_pay')).rejects.toMatchObject({ code: 'HR_PAYMENT_DONE' });
    await expect(insert(other)).rejects.toMatchObject({ code: '23505', constraint: 'cash_voucher_payroll_payment_uq' });
    // The same goes for another kind of the same run: it was never held.
    expect(await voucherOf(o, runId, 'tax')).toHaveLength(0);
  });

  it('offers a payment again to a money-out line once its voucher was reversed: a reversed voucher does not hold its kind for the matching either (#2854)', async () => {
    const o = await org('tt133', 'solo');
    const { runId, totals } = await postedRun(o);
    const [first, second] = (await statement(o, [{ out: vn(totals.net), description: 'Tra luong' }, { out: vn(totals.net), description: 'Tra luong lan 2' }])) as [string, string];
    await approve(o, (await pay(o, runId, 'net_pay', { bankLineId: first })).proposalId);
    // Recorded: the payment is not offered to the other line.
    expect((await matchOf(o, second)).candidates).toEqual([]);
    const [voucher] = await voucherOf(o, runId, 'net_pay');
    await reverseEntry(o, await paymentEntry(o, voucher?.id as string));
    // Reversed: the kind is free again, so the other line is offered the payment.
    expect((await matchOf(o, second)).candidates).toHaveLength(1);
  });

  it('shows a reversed payment as not recorded on the card of the month, so the step is offered and can be recorded again (#2854)', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    await approve(o, (await pay(o, runId, 'net_pay')).proposalId);
    expect((await settlementOf(o, runId)).payments.net_pay).toEqual({ status: 'recorded', proposalId: null });
    const [voucher] = await voucherOf(o, runId, 'net_pay');
    await reverseEntry(o, await paymentEntry(o, voucher?.id as string));
    // The reversed voucher no longer counts: the card offers the step again (no recorded status, no proposal waiting), and the other kinds are untouched.
    expect((await settlementOf(o, runId)).payments.net_pay).toEqual({ status: 'none', proposalId: null });
    const again = await pay(o, runId, 'net_pay');
    expect((await settlementOf(o, runId)).payments.net_pay).toEqual({ status: 'pending', proposalId: again.proposalId });
    await approve(o, again.proposalId);
    expect((await settlementOf(o, runId)).payments.net_pay).toEqual({ status: 'recorded', proposalId: null });
    expect((await settlementOf(o, runId)).payments.tax).toEqual({ status: 'none', proposalId: null });
  });

  it('posts a run again after its posting was reversed, then pays it, and still refuses two live postings of one run, in the command and in the table (#2931)', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    const [first] = await rows<{ id: string }>('SELECT id FROM ludy_finance.journal_voucher WHERE org_id = $1 AND payroll_run_id = $2', [o.orgId, runId]);
    const insertPosting = () =>
      rows(
        `INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, payroll_run_id) SELECT org_id, voucher_date, description, proposal_id, payroll_run_id FROM ludy_finance.journal_voucher WHERE id = $1`,
        [first?.id],
      );
    // A live posting holds the run: a new request is refused, and so is a row written some other way.
    await expect(ask(o, runId, o.owner)).rejects.toMatchObject({ code: 'HR_POSTING_DONE' });
    await expect(insertPosting()).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_payroll_run_uq' });
    // Reversed: the card says so, payments are refused, and the posting can be asked for again.
    await reverseEntry(o, await postingEntry(o, runId));
    expect((await settlementOf(o, runId)).posting).toEqual({ status: 'reversed', proposalId: null });
    await expect(pay(o, runId, 'net_pay')).rejects.toMatchObject({ code: 'HR_PAYMENT_POSTING_REVERSED' });
    const again = await ask(o, runId, o.owner);
    expect((await settlementOf(o, runId)).posting).toEqual({ status: 'pending', proposalId: again.proposalId });
    // One request at a time, also after a reversal.
    await expect(ask(o, runId, o.owner)).rejects.toMatchObject({ code: 'HR_POSTING_OPEN' });
    const second = await approve(o, again.proposalId);
    expect(second.voucherId).not.toBe(first?.id);
    expect((await settlementOf(o, runId)).posting).toEqual({ status: 'posted', proposalId: null });
    expect(await rows('SELECT id FROM ludy_finance.journal_voucher WHERE org_id = $1 AND payroll_run_id = $2', [o.orgId, runId])).toHaveLength(2);
    // The run is payable again, against the posting that stands.
    const paid = await approve(o, (await pay(o, runId, 'net_pay')).proposalId);
    expect(paid.voucherId).toBeTruthy();
    expect((await settlementOf(o, runId)).payments.net_pay).toEqual({ status: 'recorded', proposalId: null });
    // Two live postings of one run are still refused, now by the new one.
    await expect(ask(o, runId, o.owner)).rejects.toMatchObject({ code: 'HR_POSTING_DONE' });
    await expect(insertPosting()).rejects.toMatchObject({ code: '23505', constraint: 'journal_voucher_payroll_run_uq' });
  });

  it('makes a writer of a run wait while another holds the posting slot of that run, once an earlier posting was reversed (the advisory lock of 20261227014500, held alone so no other lock explains the wait) (#2931)', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    const [voucher] = await rows<{ id: string }>('SELECT id FROM ludy_finance.journal_voucher WHERE org_id = $1 AND payroll_run_id = $2', [o.orgId, runId]);
    await reverseEntry(o, await postingEntry(o, runId));
    // The writer copies the reversed voucher (its proposal passes the effect check) for the same run.
    const insert = (c: pg.Client) =>
      c.query(
        `INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description, proposal_id, payroll_run_id) SELECT org_id, voucher_date, description, proposal_id, payroll_run_id FROM ludy_finance.journal_voucher WHERE id = $1`,
        [voucher?.id],
      );
    const holder = new pg.Client({ connectionString: adminUrl });
    const writer = new pg.Client({ connectionString: adminUrl });
    await Promise.all([holder.connect(), writer.connect()]);
    try {
      // The holder takes only the slot's advisory key (the number series and the unique keys are not touched), as a first writer would in the trigger.
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_finance.journal_voucher_payroll_slot:' || $1::text || ':' || $2::text, 0))`, [o.orgId, runId]);
      await writer.query('BEGIN');
      let finished = false;
      const waiting = insert(writer).then(() => {
        finished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 600));
      // Only the slot lock can hold the writer here.
      expect(finished).toBe(false);
      await holder.query('ROLLBACK');
      await waiting;
      expect(finished).toBe(true);
      await writer.query('ROLLBACK');
    } finally {
      await Promise.all([holder, writer].map((c) => c.query('ROLLBACK').catch(() => undefined)));
      await Promise.all([holder.end(), writer.end()]);
    }
  });

  it('makes two writers of one run and kind take turns even when their voucher types differ (the lock of 20261212114500; voucher numbers are locked per type, so only this lock holds them), and does not hold another kind (#2854)', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    // A proposal holds one voucher, so each writer has its own proposal.
    const proposals = { first: (await pay(o, runId, 'union')).proposalId, second: (await pay(o, runId, 'insurance')).proposalId, third: (await pay(o, runId, 'tax')).proposalId };
    const insert = (c: pg.Client, type: 'cash_payment' | 'bank_debit', kind: string, proposal: string) =>
      c.query(
        `INSERT INTO ludy_finance.cash_voucher (org_id, voucher_type, number, voucher_date, cash_account, description, amount, proposal_id, payroll_run_id, payroll_payment_kind)
         VALUES ($1, $2, 0, '2026-03-31', $3, 'chi', 1000, $4, $5, $6)`,
        [o.orgId, type, type === 'cash_payment' ? '1111' : '1121', proposal, runId, kind],
      );
    const first = new pg.Client({ connectionString: adminUrl });
    const second = new pg.Client({ connectionString: adminUrl });
    const third = new pg.Client({ connectionString: adminUrl });
    await Promise.all([first.connect(), second.connect(), third.connect()]);
    try {
      // The first writer holds the (run, net_pay) slot without committing.
      await first.query('BEGIN');
      await insert(first, 'cash_payment', 'net_pay', proposals.first);
      // Another kind of the same run, of yet another voucher type, goes through at once.
      await third.query('BEGIN');
      await insert(third, 'bank_debit', 'tax', proposals.third);
      await third.query('ROLLBACK');
      // The same kind with another voucher type waits for the first writer.
      await second.query('BEGIN');
      let finished = false;
      const waiting = insert(second, 'bank_debit', 'net_pay', proposals.second).then(() => {
        finished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(finished).toBe(false);
      // The first writer lets go (it would never commit a voucher without its entry anyway): the second goes on.
      await first.query('ROLLBACK');
      await waiting;
      expect(finished).toBe(true);
      await second.query('ROLLBACK');
    } finally {
      await Promise.all([first, second, third].map((c) => c.query('ROLLBACK').catch(() => undefined)));
      await Promise.all([first.end(), second.end(), third.end()]);
    }
  });

  it('offers amounts equal to the obligations of the run\'s entry, by kind: what the query adds up is what the payment will ask for', async () => {
    const o = await org('tt133', 'solo');
    const { runId } = await postedRun(o);
    const [got] = await o.query<HrRunPaymentAmounts[]>(o.owner, 'hr.payroll.payment.amounts', { runIds: [runId] });
    expect(got?.month).toBe(MONTH);
    for (const kind of ['net_pay', 'insurance', 'union', 'tax'] as const) {
      const { proposalId } = await pay(o, runId, kind);
      await approve(o, proposalId);
      const [voucher] = await voucherOf(o, runId, kind);
      expect(got?.amounts[kind], kind).toBe(voucher?.amount);
    }
    // A draft run, an unknown id and a real posted run of another org are not offered.
    const draft = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-04' });
    const other = await org('tt133', 'solo');
    const { runId: otherRun } = await postedRun(other);
    expect(await o.query<HrRunPaymentAmounts[]>(o.owner, 'hr.payroll.payment.amounts', { runIds: [draft.runId as string, randomUUID(), otherRun] })).toEqual([]);
    expect(await other.query<HrRunPaymentAmounts[]>(other.owner, 'hr.payroll.payment.amounts', { runIds: [otherRun] })).toHaveLength(1);
    const team = await org('tt133', 'standard');
    await expect(team.query(team.member, 'hr.payroll.payment.amounts', { runIds: [runId] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('maps only the (run, kind) 23505 violation on payroll voucher insert to HR_PAYMENT_DONE, and lets other 23505 violations surface (#2793)', async () => {
    const o = await org('tt133', 'trio');
    const { runId } = await postedRun(o, 'trio');
    const first = await pay(o, runId, 'tax', {}, o.admin);
    // A second pending proposal of the same (run, kind), as if created before the open-proposal check saw the first: both pass checkPayable while the slot lock holds them, and the second hits cash_voucher_payroll_payment_uq on insert.
    const [cloned] = await rows<{ id: string }>(
      `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, request_input, eligible_approvers, authors, co_authors, legal_entity_id)
       SELECT org_id, kind, command, 'pending', title, payload, request_input, eligible_approvers, authors, co_authors, legal_entity_id
       FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2 RETURNING id`,
      [o.orgId, first.proposalId],
    );
    const secondId = cloned?.id as string;
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_finance.cash_voucher_payroll_slot:' || $1::text || ':' || $2::text || ':tax', 0))`,
        [o.orgId, runId],
      );
      const race = Promise.allSettled([approve(o, first.proposalId, o.admin2), approve(o, secondId, o.admin2)]);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await holder.query('ROLLBACK');
      const settled = await race;
      expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = settled.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ code: 'HR_PAYMENT_DONE', status: 409 });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await voucherOf(o, runId, 'tax')).toHaveLength(1);

    // Another 23505 on the payroll voucher insert (here, rewinding the bank_debit number series so number_allocate hits number_allocation_number_uq) is not misreported as HR_PAYMENT_DONE.
    const union = await pay(o, runId, 'union', {}, o.admin);
    await rows(`UPDATE ludy_kernel.number_series SET next_number = 1 WHERE org_id = $1 AND doc_type = 'finance.cash_voucher.bank_debit'`, [o.orgId]);
    const nonPayroll23505 = await approve(o, union.proposalId, o.admin2).then(
      () => null,
      (err: { code?: string; status?: number; details?: Record<string, unknown> }) => err,
    );
    expect(nonPayroll23505).not.toBeNull();
    expect(nonPayroll23505?.code).not.toBe('HR_PAYMENT_DONE');
    expect(nonPayroll23505).toMatchObject({ code: 'CONFLICT', status: 409, details: { constraint: 'number_allocation_number_uq' } });
    expect(await voucherOf(o, runId, 'union')).toHaveLength(0);

    // Restoring the series lets the union payment record cleanly; a settled bank line on a payroll payment still surfaces BANK_LINE_MATCHED rather than HR_PAYMENT_DONE.
    await rows(`UPDATE ludy_kernel.number_series SET next_number = 2 WHERE org_id = $1 AND doc_type = 'finance.cash_voucher.bank_debit'`, [o.orgId]);
    await expect(approve(o, union.proposalId, o.admin2)).resolves.toMatchObject({ voucherId: expect.any(String) });
  });

  it('orders payroll payment vouchers with ordinary vouchers in kernel.proposal.approve_many so numbering locks run in VOUCHER_TYPES + id order (#2793)', async () => {
    const o = await org('tt133', 'trio');
    const { runId } = await postedRun(o, 'trio');
    const requestPlain = (input: Record<string, unknown>) =>
      rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.voucher.record', input }, { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() });
    // Create ordinary bank_debit BEFORE payroll bank_debit so ordinaryBankDebit.id < payrollBankDebit.id (uuid_v7), then submit payrollBankDebit first in the batch.
    const ordinaryBankDebit = await requestPlain({ type: 'bank_debit', date: '2026-03-31', cashAccount: '1121', description: 'Chi phí ngân hàng', lines: [{ account: '6422', amount: '200000' }] });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const payrollBankDebit = await pay(o, runId, 'tax', { type: 'bank_debit', cashAccount: '1121' }, o.admin);
    const payrollCashPayment = await pay(o, runId, 'union', { type: 'cash_payment', cashAccount: '1111' }, o.admin);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const ordinaryCashPayment = await requestPlain({ type: 'cash_payment', date: '2026-03-31', cashAccount: '1111', description: 'Chi phí tiền mặt', lines: [{ account: '6422', amount: '150000' }] });
    const ordinaryCashReceipt = await requestPlain({ type: 'cash_receipt', date: '2026-03-31', cashAccount: '1111', description: 'Thu khác', lines: [{ account: '711', amount: '100000' }] });
    const journalVoucher = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal_voucher.record',
        input: {
          date: '2026-03-31',
          description: 'Bút toán tổng hợp',
          lines: [
            { account: '6422', debit: '50000', credit: '0' },
            { account: '3388', debit: '0', credit: '50000' },
          ],
        },
      },
      { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(ordinaryBankDebit.proposalId < payrollBankDebit.proposalId).toBe(true);
    expect(payrollCashPayment.proposalId < ordinaryCashPayment.proposalId).toBe(true);

    const submitted = [
      { id: payrollBankDebit.proposalId.toUpperCase(), revision: 1 },
      { id: ordinaryBankDebit.proposalId, revision: 1 },
      { id: ordinaryCashPayment.proposalId, revision: 1 },
      { id: payrollCashPayment.proposalId, revision: 1 },
      { id: ordinaryCashReceipt.proposalId, revision: 1 },
      { id: journalVoucher.proposalId, revision: 1 },
    ];
    const bulk = await rt.execute<{ results: { id: string; outcome: string; result?: { code?: string; journalEntryId?: string } }[] }>(
      'kernel.proposal.approve_many',
      { items: submitted },
      { actor: asMfa(o.admin2), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(bulk.results.map((r) => [r.id, r.outcome])).toEqual(submitted.map((s) => [s.id, 'approved']));

    const codeByProposal = new Map(bulk.results.map((r) => [r.id.toLowerCase(), r.result?.code]));
    // Within cash_payment, payrollCashPayment.id < ordinaryCashPayment.id so payroll gets PC00001 and ordinary gets PC00002.
    expect(codeByProposal.get(payrollCashPayment.proposalId)).toBe('PC00001');
    expect(codeByProposal.get(ordinaryCashPayment.proposalId)).toBe('PC00002');
    // Within bank_debit, ordinaryBankDebit.id < payrollBankDebit.id so ordinary gets BN00001 and payroll gets BN00002 (without #2793, payrollBankDebit ran first at rank 0 and took BN00001).
    expect(codeByProposal.get(ordinaryBankDebit.proposalId)).toBe('BN00001');
    expect(codeByProposal.get(payrollBankDebit.proposalId)).toBe('BN00002');

    // Physical insertion order of journal_entry rows in this transaction confirms non-voucher -> cash_receipt -> cash_payment -> bank_debit.
    const entryIds = bulk.results.map((r) => r.result?.journalEntryId as string);
    const physicalOrder = await rows<{ id: string }>('SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY ctid', [o.orgId, entryIds]);
    const entryOf = (proposalId: string) => bulk.results.find((r) => r.id.toLowerCase() === proposalId.toLowerCase())?.result?.journalEntryId;
    expect(physicalOrder.map((e) => e.id)).toEqual([
      entryOf(journalVoucher.proposalId),
      entryOf(ordinaryCashReceipt.proposalId),
      entryOf(payrollCashPayment.proposalId),
      entryOf(ordinaryCashPayment.proposalId),
      entryOf(ordinaryBankDebit.proposalId),
      entryOf(payrollBankDebit.proposalId),
    ]);
  });

  it('warns on an ordinary payment voucher debiting a payroll payable only while a pay-run payment of that liability is pending or recorded, and leaves finance.payroll_payment.record unaffected (#2793)', async () => {
    const o = await org('tt133', 'trio');
    const branch = await withAdmin(async (c) => {
      const { rows: created } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh phía Nam', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      );
      return created[0]?.id as string;
    });
    const { runId } = await postedRun(o, 'trio');
    const plainVoucher = (lines: { account: string; amount: string }[], extra: Record<string, unknown> = {}, user = o.member) =>
      rt.execute<{ proposalId: string }>(
        'kernel.proposal.request',
        { command: 'finance.voucher.record', input: { type: 'bank_debit', date: '2026-03-31', cashAccount: '1121', description: 'Chi tay công nợ lương', lines, ...extra } },
        { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
    const checksOf = async (proposalId: string) =>
      (await rows<{ checks: { id: string; status: string; code?: string; params?: Record<string, string> }[] | null }>(
        `SELECT payload -> 'checks' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [o.orgId, proposalId],
      ))[0]?.checks ?? [];

    // (b) Before any pay-run payment is pending or recorded, an ordinary voucher debiting 334 raises no warning.
    const beforeAny = await plainVoucher([{ account: '334', amount: '500000' }]);
    expect(await checksOf(beforeAny.proposalId)).toEqual([]);

    // (a) Once net_pay is pending, an ordinary voucher debiting 334 carries anomaly_payroll.active_payment, is held out of bulk approval, and still approves individually under four-eyes.
    const pendingNet = await pay(o, runId, 'net_pay', {}, o.admin);
    const whilePending = await plainVoucher([{ account: '334', amount: '500000' }]);
    expect(await checksOf(whilePending.proposalId)).toEqual([
      expect.objectContaining({ id: 'anomaly_payroll', status: 'warn', code: 'anomaly_payroll.active_payment', params: { accounts: '334' } }),
    ]);
    const inboxDetail = await rt.query<{ warnChecks: number; anomalyChecks: number; failedChecks: number }>('kernel.inbox.get', { id: whilePending.proposalId }, { actor: asUser(o.admin), orgId: o.orgId });
    expect(inboxDetail).toMatchObject({ warnChecks: 1, anomalyChecks: 1, failedChecks: 0 });
    expect(JSON.stringify(inboxDetail)).not.toMatch(/canary/i);
    const bulk = await rt.execute<{ results: { id: string; outcome: string; code?: string }[] }>(
      'kernel.proposal.approve_many',
      { items: [{ id: whilePending.proposalId, revision: 1 }] },
      { actor: asMfa(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(bulk.results).toEqual([expect.objectContaining({ id: whilePending.proposalId, outcome: 'refused', code: 'BULK_NOT_ALLOWED' })]);
    await expect(approve(o, whilePending.proposalId, o.admin)).resolves.toMatchObject({ voucherId: expect.any(String) });

    // Unsettled payroll kinds (3382 union), TT133 deposits (3386), inflows (cash_receipt) and another legal entity raise nothing while only net_pay is pending in the default entity.
    expect(await checksOf((await plainVoucher([{ account: '3382', amount: '100000' }])).proposalId)).toEqual([]);
    expect(await checksOf((await plainVoucher([{ account: '3386', amount: '100000' }])).proposalId)).toEqual([]);
    expect(await checksOf((await plainVoucher([{ account: '334', amount: '100000' }], { type: 'cash_receipt', cashAccount: '1111' })).proposalId)).toEqual([]);
    expect(await checksOf((await plainVoucher([{ account: '334', amount: '100000' }], { legalEntityId: branch }, o.owner)).proposalId)).toEqual([]);

    // Recording net_pay keeps the warning active on plain vouchers debiting 334.
    const recordedNet = await approve(o, pendingNet.proposalId, o.admin2);
    const whileRecorded = await plainVoucher([{ account: '334', amount: '250000' }], { type: 'cash_payment', cashAccount: '1111' });
    expect(await checksOf(whileRecorded.proposalId)).toEqual([
      expect.objectContaining({ id: 'anomaly_payroll', status: 'warn', code: 'anomaly_payroll.active_payment', params: { accounts: '334' } }),
    ]);

    // (c) finance.payroll_payment.record itself never receives anomaly_payroll, even when other payroll payments exist or after reversing and re-requesting the same kind.
    const taxPayment = await pay(o, runId, 'tax', {}, o.admin);
    expect(await checksOf(taxPayment.proposalId)).toEqual([]);
    await expect(approve(o, taxPayment.proposalId, o.admin2)).resolves.toMatchObject({ voucherId: expect.any(String) });

    // (b) Reversing the recorded net_pay voucher frees the liability, so a plain voucher debiting 334 raises no warning again, while tax (3335, still recorded) warns.
    const askedReversal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: recordedNet.journalEntryId, entryDate: '2026-03-31', reason: 'Lập lại' } },
      { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(o, askedReversal.proposalId, o.admin2);
    expect(await checksOf((await plainVoucher([{ account: '334', amount: '250000' }])).proposalId)).toEqual([]);
    expect(await checksOf((await plainVoucher([{ account: '3335', amount: '100000' }])).proposalId)).toEqual([
      expect.objectContaining({ id: 'anomaly_payroll', status: 'warn', code: 'anomaly_payroll.active_payment', params: { accounts: '3335' } }),
    ]);
    const netAgain = await pay(o, runId, 'net_pay', {}, o.admin);
    expect(await checksOf(netAgain.proposalId)).toEqual([]);
    await expect(approve(o, netAgain.proposalId, o.admin2)).resolves.toMatchObject({ voucherId: expect.any(String) });

    // Under TT99, 3386 is unemployment insurance, so a pending insurance payment warns when a plain voucher debits 3386.
    const o99 = await org('tt99', 'solo');
    const posted99 = await postedRun(o99);
    // The bank account is a TT99 one (112): TT133's 1121 is not in the TT99 chart, which the voucher's accounts are now checked against (#1403).
    await pay(o99, posted99.runId, 'insurance', { cashAccount: '112' });
    const plain99 = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.voucher.record', input: { type: 'bank_debit', date: '2026-03-31', cashAccount: '112', description: 'Nộp bảo hiểm tay', lines: [{ account: '3386', amount: '100000' }] } },
      { actor: asUser(o99.owner), orgId: o99.orgId, idempotencyKey: randomUUID() },
    );
    const [checks99] = await rows<{ checks: { code?: string; params?: Record<string, string> }[] }>(
      `SELECT payload -> 'checks' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
      [o99.orgId, plain99.proposalId],
    );
    expect(checks99?.checks).toEqual([expect.objectContaining({ code: 'anomaly_payroll.active_payment', params: { accounts: '3386' } })]);
  });

  it('batches finance.bank.payroll_matches with parity against single-line payroll_match and enforces cross-org isolation (#8170)', async () => {
    const o = await org('tt133', 'trio');
    const otherOrg = await org('tt133', 'solo');
    const { totals } = await postedRun(o, 'trio');
    const otherPosted = await postedRun(otherOrg);
    const insurance = money(totals.employeeInsurance).plus(totals.employerInsurance).toFixed(0);
    const [netLine, insLine, plainLine, otherAmtLine, inflowLine] = await statement(o, [
      { out: vn(totals.net), description: 'CK TRA LUONG THANG 03' },
      { out: vn(insurance), description: 'Nop BHXH T03' },
      { out: vn(totals.net), description: 'Chuyen khoan' },
      { out: '123456', description: 'Phi dich vu' },
      { in: vn(totals.net), description: 'Thu tien khach hang' },
    ]);
    const [otherOrgLine] = await statement(otherOrg, [
      { out: vn(otherPosted.totals.net), description: 'CK TRA LUONG THANG 03' },
    ]);

    const ids = [netLine as string, insLine as string, plainLine as string, otherAmtLine as string, inflowLine as string];
    const singleResults = await Promise.all(ids.map((id) => matchOf(o, id, o.owner)));
    // Include duplicate uppercase ID and cross-org line ID: duplicate is deduplicated, cross-org ID is omitted.
    const batched = await o.query<BankPayrollMatches>(o.owner, 'finance.bank.payroll_matches', {
      bankLineIds: [...ids, (netLine as string).toUpperCase(), otherOrgLine as string],
    });

    expect(batched.matches).toEqual(singleResults);
    expect(batched.matches.find((m) => m.bankLineId === otherOrgLine)).toBeUndefined();
    expect(batched.matches[0]?.candidates[0]?.reason).toBe('amount_note');
    expect(batched.matches[2]?.candidates[0]?.reason).toBe('amount');
    expect(batched.matches[3]?.candidates).toEqual([]);
    expect(batched.matches[4]?.candidates).toEqual([]);
    // Non-manager member is forbidden from calling batched payroll_matches.
    await expect(o.query(o.member, 'finance.bank.payroll_matches', { bankLineIds: ids })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

});
