// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 1 (#11385): PG17 DB integration tests for Project Cash Advance (TK 141) Engine,
// Atomic Receipt Settlement into Live Margin (Zero Double-Counting), Cash Return, and Finance Bridge:
//   - Standalone Finance-OFF lifecycle: create, update, cancel, partial & full receipt settlement,
//     overspend reimbursement, cash return, overdue detection, and exact zero-double-count math on
//     openAdvanceAmount / expenseTotalAmount / totalActualCostAmount / committedExposureAmount / grossMarginAmount
//   - Atomic cost alert tier transitions when settling a receipt crosses 80% / 100% of project budget
//   - Advance-linked project_expense lock (409 PROJECT_EXPENSE_LINKED_ADVANCE_SETTLEMENT on update/delete/propose/reset)
//   - Project budgetCurrency lock while active cash advances exist
//   - Finance-OFF 404 MODULE_OFF on bridge commands and financeEnabled=false on live_finance_status
//   - Finance-ON R3 proposal round-trip: propose_finance_advance -> approve TK 141 disbursement ->
//     live_finance_status shows disbursed + voucher/journal IDs -> settle_expense -> propose_finance_settlement ->
//     approve expense claim -> live_finance_status reflects approved claim + settlement journal entry
//   - link_finance_advance recipient/amount/duplicate checks; non-VND (USD) FX exchangeRate enforcement & decimal.js conversion
//   - Non-manager RBAC 403 and money redaction.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectCashAdvanceGetResult,
  zProjectCashAdvanceLinkFinanceAdvanceResult,
  zProjectCashAdvanceListResult,
  zProjectCashAdvanceLiveFinanceStatusResult,
  zProjectCashAdvanceMutateResult,
  zProjectCashAdvanceProposeFinanceAdvanceResult,
  zProjectCashAdvanceProposeFinanceSettlementResult,
  zProjectCashAdvanceRecordCashReturnResult,
  zProjectCashAdvanceResetFinanceLinkResult,
  zProjectCashAdvanceSettleExpenseResult,
  type EmployeeAdvanceView,
  type ProjectCashAdvanceGetResult,
  type ProjectCashAdvanceLinkFinanceAdvanceResult,
  type ProjectCashAdvanceListResult,
  type ProjectCashAdvanceLiveFinanceStatusResult,
  type ProjectCashAdvanceMutateResult,
  type ProjectCashAdvanceProposeFinanceAdvanceResult,
  type ProjectCashAdvanceProposeFinanceSettlementResult,
  type ProjectCashAdvanceRecordCashReturnResult,
  type ProjectCashAdvanceResetFinanceLinkResult,
  type ProjectCashAdvanceSettleExpenseResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import {
  computeAdvanceOpenRemaining,
  convertAdvanceAmountToBookCurrency,
  projectsCommands,
  projectsQueries,
} from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnToday(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

describe('Wave 36C Slice 1: pure cash-advance math helpers', () => {
  it('computes open remaining balance accurately across partial settlement, cash return, overspend, and terminal states', () => {
    expect(
      computeAdvanceOpenRemaining({
        status: 'open',
        amount: '10000000.0000',
        settled_expense_amount: '0.0000',
        returned_cash_amount: '0.0000',
        overspend_reimbursed_amount: '0.0000',
      }).toFixed(4),
    ).toBe('10000000.0000');

    expect(
      computeAdvanceOpenRemaining({
        status: 'partially_settled',
        amount: '10000000.0000',
        settled_expense_amount: '6500000.0000',
        returned_cash_amount: '1500000.0000',
        overspend_reimbursed_amount: '0.0000',
      }).toFixed(4),
    ).toBe('2000000.0000');

    expect(
      computeAdvanceOpenRemaining({
        status: 'settled',
        amount: '10000000.0000',
        settled_expense_amount: '12000000.0000',
        returned_cash_amount: '0.0000',
        overspend_reimbursed_amount: '2000000.0000',
      }).toFixed(4),
    ).toBe('0.0000');

    expect(
      computeAdvanceOpenRemaining({
        status: 'cancelled',
        amount: '10000000.0000',
        settled_expense_amount: '0.0000',
        returned_cash_amount: '0.0000',
        overspend_reimbursed_amount: '0.0000',
      }).toFixed(4),
    ).toBe('0.0000');
  });

  it('converts project advance amounts to book currency with ROUND_HALF_UP using ISO minor units and requires FX rate for foreign currency', () => {
    expect(convertAdvanceAmountToBookCurrency('5000000.4000', 'VND', 'VND', undefined)).toEqual({
      bookAmount: '5000000',
      appliedRate: null,
      originalAmount: '5000000.4000',
    });
    expect(convertAdvanceAmountToBookCurrency('100.5000', 'USD', 'VND', '25450')).toEqual({
      bookAmount: '2557725',
      appliedRate: '25450',
      originalAmount: '100.5000',
    });
    expect(convertAdvanceAmountToBookCurrency('10.0000', 'USD', 'JPY', '155.43')).toEqual({
      bookAmount: '1554',
      appliedRate: '155.43',
      originalAmount: '10.0000',
    });
    expect(() => convertAdvanceAmountToBookCurrency('100.0000', 'USD', 'VND', undefined)).toThrow(DomainError);
  });
});

suite('Wave 36C Slice 1: Project Cash Advance (TK 141) Engine & Finance Bridge (#11385)', () => {
  const dbName = `ludy_test_w36c_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoFinance: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w36c-s1.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const execFull = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const execMfa = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });

  const queryFull = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtFull.query<T>(name, input, { actor: asUser(userId), orgId });

  const execNoFinance = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtNoFinance.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const queryNoFinance = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoFinance.query<T>(name, input, { actor: asUser(userId), orgId });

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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shippedFull = ['kernel', 'projects', 'finance'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...financeQueries,
      ],
    });

    const shippedNoFinance = ['kernel', 'projects'] as const;
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== financeManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoFinance }),
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoFinance,
            deployment: shippedNoFinance,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  async function seedOrgWithTeam(tag: string) {
    const owner = await person(`${tag}-owner`);
    const admin = await person(`${tag}-admin`);
    const projLead = await person(`${tag}-lead`);
    const member = await person(`${tag}-member`);
    const viewer = await person(`${tag}-viewer`);

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), `Org ${tag}`);
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, projLead, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const staffParty = await execFull<{ partyId: string }>(orgId, owner.userId, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyen Van Hung',
      email: 'hung@w36c-s1.test',
    });
    const otherStaffParty = await execFull<{ partyId: string }>(orgId, owner.userId, 'kernel.party.create', {
      kind: 'person',
      name: 'Tran Thi Lan',
      email: 'lan@w36c-s1.test',
    });

    return {
      orgId,
      owner,
      admin,
      projLead,
      member,
      viewer,
      staffPartyId: staffParty.partyId,
      otherStaffPartyId: otherStaffParty.partyId,
    };
  }

  it('proves zero double-counting across standalone Finance-OFF lifecycle, locks advance expenses and budgetCurrency, and guards non-managers', async () => {
    const env = await seedOrgWithTeam('standalone');
    const today = vnToday();

    const { projectId } = await execNoFinance<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Cong trinh noi that Q2',
        ownerUserId: env.projLead.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '10000000.00',
      },
    );

    // 1. Disbursing a 10,000,000 VND cash advance raises openAdvanceAmount ONLY, NOT totalActualCostAmount.
    //    Use past advanceDate <= past dueDate to verify overdue detection cleanly.
    const created = zProjectCashAdvanceMutateResult.parse(
      await execNoFinance<ProjectCashAdvanceMutateResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.create',
        {
          projectId,
          purpose: 'Tam ung mua vat tu thi cong dot 1',
          recipientUserId: env.member.userId,
          recipientName: 'Tran Van Thi Cong',
          amount: '10000000',
          advanceDate: '2025-01-05',
          dueDate: '2025-01-15',
          note: 'Chi tien mat tai cong trinh',
        },
      ),
    );
    expect(created.advance.status).toBe('open');
    expect(created.advance.openRemainingAmount).toBe('10000000.0000');
    expect(created.advance.isOverdue).toBe(true);
    expect(created.marginSummary.openAdvanceAmount).toBe('10000000.0000');
    expect(created.marginSummary.openAdvanceCount).toBe(1);
    expect(created.marginSummary.expenseTotalAmount).toBe('0.0000');
    expect(created.marginSummary.totalActualCostAmount).toBe('0.0000');
    expect(created.marginSummary.committedExposureAmount).toBe('10000000.0000');
    expect(created.marginSummary.grossMarginAmount).toBe('10000000.0000');

    // Updating metadata/amount while still untouched succeeds.
    const updated = zProjectCashAdvanceMutateResult.parse(
      await execNoFinance<ProjectCashAdvanceMutateResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.update',
        {
          projectId,
          advanceId: created.advance.id,
          purpose: 'Tam ung vat tu dot 1 (da dieu chinh)',
          amount: '10000000.00',
        },
      ),
    );
    expect(updated.advance.purpose).toBe('Tam ung vat tu dot 1 (da dieu chinh)');

    // Project budgetCurrency change is refused while non-cancelled advance exists.
    await expectErrorCode(
      execNoFinance(env.orgId, env.owner.userId, 'projects.project.update', {
        projectId,
        budgetCurrency: 'USD',
      }),
      'PROJECT_EXPENSE_CURRENCY_MISMATCH',
    );

    // 2. Partial receipt settlement (6,000,000 VND) atomically inserts project_expense, drops openAdvanceAmount
    //    to 4,000,000, raises totalActualCostAmount to 6,000,000, and keeps committedExposureAmount at 10,000,000!
    const settled1 = zProjectCashAdvanceSettleExpenseResult.parse(
      await execNoFinance<ProjectCashAdvanceSettleExpenseResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.settle_expense',
        {
          projectId,
          advanceId: created.advance.id,
          title: 'Hoa don son va vat tu phu',
          category: 'equipment',
          amount: '6000000',
          incurredOn: today,
          vendorName: 'Cua hang Son Minh',
          billable: false,
        },
      ),
    );
    expect(settled1.advance.status).toBe('partially_settled');
    expect(settled1.advance.settledExpenseAmount).toBe('6000000.0000');
    expect(settled1.advance.openRemainingAmount).toBe('4000000.0000');
    expect(settled1.settlement.settlementKind).toBe('expense_receipt');
    expect(settled1.settlement.expenseId).toBe(settled1.expense.id);
    expect(settled1.marginSummary.openAdvanceAmount).toBe('4000000.0000');
    expect(settled1.marginSummary.expenseTotalAmount).toBe('6000000.0000');
    expect(settled1.marginSummary.totalActualCostAmount).toBe('6000000.0000');
    expect(settled1.marginSummary.committedExposureAmount).toBe('10000000.0000');
    expect(settled1.marginSummary.grossMarginAmount).toBe('4000000.0000');

    // Advance-linked project_expense is strictly locked against direct edit, delete, or voucher proposal.
    await expectErrorCode(
      execNoFinance(env.orgId, env.projLead.userId, 'projects.expense.update', {
        projectId,
        expenseId: settled1.expense.id,
        amount: '5500000',
      }),
      'PROJECT_EXPENSE_LINKED_ADVANCE_SETTLEMENT',
    );
    await expectErrorCode(
      execNoFinance(env.orgId, env.projLead.userId, 'projects.expense.delete', {
        projectId,
        expenseId: settled1.expense.id,
      }),
      'PROJECT_EXPENSE_LINKED_ADVANCE_SETTLEMENT',
    );
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.expense.propose_finance_voucher', {
        projectId,
        expenseId: settled1.expense.id,
        mode: 'cash_voucher',
        voucherType: 'bank_debit',
        cashAccount: '1121',
        expenseAccount: '6422',
        voucherDate: today,
        description: 'Duplicate voucher attempt',
      }),
      'PROJECT_EXPENSE_LINKED_ADVANCE_SETTLEMENT',
    );

    // 3. Cash return (1,000,000 VND) reduces openAdvanceAmount to 3,000,000 and adds ZERO to actual cost.
    const returned = zProjectCashAdvanceRecordCashReturnResult.parse(
      await execNoFinance<ProjectCashAdvanceRecordCashReturnResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.record_cash_return',
        {
          projectId,
          advanceId: created.advance.id,
          amount: '1000000',
          returnedOn: today,
          note: 'Hoan tien mat thua dot 1',
        },
      ),
    );
    expect(returned.advance.status).toBe('partially_settled');
    expect(returned.advance.returnedCashAmount).toBe('1000000.0000');
    expect(returned.advance.openRemainingAmount).toBe('3000000.0000');
    expect(returned.marginSummary.openAdvanceAmount).toBe('3000000.0000');
    expect(returned.marginSummary.totalActualCostAmount).toBe('6000000.0000');
    expect(returned.marginSummary.committedExposureAmount).toBe('9000000.0000');

    // Cash return exceeding remaining open balance is refused.
    await expectErrorCode(
      execNoFinance(env.orgId, env.projLead.userId, 'projects.cash_advance.record_cash_return', {
        projectId,
        advanceId: created.advance.id,
        amount: '3000001',
        returnedOn: today,
      }),
      'PROJECT_CASH_ADVANCE_RETURN_EXCEEDS_OPEN',
    );

    // 4. Overspend receipt (5,000,000 VND against 3,000,000 remaining) closes the advance as settled,
    //    records 2,000,000 overspend_reimbursed_amount, pushes totalActualCostAmount to 11,000,000 (>100% budget),
    //    and fires the cost alert transition to over_100!
    const settled2 = zProjectCashAdvanceSettleExpenseResult.parse(
      await execNoFinance<ProjectCashAdvanceSettleExpenseResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.settle_expense',
        {
          projectId,
          advanceId: created.advance.id,
          title: 'Hoa don thiet bi dien phat sinh',
          category: 'equipment',
          amount: '5000000',
          incurredOn: today,
        },
      ),
    );
    expect(settled2.advance.status).toBe('settled');
    expect(settled2.advance.openRemainingAmount).toBe('0.0000');
    expect(settled2.advance.settledExpenseAmount).toBe('11000000.0000');
    expect(settled2.advance.overspendReimbursedAmount).toBe('2000000.0000');
    expect(settled2.marginSummary.openAdvanceAmount).toBe('0.0000');
    expect(settled2.marginSummary.openAdvanceCount).toBe(0);
    expect(settled2.marginSummary.totalActualCostAmount).toBe('11000000.0000');
    expect(settled2.marginSummary.committedExposureAmount).toBe('11000000.0000');
    expect(settled2.marginSummary.costAlertTier).toBe('over_100');

    // Cancel on settled advance is refused; cancel on a separate untouched advance succeeds.
    await expectErrorCode(
      execNoFinance(env.orgId, env.projLead.userId, 'projects.cash_advance.cancel', {
        projectId,
        advanceId: created.advance.id,
      }),
      'PROJECT_CASH_ADVANCE_HAS_SETTLEMENTS',
    );
    const cancellable = await execNoFinance<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung huy bo',
        recipientName: 'Le Thi Huy',
        amount: '500000',
        advanceDate: today,
      },
    );
    const cancelled = zProjectCashAdvanceMutateResult.parse(
      await execNoFinance<ProjectCashAdvanceMutateResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.cancel',
        {
          projectId,
          advanceId: cancellable.advance.id,
        },
      ),
    );
    expect(cancelled.advance.status).toBe('cancelled');
    expect(cancelled.advance.openRemainingAmount).toBe('0.0000');

    // Finance-OFF checks: live_finance_status reports financeEnabled=false, bridge commands return 404 MODULE_OFF.
    const liveOff = zProjectCashAdvanceLiveFinanceStatusResult.parse(
      await queryNoFinance<ProjectCashAdvanceLiveFinanceStatusResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.live_finance_status',
        { projectId, advanceIds: [created.advance.id] },
      ),
    );
    expect(liveOff.financeEnabled).toBe(false);
    expect(liveOff.items).toEqual([]);

    await expectErrorCode(
      execNoFinance(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_advance', {
        projectId,
        advanceId: created.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1121',
      }),
      'MODULE_OFF',
    );

    // List and get queries return linkedExpenseIds and full settlement history for managers,
    // while plain members and viewers are refused 403.
    const listed = zProjectCashAdvanceListResult.parse(
      await queryNoFinance<ProjectCashAdvanceListResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.list',
        { projectId },
      ),
    );
    expect(listed.linkedExpenseIds.sort()).toEqual([settled1.expense.id, settled2.expense.id].sort());

    const detail = zProjectCashAdvanceGetResult.parse(
      await queryNoFinance<ProjectCashAdvanceGetResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.get',
        { projectId, advanceId: created.advance.id },
      ),
    );
    expect(detail.settlements).toHaveLength(3);

    await expectErrorCode(
      queryNoFinance(env.orgId, env.member.userId, 'projects.cash_advance.list', { projectId }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      queryNoFinance(env.orgId, env.viewer.userId, 'projects.cash_advance.get', {
        projectId,
        advanceId: created.advance.id,
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      execNoFinance(env.orgId, env.member.userId, 'projects.cash_advance.create', {
        projectId,
        purpose: 'Unauthorized',
        recipientName: 'Member',
        amount: '100000',
        advanceDate: today,
      }),
      'FORBIDDEN',
    );
  }, 60_000);

  it('completes Finance-ON R3 TK 141 advance disbursement & settlement proposal round-trip, link_finance_advance guards, and USD FX conversion', async () => {
    const env = await seedOrgWithTeam('finance-bridge');
    const today = vnToday();

    const { projectId } = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Du an su kien trien lam',
        ownerUserId: env.projLead.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '50000000.00',
      },
    );

    // 1. Create a 5,000,000 VND project cash advance (include multiline purpose to verify control-char normalization).
    const advRes = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung to chuc su kien HCM\ndot 1',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '5000000',
        advanceDate: today,
      },
    );

    // 2. Propose Finance TK 141 disbursement via R3 proposal.
    const proposed = zProjectCashAdvanceProposeFinanceAdvanceResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_advance',
        {
          projectId,
          advanceId: advRes.advance.id,
          partyId: env.staffPartyId,
          payoutAccount: '1121',
        },
      ),
    );
    expect(proposed.bookAmount).toBe('5000000');
    expect(proposed.bookCurrency).toBe('VND');
    expect(proposed.financeAdvanceId).toBeTruthy();
    expect(proposed.proposalId).toBeTruthy();

    // Duplicate proposal is rejected with 409.
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_advance', {
        projectId,
        advanceId: advRes.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1121',
      }),
      'PROJECT_CASH_ADVANCE_ALREADY_BRIDGED',
    );

    // Owner approves the R3 proposal -> Finance posts Nợ 141 / Có 1121.
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: proposed.proposalId,
      revision: 1,
    });

    const liveAfterDisburse = zProjectCashAdvanceLiveFinanceStatusResult.parse(
      await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.live_finance_status',
        { projectId, advanceIds: [advRes.advance.id] },
      ),
    );
    expect(liveAfterDisburse.financeEnabled).toBe(true);
    expect(liveAfterDisburse.items[0]?.financeAdvanceStatus).toBe('disbursed');
    expect(liveAfterDisburse.items[0]?.financePayoutJournalEntryId).toBeTruthy();
    expect(liveAfterDisburse.items[0]?.financePayoutVoucherId).toBeTruthy();

    // 3. Settle a 3,200,000 VND receipt on the project advance.
    //    Explicit refund_now WITHOUT a recorded cash return is strictly refused so Finance never books unreturned cash!
    await execFull<ProjectCashAdvanceSettleExpenseResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.settle_expense',
      {
        projectId,
        advanceId: advRes.advance.id,
        title: 'Chi phi in an backdrop su kien',
        category: 'other',
        amount: '3200000',
        incurredOn: today,
      },
    );

    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_settlement', {
        projectId,
        advanceId: advRes.advance.id,
        deltaMode: 'refund_now',
      }),
      'PROJECT_CASH_ADVANCE_REFUND_MISMATCH',
    );

    const settlementProposed = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_settlement',
        {
          projectId,
          advanceId: advRes.advance.id,
        },
      ),
    );
    expect(settlementProposed.bookAmount).toBe('3200000');
    expect(settlementProposed.claimId).toBeTruthy();
    expect(settlementProposed.proposalId).toBeTruthy();
    expect(settlementProposed.advance.unbridgedReceiptCount).toBe(0);

    // Approve R3 settlement proposal -> Finance posts settlement journal entry.
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: settlementProposed.proposalId,
      revision: 1,
    });

    const liveAfterSettle = zProjectCashAdvanceLiveFinanceStatusResult.parse(
      await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.live_finance_status',
        { projectId, advanceIds: [advRes.advance.id] },
      ),
    );
    expect(liveAfterSettle.items[0]?.settlementClaims).toHaveLength(1);
    expect(liveAfterSettle.items[0]?.settlementClaims[0]?.financeClaimStatus).toBe('approved');
    expect(liveAfterSettle.items[0]?.settlementClaims[0]?.settlementJournalEntryId).toBeTruthy();

    // 3b. Receipt + matching cash return closes Finance TK 141 via refund_now and stamps finance_claim_id on both rows.
    const refundAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung co hoan quy tien thua',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '4000000',
        advanceDate: today,
      },
    );
    const refundAdvProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId,
        advanceId: refundAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1111',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: refundAdvProp.proposalId,
      revision: 1,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId,
      advanceId: refundAdv.advance.id,
      title: 'Hoa don thue am thanh',
      category: 'equipment',
      amount: '2500000',
      incurredOn: today,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.record_cash_return', {
      projectId,
      advanceId: refundAdv.advance.id,
      amount: '1500000',
      returnedOn: today,
      note: 'Hoan tien mat 1.5M',
    });
    const refundSettlement = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_settlement',
        {
          projectId,
          advanceId: refundAdv.advance.id,
          deltaMode: 'refund_now',
        },
      ),
    );
    expect(refundSettlement.settlements.every((s) => s.financeClaimId === refundSettlement.claimId)).toBe(true);
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: refundSettlement.proposalId,
      revision: 1,
    });
    const liveRefunded = await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.live_finance_status',
      { projectId, advanceIds: [refundAdv.advance.id] },
    );
    expect(liveRefunded.items[0]?.financeAdvanceStatus).toBe('settled');
    expect(liveRefunded.items[0]?.financeAdvanceRemainingAmount).toBe('0');

    // 3c. Return-only closure reports explicit Finance receipt requirement error.
    const returnOnlyAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung hoan tien toan bo',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '1000000',
        advanceDate: today,
      },
    );
    const returnOnlyProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId,
        advanceId: returnOnlyAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1111',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: returnOnlyProp.proposalId,
      revision: 1,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.record_cash_return', {
      projectId,
      advanceId: returnOnlyAdv.advance.id,
      amount: '1000000',
      returnedOn: today,
    });
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_settlement', {
        projectId,
        advanceId: returnOnlyAdv.advance.id,
      }),
      'PROJECT_CASH_ADVANCE_RETURN_ONLY_FINANCE_REQUIRES_RECEIPT',
    );

    // 3d. Rejected Finance advance proposal can be cleanly reset and re-proposed via reset_finance_link.
    const resetAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung bi tu choi va gui lai',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '1200000',
        advanceDate: today,
      },
    );
    const rejProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId,
        advanceId: resetAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1121',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.reject', {
      id: rejProp.proposalId,
      revision: 1,
      note: 'Sai tai khoan chi',
    });
    const resetRes = zProjectCashAdvanceResetFinanceLinkResult.parse(
      await execFull<ProjectCashAdvanceResetFinanceLinkResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.reset_finance_link',
        {
          projectId,
          advanceId: resetAdv.advance.id,
          target: 'advance',
        },
      ),
    );
    expect(resetRes.clearedCount).toBe(1);
    expect(resetRes.advance.financeAdvanceId).toBeNull();
    expect(resetRes.advance.financeAdvanceProposalId).toBeNull();

    // Re-propose succeeds cleanly after reset.
    const reproposed = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId,
        advanceId: resetAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1111',
      },
    );
    expect(reproposed.financeAdvanceId).not.toBe(rejProp.financeAdvanceId);

    // 4. Link an existing Finance employee advance via link_finance_advance:
    //    verify party mismatch, amount mismatch, valid link, and duplicate link rejection.
    const existingFinAdv = await execMfa<EmployeeAdvanceView>(
      env.orgId,
      env.owner.userId,
      'finance.advance_request.create',
      {
        partyId: env.staffPartyId,
        advanceDate: today,
        amount: '2000000',
        payoutAccount: '1111',
        purpose: 'Tam ung san co trong Tai chinh',
      },
    );
    const wrongPartyAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung sai nguoi nhan',
        recipientPartyId: env.otherStaffPartyId,
        recipientName: 'Tran Thi Lan',
        amount: '2000000',
        advanceDate: today,
      },
    );
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.link_finance_advance', {
        projectId,
        advanceId: wrongPartyAdv.advance.id,
        financeAdvanceId: existingFinAdv.id,
      }),
      'PROJECT_CASH_ADVANCE_PARTY_MISMATCH',
    );

    const wrongAmountAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung sai so tien',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '1500000',
        advanceDate: today,
      },
    );
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.link_finance_advance', {
        projectId,
        advanceId: wrongAmountAdv.advance.id,
        financeAdvanceId: existingFinAdv.id,
      }),
      'PROJECT_CASH_ADVANCE_AMOUNT_MISMATCH',
    );

    const adv2 = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung gan lien ket san co',
        recipientName: 'Nguyen Van Hung',
        amount: '2000000',
        advanceDate: today,
      },
    );
    const linked = zProjectCashAdvanceLinkFinanceAdvanceResult.parse(
      await execFull<ProjectCashAdvanceLinkFinanceAdvanceResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.link_finance_advance',
        {
          projectId,
          advanceId: adv2.advance.id,
          financeAdvanceId: existingFinAdv.id,
        },
      ),
    );
    expect(linked.advance.financeAdvanceId).toBe(existingFinAdv.id);
    expect(linked.advance.recipientPartyId).toBe(env.staffPartyId);

    const adv3 = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Tam ung thu gan trung',
        recipientName: 'Nguyen Van Hung',
        amount: '2000000',
        advanceDate: today,
      },
    );
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.link_finance_advance', {
        projectId,
        advanceId: adv3.advance.id,
        financeAdvanceId: existingFinAdv.id,
      }),
      'PROJECT_CASH_ADVANCE_FINANCE_ALREADY_LINKED',
    );

    // 5. USD project bridging to VND book currency enforces explicit exchangeRate > 0.
    const { projectId: usdProjectId } = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'International Launch Event',
        ownerUserId: env.projLead.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'USD',
        budgetAmount: '5000.00',
      },
    );
    const usdAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId: usdProjectId,
        purpose: 'USD field advance',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '200.50',
        advanceDate: today,
      },
    );
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_advance', {
        projectId: usdProjectId,
        advanceId: usdAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1121',
      }),
      'PROJECT_CASH_ADVANCE_RATE_REQUIRED',
    );

    const usdProposed = zProjectCashAdvanceProposeFinanceAdvanceResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_advance',
        {
          projectId: usdProjectId,
          advanceId: usdAdv.advance.id,
          partyId: env.staffPartyId,
          payoutAccount: '1121',
          exchangeRate: '25000',
        },
      ),
    );
    expect(usdProposed.bookAmount).toBe('5012500');
    expect(usdProposed.exchangeRate).toBe('25000');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: usdProposed.proposalId,
      revision: 1,
    });

    // Settle full 200.50 USD receipt: attempting a different rate (25500) with 0 overspend is REFUSED
    // so FX rate differences are never booked as cash payouts; settling at disbursement basis clears TK 141 to 0!
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId: usdProjectId,
      advanceId: usdAdv.advance.id,
      title: 'USD full receipt',
      category: 'travel',
      amount: '200.50',
      incurredOn: today,
    });
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_settlement', {
        projectId: usdProjectId,
        advanceId: usdAdv.advance.id,
        exchangeRate: '25500',
      }),
      'PROJECT_CASH_ADVANCE_FX_RATE_MISMATCH',
    );
    const usdSettled = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_settlement',
        {
          projectId: usdProjectId,
          advanceId: usdAdv.advance.id,
        },
      ),
    );
    expect(usdSettled.bookAmount).toBe('5012500');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: usdSettled.proposalId,
      revision: 1,
    });
    const liveUsdClosed = await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.live_finance_status',
      { projectId: usdProjectId, advanceIds: [usdAdv.advance.id] },
    );
    expect(liveUsdClosed.items[0]?.financeAdvanceStatus).toBe('settled');
    expect(liveUsdClosed.items[0]?.financeAdvanceRemainingAmount).toBe('0');

    // Overspend USD receipt: 200 USD disbursed at 25,000 (5,000,000 VND); 250 USD receipt (50 USD overspend)
    // settles applied 200 USD at disbursement basis (5,000,000) and reimburses ONLY 50 USD overspend at 25,500 (1,275,000)!
    const usdOverAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId: usdProjectId,
        purpose: 'USD overspend advance',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '200.00',
        advanceDate: today,
      },
    );
    const usdOverProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId: usdProjectId,
        advanceId: usdOverAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1121',
        exchangeRate: '25000',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: usdOverProp.proposalId,
      revision: 1,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId: usdProjectId,
      advanceId: usdOverAdv.advance.id,
      title: 'USD overspend invoice',
      category: 'travel',
      amount: '250.00',
      incurredOn: today,
    });
    const usdOverSettled = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_settlement',
        {
          projectId: usdProjectId,
          advanceId: usdOverAdv.advance.id,
          exchangeRate: '25500',
        },
      ),
    );
    expect(usdOverSettled.bookAmount).toBe('6275000');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: usdOverSettled.proposalId,
      revision: 1,
    });
    const liveUsdOver = await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.live_finance_status',
      { projectId: usdProjectId, advanceIds: [usdOverAdv.advance.id] },
    );
    expect(liveUsdOver.items[0]?.financeAdvanceStatus).toBe('settled');
    expect(liveUsdOver.items[0]?.settlementClaims[0]?.deltaVoucherId).toBeTruthy();

    // Cross-currency link_finance_advance enforces exchangeRate and checks converted amount.
    const vndFinForUsd = await execMfa<EmployeeAdvanceView>(
      env.orgId,
      env.owner.userId,
      'finance.advance_request.create',
      {
        partyId: env.staffPartyId,
        advanceDate: today,
        amount: '2500000',
        payoutAccount: '1111',
        purpose: 'VND advance for 100 USD',
      },
    );
    const usdLinkAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId: usdProjectId,
        purpose: 'USD link test',
        recipientName: 'Nguyen Van Hung',
        amount: '100.00',
        advanceDate: today,
      },
    );
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.link_finance_advance', {
        projectId: usdProjectId,
        advanceId: usdLinkAdv.advance.id,
        financeAdvanceId: vndFinForUsd.id,
      }),
      'PROJECT_CASH_ADVANCE_RATE_REQUIRED',
    );
    const linkedUsd = zProjectCashAdvanceLinkFinanceAdvanceResult.parse(
      await execFull<ProjectCashAdvanceLinkFinanceAdvanceResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.link_finance_advance',
        {
          projectId: usdProjectId,
          advanceId: usdLinkAdv.advance.id,
          financeAdvanceId: vndFinForUsd.id,
          exchangeRate: '25000',
        },
      ),
    );
    expect(linkedUsd.advance.financeAdvanceId).toBe(vndFinForUsd.id);

    // 5b. Regression (#11659): multi-batch FX settlement cumulative rounding dust closes cleanly to 0,
    //     while a real Finance remaining mismatch exceeding cumulative rounding dust is still rejected.
    //     Scenario: 10 USD @ 25,450 VND (254,500 VND).
    //     Batch 1 settles four 1.01 USD claims (25,704.5 -> 25,705 VND each = 102,820 VND; remaining 151,680 VND).
    //     Final Batch 2 settles one 5.96 USD claim (151,682 VND; |diff| = 2 VND <= cumulative floor(5/2) = 2 VND).
    const fxMultiAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId: usdProjectId,
        purpose: 'Multi-batch FX rounding dust regression (#11659)',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '10.00',
        advanceDate: today,
      },
    );
    const fxMultiAdvProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId: usdProjectId,
        advanceId: fxMultiAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1121',
        exchangeRate: '25450',
      },
    );
    expect(fxMultiAdvProp.bookAmount).toBe('254500');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: fxMultiAdvProp.proposalId,
      revision: 1,
    });
    for (let i = 1; i <= 4; i += 1) {
      await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
        projectId: usdProjectId,
        advanceId: fxMultiAdv.advance.id,
        title: `FX Batch 1 receipt #${i}`,
        category: 'travel',
        amount: '1.01',
        incurredOn: today,
      });
    }
    const fxBatch1 = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_settlement',
        { projectId: usdProjectId, advanceId: fxMultiAdv.advance.id },
      ),
    );
    expect(fxBatch1.bookAmount).toBe('102820');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: fxBatch1.proposalId,
      revision: 1,
    });

    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId: usdProjectId,
      advanceId: fxMultiAdv.advance.id,
      title: 'FX Batch 2 final receipt (5.96 USD)',
      category: 'travel',
      amount: '5.96',
      incurredOn: today,
    });
    const fxBatch2 = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_settlement',
        { projectId: usdProjectId, advanceId: fxMultiAdv.advance.id },
      ),
    );
    expect(fxBatch2.bookAmount).toBe('151680');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: fxBatch2.proposalId,
      revision: 1,
    });
    const liveFxMulti = await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.live_finance_status',
      { projectId: usdProjectId, advanceIds: [fxMultiAdv.advance.id] },
    );
    expect(liveFxMulti.items[0]?.financeAdvanceStatus).toBe('settled');
    expect(liveFxMulti.items[0]?.financeAdvanceRemainingAmount).toBe('0');

    // Negative check 1: same 10 USD @ 25,450 VND advance with an extra 5 VND direct Finance settlement
    // (finRemaining = 151,675 VND; external mismatch != expected rounding dust) MUST reject!
    const fxMismatchAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId: usdProjectId,
        purpose: 'Multi-batch FX real mismatch guard (#11659)',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '10.00',
        advanceDate: today,
      },
    );
    const fxMismatchProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId: usdProjectId,
        advanceId: fxMismatchAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1121',
        exchangeRate: '25450',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: fxMismatchProp.proposalId,
      revision: 1,
    });
    for (let i = 1; i <= 4; i += 1) {
      await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
        projectId: usdProjectId,
        advanceId: fxMismatchAdv.advance.id,
        title: `FX Mismatch Batch 1 receipt #${i}`,
        category: 'travel',
        amount: '1.01',
        incurredOn: today,
      });
    }
    const fxMismatchB1 = await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_settlement',
      { projectId: usdProjectId, advanceId: fxMismatchAdv.advance.id },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: fxMismatchB1.proposalId,
      revision: 1,
    });
    // Record a direct 5 VND Finance claim outside Projects so remaining drops 151,680 -> 151,675 VND.
    const directFinClaim = await execFull<{ id: string }>(
      env.orgId,
      env.owner.userId,
      'finance.expense_claim.create',
      {
        partyId: env.staffPartyId,
        kind: 'advance_settlement',
        advanceId: fxMismatchProp.financeAdvanceId,
        claimDate: today,
        title: 'Direct Finance 5 VND settlement outside Projects',
        deltaMode: 'keep_open',
        payoutAccount: null,
        lines: [
          {
            expenseDate: today,
            description: 'External 5 VND expense',
            expenseAccount: '6422',
            amountNet: '5',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'cash',
          },
        ],
      },
    );
    const directFinProp = await execFull<{ proposalId: string }>(
      env.orgId,
      env.projLead.userId,
      'kernel.proposal.request',
      {
        command: 'finance.expense_claim.approve',
        input: { claimId: directFinClaim.id, acknowledgeNonCashVatRisk: false },
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: directFinProp.proposalId,
      revision: 1,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId: usdProjectId,
      advanceId: fxMismatchAdv.advance.id,
      title: 'FX Mismatch Batch 2 receipt (5.96 USD)',
      category: 'travel',
      amount: '5.96',
      incurredOn: today,
    });
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_settlement', {
        projectId: usdProjectId,
        advanceId: fxMismatchAdv.advance.id,
      }),
      'PROJECT_CASH_ADVANCE_EXCEEDS_FINANCE_REMAINING',
    );

    // Negative check 2: exact-converting 10 USD @ 25,000 VND (four 1.00 USD + one 6.00 USD; 0 rounding error)
    // MUST reject even a 2 VND external Finance settlement (never masking a real mismatch as rounding dust).
    const fxExactAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId: usdProjectId,
        purpose: 'Exact-converting FX 2 VND mismatch guard (#11659)',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '10.00',
        advanceDate: today,
      },
    );
    const fxExactProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId: usdProjectId,
        advanceId: fxExactAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1121',
        exchangeRate: '25000',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: fxExactProp.proposalId,
      revision: 1,
    });
    for (let i = 1; i <= 4; i += 1) {
      await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
        projectId: usdProjectId,
        advanceId: fxExactAdv.advance.id,
        title: `Exact FX Batch 1 receipt #${i}`,
        category: 'travel',
        amount: '1.00',
        incurredOn: today,
      });
    }
    const fxExactB1 = await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_settlement',
      { projectId: usdProjectId, advanceId: fxExactAdv.advance.id },
    );
    expect(fxExactB1.bookAmount).toBe('100000');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: fxExactB1.proposalId,
      revision: 1,
    });
    const exactExtClaim = await execFull<{ id: string }>(
      env.orgId,
      env.owner.userId,
      'finance.expense_claim.create',
      {
        partyId: env.staffPartyId,
        kind: 'advance_settlement',
        advanceId: fxExactProp.financeAdvanceId,
        claimDate: today,
        title: 'External 2 VND Finance settlement on exact-converting advance',
        deltaMode: 'keep_open',
        payoutAccount: null,
        lines: [
          {
            expenseDate: today,
            description: 'External 2 VND expense',
            expenseAccount: '6422',
            amountNet: '2',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'cash',
          },
        ],
      },
    );
    const exactExtProp = await execFull<{ proposalId: string }>(
      env.orgId,
      env.projLead.userId,
      'kernel.proposal.request',
      {
        command: 'finance.expense_claim.approve',
        input: { claimId: exactExtClaim.id, acknowledgeNonCashVatRisk: false },
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: exactExtProp.proposalId,
      revision: 1,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId: usdProjectId,
      advanceId: fxExactAdv.advance.id,
      title: 'Exact FX Batch 2 receipt (6.00 USD)',
      category: 'travel',
      amount: '6.00',
      incurredOn: today,
    });
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_settlement', {
        projectId: usdProjectId,
        advanceId: fxExactAdv.advance.id,
      }),
      'PROJECT_CASH_ADVANCE_EXCEEDS_FINANCE_REMAINING',
    );

    // Negative check 3: an un-unlinked rejected 1 VND prior receipt MUST NOT be silently swallowed as
    // rounding dust by a later receipt (999,999 VND stays 999,999 VND with keep_open, leaving 1 VND open).
    const rejDustAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Rejected 1 VND receipt must not be absorbed as dust (#11659)',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '1000000',
        advanceDate: today,
      },
    );
    const rejDustProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId,
        advanceId: rejDustAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1111',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: rejDustProp.proposalId,
      revision: 1,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId,
      advanceId: rejDustAdv.advance.id,
      title: 'Rejected 1 VND receipt',
      category: 'other',
      amount: '1',
      incurredOn: today,
    });
    const rejDustB1 = await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_settlement',
      { projectId, advanceId: rejDustAdv.advance.id },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.reject', {
      id: rejDustB1.proposalId,
      revision: 1,
      note: 'Reject 1 VND receipt',
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId,
      advanceId: rejDustAdv.advance.id,
      title: 'Second receipt 999,999 VND',
      category: 'other',
      amount: '999999',
      incurredOn: today,
    });
    const rejDustB2 = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_settlement',
        { projectId, advanceId: rejDustAdv.advance.id },
      ),
    );
    // Must post exact 999,999 VND (NOT 1,000,000 VND) and keep Finance advance partially_settled with 1 VND open!
    expect(rejDustB2.bookAmount).toBe('999999');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: rejDustB2.proposalId,
      revision: 1,
    });
    const liveRejDust = await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.live_finance_status',
      { projectId, advanceIds: [rejDustAdv.advance.id] },
    );
    expect(liveRejDust.items[0]?.financeAdvanceStatus).toBe('partially_settled');
    expect(liveRejDust.items[0]?.financeAdvanceRemainingAmount).toBe('1');

    // 6. Netted cash return + overspend across all 3 regimes (return > overspend, return == overspend, return < overspend):
    const runNettedCase = async (label: string, retAmt: string, receiptAmt: string, expectDeltaVoucher: boolean) => {
      const a = await execFull<ProjectCashAdvanceMutateResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.create',
        {
          projectId,
          purpose: `Netted ${label}`,
          recipientPartyId: env.staffPartyId,
          recipientName: 'Nguyen Van Hung',
          amount: '10000000',
          advanceDate: today,
        },
      );
      const p = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_advance',
        {
          projectId,
          advanceId: a.advance.id,
          partyId: env.staffPartyId,
          payoutAccount: '1111',
        },
      );
      await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', { id: p.proposalId, revision: 1 });
      await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.record_cash_return', {
        projectId,
        advanceId: a.advance.id,
        amount: retAmt,
        returnedOn: today,
      });
      await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
        projectId,
        advanceId: a.advance.id,
        title: `Receipt ${label}`,
        category: 'equipment',
        amount: receiptAmt,
        incurredOn: today,
      });
      const propSettle = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
        await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
          env.orgId,
          env.projLead.userId,
          'projects.cash_advance.propose_finance_settlement',
          { projectId, advanceId: a.advance.id },
        ),
      );
      expect(propSettle.settlements.every((s) => s.financeClaimId === propSettle.claimId)).toBe(true);
      await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', { id: propSettle.proposalId, revision: 1 });
      const live = await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.live_finance_status',
        { projectId, advanceIds: [a.advance.id] },
      );
      expect(live.items[0]?.financeAdvanceStatus).toBe('settled');
      expect(live.items[0]?.financeAdvanceRemainingAmount).toBe('0');
      if (expectDeltaVoucher) {
        expect(live.items[0]?.settlementClaims[0]?.deltaVoucherId).toBeTruthy();
      } else {
        expect(live.items[0]?.settlementClaims[0]?.deltaVoucherId).toBeNull();
      }
    };

    // return (3M) > overspend (1M) => net 2M refund_now
    await runNettedCase('return-gt-overspend', '3000000', '8000000', true);
    // return (2M) == overspend (2M) => net 0 delta (none)
    await runNettedCase('return-eq-overspend', '2000000', '10000000', false);
    // return (1M) < overspend (3M) => net 2M payout_now
    await runNettedCase('return-lt-overspend', '1000000', '12000000', true);

    // 7. Settlement claim rejection -> reset_finance_link(target='settlement') -> clean re-proposal -> approve.
    const settleResetAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Advance for settlement reset',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '3000000',
        advanceDate: today,
      },
    );
    const settleResetAdvProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId,
        advanceId: settleResetAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1111',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: settleResetAdvProp.proposalId,
      revision: 1,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId,
      advanceId: settleResetAdv.advance.id,
      title: 'Receipt rejected first time',
      category: 'other',
      amount: '3000000',
      incurredOn: today,
    });
    const firstClaim = await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_settlement',
      { projectId, advanceId: settleResetAdv.advance.id },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.reject', {
      id: firstClaim.proposalId,
      revision: 1,
      note: 'Thieu hoa don goc',
    });
    const resetClaimRes = zProjectCashAdvanceResetFinanceLinkResult.parse(
      await execFull<ProjectCashAdvanceResetFinanceLinkResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.reset_finance_link',
        { projectId, advanceId: settleResetAdv.advance.id, target: 'settlement' },
      ),
    );
    expect(resetClaimRes.clearedCount).toBe(1);
    expect(resetClaimRes.advance.unbridgedReceiptCount).toBe(1);
    const secondClaim = await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_settlement',
      { projectId, advanceId: settleResetAdv.advance.id },
    );
    expect(secondClaim.claimId).not.toBe(firstClaim.claimId);
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: secondClaim.proposalId,
      revision: 1,
    });

    // 7b. Overspend receipt guard against rejected earlier receipt:
    //     reject A (600k) -> settle overspend B (500k: 400k applied + 100k overspend) ->
    //     proposing B alone is REFUSED until A is reset -> reset A -> propose A+B -> payout_now 100k!
    const strandAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Advance guarding rejected receipt A before overspend B',
        recipientPartyId: env.staffPartyId,
        recipientName: 'Nguyen Van Hung',
        amount: '1000000',
        advanceDate: today,
      },
    );
    const strandAdvProp = await execFull<ProjectCashAdvanceProposeFinanceAdvanceResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_advance',
      {
        projectId,
        advanceId: strandAdv.advance.id,
        partyId: env.staffPartyId,
        payoutAccount: '1111',
      },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: strandAdvProp.proposalId,
      revision: 1,
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId,
      advanceId: strandAdv.advance.id,
      title: 'Receipt A (600k)',
      category: 'other',
      amount: '600000',
      incurredOn: today,
    });
    const claimA = await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.propose_finance_settlement',
      { projectId, advanceId: strandAdv.advance.id },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.reject', {
      id: claimA.proposalId,
      revision: 1,
      note: 'Reject A to test overspend B guard',
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId,
      advanceId: strandAdv.advance.id,
      title: 'Receipt B (500k with 100k overspend)',
      category: 'other',
      amount: '500000',
      incurredOn: today,
    });
    await expectErrorCode(
      execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.propose_finance_settlement', {
        projectId,
        advanceId: strandAdv.advance.id,
      }),
      'PROJECT_CASH_ADVANCE_OVERSPEND_REQUIRES_ALL_RECEIPTS',
    );
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.reset_finance_link', {
      projectId,
      advanceId: strandAdv.advance.id,
      target: 'settlement',
    });
    const combinedAB = zProjectCashAdvanceProposeFinanceSettlementResult.parse(
      await execFull<ProjectCashAdvanceProposeFinanceSettlementResult>(
        env.orgId,
        env.projLead.userId,
        'projects.cash_advance.propose_finance_settlement',
        { projectId, advanceId: strandAdv.advance.id },
      ),
    );
    expect(combinedAB.bookAmount).toBe('1100000');
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: combinedAB.proposalId,
      revision: 1,
    });
    const liveAB = await queryFull<ProjectCashAdvanceLiveFinanceStatusResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.live_finance_status',
      { projectId, advanceIds: [strandAdv.advance.id] },
    );
    expect(liveAB.items[0]?.financeAdvanceStatus).toBe('settled');
    expect(liveAB.items[0]?.settlementClaims[0]?.deltaVoucherId).toBeTruthy();

    // 8. Regression: advance-settled project_expense older than 7 days must NEVER trigger a false missing-voucher alert in projects.today!
    const oldDate = '2025-01-10';
    const oldAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.cash_advance.create',
      {
        projectId,
        purpose: 'Old advance for today regression',
        recipientName: 'Nguyen Van Hung',
        amount: '2000000',
        advanceDate: oldDate,
      },
    );
    await execFull(env.orgId, env.projLead.userId, 'projects.cash_advance.settle_expense', {
      projectId,
      advanceId: oldAdv.advance.id,
      title: 'Old advance receipt should not warn missing voucher',
      category: 'other',
      amount: '2000000',
      incurredOn: oldDate,
      billable: false,
    });
    const todayItems = await queryFull<Array<{ title: { key: string } }>>(
      env.orgId,
      env.projLead.userId,
      'projects.today',
      {},
    );
    expect(todayItems.some((item) => item.title.key === 'projects.expensesMissingVoucher')).toBe(false);

    // 9. Security regression: entity-scoped project owner who cannot read a linked Finance advance
    //    due to legal-entity le_scope RLS MUST be refused 409 PROJECT_CASH_ADVANCE_FINANCE_UNVERIFIED
    //    (fail closed, never unlinking a live disbursed Finance advance).
    const branchEntity = await execMfa<{ id: string }>(
      env.orgId,
      env.owner.userId,
      'kernel.legal_entity.create',
      { name: 'Chi nhanh B Wave36C', kind: 'company', taxCode: '0309988141', parentId: null },
    );
    const scopedOwner = await person('le-scoped-owner');
    await inviteAndJoin(env.orgId, env.owner.userId, scopedOwner, 'member');
    await execMfa(env.orgId, env.owner.userId, 'kernel.member.role.assign', {
      userId: scopedOwner.userId,
      roleKey: 'external_accountant',
      legalEntityId: branchEntity.id,
    });
    const { projectId: scopedProjId } = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      { name: 'Du an entity-scoped', ownerUserId: scopedOwner.userId, budgetCurrency: 'VND' },
    );
    const draftFinAdv = await execMfa<EmployeeAdvanceView>(
      env.orgId,
      env.owner.userId,
      'finance.advance_request.create',
      {
        partyId: env.staffPartyId,
        advanceDate: today,
        amount: '1500000',
        payoutAccount: '1111',
        purpose: 'Default-entity advance hidden from branch B owner',
      },
    );
    const scopedAdv = await execFull<ProjectCashAdvanceMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.cash_advance.create',
      {
        projectId: scopedProjId,
        purpose: 'Scoped project advance',
        recipientName: 'Nguyen Van Hung',
        amount: '1500000',
        advanceDate: today,
      },
    );
    await execFull(env.orgId, env.owner.userId, 'projects.cash_advance.link_finance_advance', {
      projectId: scopedProjId,
      advanceId: scopedAdv.advance.id,
      financeAdvanceId: draftFinAdv.id,
    });
    await expectErrorCode(
      execFull(env.orgId, scopedOwner.userId, 'projects.cash_advance.reset_finance_link', {
        projectId: scopedProjId,
        advanceId: scopedAdv.advance.id,
        target: 'advance',
      }),
      'PROJECT_CASH_ADVANCE_FINANCE_UNVERIFIED',
    );
    const stillLinked = await queryFull<ProjectCashAdvanceGetResult>(
      env.orgId,
      env.owner.userId,
      'projects.cash_advance.get',
      { projectId: scopedProjId, advanceId: scopedAdv.advance.id },
    );
    expect(stillLinked.advance.financeAdvanceId).toBe(draftFinAdv.id);
  }, 60_000);
});
