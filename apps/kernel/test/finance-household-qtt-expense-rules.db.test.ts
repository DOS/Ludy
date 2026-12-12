// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Decree 68 Art. 6.1-6.2 expense deductibility rules and audited per-line confirm/override on 02/CNKD-TNCN-QTT (#6782).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { HouseholdProfileView, HouseholdQtt, HouseholdQttExpenseOverrideResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('household QTT Decree 68 expense rules and audited overrides (#6782)', () => {
  const dbName = `ludy_test_household_qtt_exp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@household-exp.test`, name: null });

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; household: string };

  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Hộ Kinh Doanh ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [orgId, adminUser]);
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]);
    });
    const household = randomUUID();
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Hộ kinh doanh Minh Anh', 'household', $3)", [
        orgId,
        household,
        owner,
      ]),
    );
    await rt.execute<HouseholdProfileView>(
      'finance.household.profile_set',
      {
        legalEntityId: household,
        effectiveFrom: '2026-01-01',
        taxGroup: 3,
        pitMethod: 'income',
        trades: ['goods'],
        einvoiceRegistered: false,
        representativeName: 'Nguyễn Minh Anh',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    return { orgId, owner, admin: adminUser, member, viewer, household };
  }

  async function entry(
    o: Org,
    date: string,
    description: string,
    lines: Array<[string, number, number]>,
    sourceType = 'finance.bank_match',
  ): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        const id = (
          await a.query<{ id: string }>(
            'INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
            [o.orgId, date, description, sourceType, randomUUID(), o.household],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const [account, debit, credit] of lines) {
          await a.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, $3, $4, $5, $6)', [
            o.orgId,
            id,
            no++,
            account,
            debit,
            credit,
          ]);
        }
        await a.query('COMMIT');
        return id;
      } catch (err) {
        await a.query('ROLLBACK');
        throw err;
      }
    });
  }

  const qtt = (o: Org, user = o.owner) => rt.query<HouseholdQtt>('finance.household.qtt', { legalEntityId: o.household, year: 2026 }, { actor: asUser(user), orgId: o.orgId });
  const line = (w: HouseholdQtt, code: string) => w.lines.find((l) => l.code === code)?.amount;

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('flags and excludes non-deductible expenses, recalculates taxable income and PIT, and persists audited confirm/override', async () => {
    const o = await org();
    // Revenue: 1,500,000,000 VND (above 1B threshold, 15% band).
    await entry(o, '2026-03-01', 'Bán hàng', [['112', 1_500_000_000, 0], ['511', 0, 1_500_000_000]]);
    // Deductible: 400M goods via bank, 4,999,999 cash (under 5M), 10M compulsory insurance for owner.
    await entry(o, '2026-04-01', 'Giá vốn chuyển khoản', [['632', 400_000_000, 0], ['112', 0, 400_000_000]]);
    await entry(o, '2026-04-02', 'Mua văn phòng phẩm tiền mặt', [['642', 4_999_999, 0], ['111', 0, 4_999_999]]);
    await entry(o, '2026-04-03', 'Đóng BHXH bắt buộc cho chủ hộ', [['642', 10_000_000, 0], ['3383', 0, 10_000_000]]);

    // Non-deductible (all 6 rules):
    const cash5mId = await entry(o, '2026-05-01', 'Mua hàng tiền mặt đúng 5 triệu', [['632', 5_000_000, 0], ['111', 0, 5_000_000]]);
    const noDocId = await entry(o, '2026-05-02', 'Chi phí không chứng từ', [['642', 3_000_000, 0], ['112', 0, 3_000_000]], 'finance.manual_unbacked');
    const ownerWageId = await entry(o, '2026-05-03', 'Chi lương chủ hộ tháng 5', [['642', 20_000_000, 0], ['334', 0, 20_000_000]]);
    const fineId = await entry(o, '2026-05-04', 'Tiền phạt chậm nộp thuế', [['811', 2_000_000, 0], ['112', 0, 2_000_000]]);
    const personalId = await entry(o, '2026-05-05', 'Chi tiêu gia đình mua tivi', [['642', 7_000_000, 0], ['112', 0, 7_000_000]]);
    const pitId = await entry(o, '2026-05-06', 'Tạm nộp thuế TNCN của hộ quý 1', [['642', 15_000_000, 0], ['3335', 0, 15_000_000]]);

    const before = await qtt(o);
    // Deductible costs: 400,000,000 + 4,999,999 + 10,000,000 = 414,999,999.
    // Excluded costs: 5M + 3M + 20M + 2M + 7M + 15M = 52,000,000.
    expect(before.excludedExpensesTotal).toBe('52000000');
    expect(before.flaggedExpenses).toHaveLength(6);
    expect(before.flaggedExpenses.map((f) => [f.entryId, f.reason, f.status])).toEqual([
      [cash5mId, 'cash_over_5m', 'excluded'],
      [noDocId, 'no_document', 'excluded'],
      [ownerWageId, 'owner_family_wages', 'excluded'],
      [fineId, 'fines', 'excluded'],
      [personalId, 'personal_expense', 'excluded'],
      [pitId, 'household_pit', 'excluded'],
    ]);
    expect(line(before, '10a')).toBe('400000000');
    expect(line(before, '10e')).toBe('14999999');
    expect(line(before, '10')).toBe('414999999');
    expect(line(before, '11')).toBe('1085000001');

    // Owner confirms exclusion on fineId, admin overrides noDocId as deductible.
    const confirmed = await rt.execute<HouseholdQttExpenseOverrideResult>(
      'finance.household.qtt_expense_override',
      { legalEntityId: o.household, year: 2026, entryId: fineId, lineNo: 1, decision: 'confirm_exclude', note: 'Đúng tiền phạt' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(confirmed.status).toBe('confirmed_excluded');

    const overridden = await rt.execute<HouseholdQttExpenseOverrideResult>(
      'finance.household.qtt_expense_override',
      { legalEntityId: o.household, year: 2026, entryId: noDocId, lineNo: 1, decision: 'override_deductible', note: 'Đã bổ sung chứng từ' },
      { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(overridden.status).toBe('overridden_deductible');

    const after = await qtt(o);
    expect(after.excludedExpensesTotal).toBe('49000000');
    expect(line(after, '10')).toBe('417999999');
    expect(line(after, '11')).toBe('1082000001');
    expect(after.flaggedExpenses.find((f) => f.entryId === fineId)?.status).toBe('confirmed_excluded');
    expect(after.flaggedExpenses.find((f) => f.entryId === noDocId)?.status).toBe('overridden_deductible');

    // Audit rows written with zero free-text PII (has_note boolean only).
    const auditRows = await admin((c) =>
      c.query<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.household.qtt_expense_override' AND outcome = 'ok' ORDER BY occurred_at, id",
        [o.orgId],
      ),
    );
    expect(auditRows.rows).toHaveLength(2);
    expect(auditRows.rows[0]?.detail).toMatchObject({ entry_id: fineId, line_no: 1, decision: 'confirm_exclude', previous_decision: null, has_note: true });
    expect(auditRows.rows[1]?.detail).toMatchObject({ entry_id: noDocId, line_no: 1, decision: 'override_deductible', previous_decision: null, has_note: true });
    expect(JSON.stringify(auditRows.rows)).not.toContain('Đúng tiền phạt');
  });

  it('enforces role checks, rejects non-human actors, and isolates tenants', async () => {
    const o1 = await org();
    const o2 = await org();
    const fineId = await entry(o1, '2026-05-04', 'Tiền phạt chậm nộp thuế', [['811', 2_000_000, 0], ['112', 0, 2_000_000]]);

    // Viewer and member cannot override.
    for (const u of [o1.viewer, o1.member]) {
      await expect(
        rt.execute(
          'finance.household.qtt_expense_override',
          { legalEntityId: o1.household, year: 2026, entryId: fineId, lineNo: 1, decision: 'override_deductible' },
          { actor: asUser(u), orgId: o1.orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    // System actor (non-human) is refused.
    await expect(
      rt.execute(
        'finance.household.qtt_expense_override',
        { legalEntityId: o1.household, year: 2026, entryId: fineId, lineNo: 1, decision: 'override_deductible' },
        { actor: { type: 'system' as const, component: 'finance.household_qtt.test' }, orgId: o1.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Tenant isolation: o2 cannot override o1's entry.
    await expect(
      rt.execute(
        'finance.household.qtt_expense_override',
        { legalEntityId: o2.household, year: 2026, entryId: fineId, lineNo: 1, decision: 'override_deductible' },
        { actor: asUser(o2.owner), orgId: o2.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'HOUSEHOLD_QTT_EXPENSE_NOT_FOUND' });
  });

  it('subtracts excluded unmapped expense lines from unmappedCosts so they are not double-counted or falsely held', async () => {
    const o = await org();
    await entry(o, '2026-03-01', 'Bán hàng', [['112', 1_500_000_000, 0], ['511', 0, 1_500_000_000]]);
    // Account 821 is unmapped in household_expense_group_map, and this line is flagged as household_pit.
    await entry(o, '2026-05-10', 'Nộp thuế TNCN của hộ', [['821', 6_000_000, 0], ['112', 0, 6_000_000]]);
    const w = await qtt(o);
    expect(w.excludedExpensesTotal).toBe('6000000');
    expect(w.unmappedCosts).toBe('0');
    expect(w.holds).toEqual([]);
  });

  it('formats cash and bank voucher references via voucherCode and detects paidInCash for cash_payment vouchers (#8355)', async () => {
    const o = await org();
    await entry(o, '2026-03-01', 'Bán hàng', [['112', 1_500_000_000, 0], ['511', 0, 1_500_000_000]]);

    const postVoucher = async (input: {
      type: 'cash_payment' | 'bank_debit';
      date: string;
      cashAccount: string;
      counterAccount: string;
      amount: string;
      description: string;
    }): Promise<void> => {
      const req = await rt.execute<{ proposalId: string }>(
        'kernel.proposal.request',
        {
          command: 'finance.voucher.record',
          input: {
            type: input.type,
            date: input.date,
            cashAccount: input.cashAccount,
            partyId: null,
            description: input.description,
            lines: [{ account: input.counterAccount, amount: input.amount }],
            legalEntityId: o.household,
          },
        },
        { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
      const detail = await rt.query<{ revision: number }>(
        'kernel.inbox.get',
        { id: req.proposalId },
        { actor: asUser(o.owner), orgId: o.orgId },
      );
      await rt.execute(
        'kernel.proposal.approve',
        { id: req.proposalId, revision: detail.revision },
        { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
      );
    };

    // Real cash_payment voucher >= 5M: reference must be PC00001 and flagged cash_over_5m.
    await postVoucher({
      type: 'cash_payment',
      date: '2026-06-01',
      cashAccount: '111',
      counterAccount: '642',
      amount: '6000000',
      description: 'Chi mua vật tư tiền mặt',
    });

    // Real bank_debit voucher paying a fine: reference must be BN00001 (never PC-1) and flagged fines only.
    await postVoucher({
      type: 'bank_debit',
      date: '2026-06-02',
      cashAccount: '112',
      counterAccount: '811',
      amount: '5500000',
      description: 'Nộp tiền phạt vi phạm hành chính',
    });

    const w = await qtt(o);
    expect(w.flaggedExpenses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reference: 'PC00001', reason: 'cash_over_5m', amount: '6000000' }),
        expect.objectContaining({ reference: 'BN00001', reason: 'fines', amount: '5500000' }),
      ]),
    );
    expect(w.flaggedExpenses.find((f) => f.reference === 'BN00001' && f.reason === 'cash_over_5m')).toBeUndefined();
  });
});
