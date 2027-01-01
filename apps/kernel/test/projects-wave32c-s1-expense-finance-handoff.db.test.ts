// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 1 (#10251): PG17 DB integration tests for Project Expense & Pass-through Cost to Finance Handoff Engine:
//   - Cash voucher (`finance.voucher.record`) and journal voucher (`finance.journal_voucher.record`) proposals via kernel.proposal.request
//   - VND rounding + USD/EUR explicit human exchangeRate enforcement (422 without rate, decimal.js conversion, FX audit suffix)
//   - FOR UPDATE double-proposal rejection (409 PROJECT_EXPENSE_ALREADY_PROPOSED) and update/delete lock (409 PROJECT_EXPENSE_FINANCE_LOCKED)
//   - kernel.proposal.approve -> live_finance_status shows effectiveVoucherStatus='posted' with voucherId/voucherCode/journalEntryId; reset refused 409
//   - kernel.proposal.reject -> reset_rejected_proposal verifies via kernel.inbox.get, unlocks expense for edit and clean re-proposal
//   - Pass-through preview (`passthrough_handoff`) + `create_passthrough_invoice_draft` with Finance ON (e-invoice draft created, billed_at & finance_invoice_draft_id stamped, double-billing 409)
//   - Finance OFF fallback (propose_finance_voucher returns 404 MODULE_OFF; create_passthrough_invoice_draft succeeds in manual_ref mode; live_finance_status reports financeEnabled=false)
//   - Manager-only RBAC (member & viewer 403; project owner allowed), private-project visibility, and cross-org tenant isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectExpenseCreatePassthroughInvoiceDraftResult,
  zProjectExpenseLiveFinanceStatusResult,
  zProjectExpensePassthroughHandoffResult,
  zProjectExpenseProposeFinanceVoucherResult,
  zProjectExpenseResetRejectedProposalResult,
  zProjectExpenseUnmarkBilledResult,
  type ProjectExpenseCreatePassthroughInvoiceDraftResult,
  type ProjectExpenseLiveFinanceStatusResult,
  type ProjectExpenseMutateResult,
  type ProjectExpensePassthroughHandoffResult,
  type ProjectExpenseProposeFinanceVoucherResult,
  type ProjectExpenseResetRejectedProposalResult,
  type ProjectExpenseUnmarkBilledResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnToday(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

suite('Wave 32C Slice 1: Project Expense & Pass-through Cost to Finance Handoff Engine (#10251)', () => {
  const dbName = `ludy_test_w32c_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoFinance: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w32c-s1.test`;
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

    const supplierRes = await execFull<{ partyId: string }>(orgId, owner.userId, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty TNHH Cung Ứng A',
      taxCode: '0312345678',
      address: '123 Lê Lợi, Q1, TP.HCM',
      email: 'vendor@a.test',
    });
    const clientRes = await execFull<{ partyId: string }>(orgId, owner.userId, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty CP Khách Hàng B',
      taxCode: '0319876543',
      address: '456 Nguyễn Huệ, Q1, TP.HCM',
      email: 'client@b.test',
    });

    return {
      orgId,
      owner,
      admin,
      projLead,
      member,
      viewer,
      supplierId: supplierRes.partyId,
      clientId: clientRes.partyId,
    };
  }

  it('proposes cash & journal vouchers via kernel.proposal.request, enforces locks/409s, tracks live approval & rejected reset', async () => {
    const env = await seedOrgWithTeam('voucher');
    const today = vnToday();

    const { projectId } = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án triển khai ERP',
        ownerUserId: env.projLead.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '50000000.00',
        clientPartyId: env.clientId,
      },
    );

    // 1. Create two VND expenses (one for cash voucher, one for journal voucher)
    const expCash = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.projLead.userId,
      'projects.expense.create',
      {
        projectId,
        category: 'contractor',
        title: 'Thuê quay phim giới thiệu',
        vendorName: 'Studio Ánh Sáng',
        incurredOn: today,
        amount: '2500000.5000',
        billable: false,
      },
    );
    expect(expCash.expense.voucherHandoffStatus).toBe('none');
    expect(expCash.expense.financeVoucherProposalId).toBeNull();
    expect(expCash.expense.financeInvoiceDraftId).toBeNull();

    const expJournal = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create',
      {
        projectId,
        category: 'software',
        title: 'Bản quyền công cụ thiết kế',
        vendorName: 'Công ty TNHH Cung Ứng A',
        incurredOn: today,
        amount: '1800000.0000',
        billable: true,
      },
    );

    // 2. Propose cash voucher (bank_debit) as project owner -> rounds 2500000.5 -> 2500001
    const cashProposed = await execFull<ProjectExpenseProposeFinanceVoucherResult>(
      env.orgId,
      env.projLead.userId,
      'projects.expense.propose_finance_voucher',
      {
        projectId,
        expenseId: expCash.expense.id,
        mode: 'cash_voucher',
        voucherType: 'bank_debit',
        cashAccount: '1121',
        expenseAccount: '6422',
      },
    );
    expect(() => zProjectExpenseProposeFinanceVoucherResult.parse(cashProposed)).not.toThrow();
    expect(cashProposed.mode).toBe('cash_voucher');
    expect(cashProposed.voucherCommand).toBe('finance.voucher.record');
    expect(cashProposed.vndAmount).toBe('2500001');
    expect(cashProposed.exchangeRate).toBeNull();
    expect(cashProposed.expense.voucherHandoffStatus).toBe('proposed');
    expect(cashProposed.expense.financeVoucherProposalId).toBe(cashProposed.proposalId);

    // 3. Double-proposal returns 409 PROJECT_EXPENSE_ALREADY_PROPOSED
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.propose_finance_voucher', {
        projectId,
        expenseId: expCash.expense.id,
        mode: 'cash_voucher',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_ALREADY_PROPOSED', status: 409 });

    // 4. Update & delete are locked (409 PROJECT_EXPENSE_FINANCE_LOCKED) while proposed
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.update', {
        projectId,
        expenseId: expCash.expense.id,
        title: 'Sửa tên khi đã đề xuất',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_FINANCE_LOCKED', status: 409 });

    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.delete', {
        projectId,
        expenseId: expCash.expense.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_FINANCE_LOCKED', status: 409 });

    // 5. Reset while proposal is still pending is refused (409 PROJECT_EXPENSE_PROPOSAL_NOT_RESETTABLE)
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.reset_rejected_proposal', {
        projectId,
        expenseId: expCash.expense.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_PROPOSAL_NOT_RESETTABLE', status: 409 });

    // 6. Approve the cash voucher proposal as owner (four-eyes: projLead requested, owner approves with MFA)
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: cashProposed.proposalId,
      revision: 1,
      acceptFailedChecks: true,
    });

    // Live finance status reflects executed -> effectiveVoucherStatus='posted' with voucherId & journalEntryId
    const liveAfterApprove = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId, expenseIds: [expCash.expense.id] },
    );
    expect(() => zProjectExpenseLiveFinanceStatusResult.parse(liveAfterApprove)).not.toThrow();
    expect(liveAfterApprove.financeEnabled).toBe(true);
    expect(liveAfterApprove.items).toHaveLength(1);
    expect(liveAfterApprove.items[0]).toMatchObject({
      expenseId: expCash.expense.id,
      voucherHandoffStatus: 'proposed',
      effectiveVoucherStatus: 'posted',
      proposalStatus: 'executed',
      proposalCommand: 'finance.voucher.record',
      canResetProposal: false,
    });
    expect(liveAfterApprove.items[0]?.voucherId).toBeTruthy();
    expect(liveAfterApprove.items[0]?.voucherCode).toMatch(/^BN\d{5,}$/);
    expect(liveAfterApprove.items[0]?.journalEntryId).toBeTruthy();

    // Reset after execution is strictly refused
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.reset_rejected_proposal', {
        projectId,
        expenseId: expCash.expense.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_PROPOSAL_NOT_RESETTABLE', status: 409 });

    // 7. Journal voucher with 331 without supplierPartyId -> 422
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.propose_finance_voucher', {
        projectId,
        expenseId: expJournal.expense.id,
        mode: 'journal_voucher',
        expenseAccount: '6422',
        creditAccount: '331',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_SUPPLIER_PARTY_REQUIRED', status: 422 });

    // 8. Propose journal voucher (Dr 6422 / Cr 331 with supplierPartyId)
    const journalProposed = await execFull<ProjectExpenseProposeFinanceVoucherResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.propose_finance_voucher',
      {
        projectId,
        expenseId: expJournal.expense.id,
        mode: 'journal_voucher',
        expenseAccount: '6422',
        creditAccount: '331',
        supplierPartyId: env.supplierId,
      },
    );
    expect(journalProposed.mode).toBe('journal_voucher');
    expect(journalProposed.voucherCommand).toBe('finance.journal_voucher.record');
    expect(journalProposed.vndAmount).toBe('1800000');

    // 9. Reject journal proposal -> live_finance_status shows rejected & canResetProposal=true
    await execFull(env.orgId, env.admin.userId, 'kernel.proposal.reject', {
      id: journalProposed.proposalId,
      reason: 'Sai tài khoản chi phí, cần chuyển sang 6427',
    });

    const liveRejected = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId, expenseIds: [expJournal.expense.id] },
    );
    expect(liveRejected.items[0]).toMatchObject({
      effectiveVoucherStatus: 'rejected',
      proposalStatus: 'rejected',
      canResetProposal: true,
    });

    // 10. Reset rejected proposal -> unlocks expense for editing & clean re-submission
    const resetRes = await execFull<ProjectExpenseResetRejectedProposalResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.reset_rejected_proposal',
      { projectId, expenseId: expJournal.expense.id },
    );
    expect(() => zProjectExpenseResetRejectedProposalResult.parse(resetRes)).not.toThrow();
    expect(resetRes.previousProposalId).toBe(journalProposed.proposalId);
    expect(resetRes.previousProposalStatus).toBe('rejected');
    expect(resetRes.expense.voucherHandoffStatus).toBe('none');
    expect(resetRes.expense.financeVoucherProposalId).toBeNull();

    // Now editable again
    const edited = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.update',
      {
        projectId,
        expenseId: expJournal.expense.id,
        amount: '1950000.0000',
      },
    );
    expect(edited.expense.amount).toBe('1950000.0000');

    // Re-propose journal voucher with Cr 3388 (no supplier needed)
    const reProposed = await execFull<ProjectExpenseProposeFinanceVoucherResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.propose_finance_voucher',
      {
        projectId,
        expenseId: expJournal.expense.id,
        mode: 'journal_voucher',
        expenseAccount: '6422',
        creditAccount: '3388',
      },
    );
    expect(reProposed.proposalId).not.toBe(journalProposed.proposalId);
    expect(reProposed.vndAmount).toBe('1950000');

    // 11. Expired proposal cannot be reset directly (guards against double-posting via kernel.proposal.resubmit),
    // but resubmitting from Inbox is followed cleanly through resubmitted_from chains for both rejection & approval.
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.proposal SET status = 'expired', decided_at = now() WHERE org_id = $1 AND id = $2`, [
        env.orgId,
        reProposed.proposalId,
      ]),
    );
    const liveExpired = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId, expenseIds: [expJournal.expense.id] },
    );
    expect(liveExpired.items[0]).toMatchObject({
      effectiveVoucherStatus: 'expired',
      proposalStatus: 'expired',
      canResetProposal: false,
    });
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.reset_rejected_proposal', {
        projectId,
        expenseId: expJournal.expense.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_PROPOSAL_NOT_RESETTABLE', status: 409 });

    // 12. Expire -> resubmit -> reject successor -> live status & reset follow resubmitted_from chain
    const resubmittedRejected = await execFull<{ proposalId: string }>(
      env.orgId,
      env.owner.userId,
      'kernel.proposal.resubmit',
      { id: reProposed.proposalId },
    );
    expect(resubmittedRejected.proposalId).not.toBe(reProposed.proposalId);

    const liveResubmittedPending = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId, expenseIds: [expJournal.expense.id] },
    );
    expect(liveResubmittedPending.items[0]).toMatchObject({
      financeVoucherProposalId: resubmittedRejected.proposalId,
      effectiveVoucherStatus: 'pending',
      proposalStatus: 'pending',
      canResetProposal: false,
    });

    await execFull(env.orgId, env.admin.userId, 'kernel.proposal.reject', {
      id: resubmittedRejected.proposalId,
      reason: 'Từ chối bản gửi lại để chỉnh sửa chi phí',
    });

    const liveResubmittedRejected = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId, expenseIds: [expJournal.expense.id] },
    );
    expect(liveResubmittedRejected.items[0]).toMatchObject({
      financeVoucherProposalId: resubmittedRejected.proposalId,
      effectiveVoucherStatus: 'rejected',
      proposalStatus: 'rejected',
      canResetProposal: true,
    });

    const resetAfterResubmitReject = await execFull<ProjectExpenseResetRejectedProposalResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.reset_rejected_proposal',
      { projectId, expenseId: expJournal.expense.id },
    );
    expect(resetAfterResubmitReject.previousProposalId).toBe(resubmittedRejected.proposalId);
    expect(resetAfterResubmitReject.previousProposalStatus).toBe('rejected');
    expect(resetAfterResubmitReject.expense.voucherHandoffStatus).toBe('none');
    expect(resetAfterResubmitReject.expense.financeVoucherProposalId).toBeNull();

    // 13. Expire -> resubmit -> approve successor -> live status reports posted with new proposal & journalEntryId
    const proposedForApproveChain = await execFull<ProjectExpenseProposeFinanceVoucherResult>(
      env.orgId,
      env.projLead.userId,
      'projects.expense.propose_finance_voucher',
      {
        projectId,
        expenseId: expJournal.expense.id,
        mode: 'journal_voucher',
        expenseAccount: '6422',
        creditAccount: '3388',
      },
    );
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.proposal SET status = 'expired', decided_at = now() WHERE org_id = $1 AND id = $2`, [
        env.orgId,
        proposedForApproveChain.proposalId,
      ]),
    );
    const resubmittedApproved = await execFull<{ proposalId: string }>(
      env.orgId,
      env.projLead.userId,
      'kernel.proposal.resubmit',
      { id: proposedForApproveChain.proposalId },
    );
    await execMfa(env.orgId, env.owner.userId, 'kernel.proposal.approve', {
      id: resubmittedApproved.proposalId,
      revision: 1,
      acceptFailedChecks: true,
    });

    const liveResubmittedPosted = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId, expenseIds: [expJournal.expense.id] },
    );
    expect(liveResubmittedPosted.items[0]).toMatchObject({
      financeVoucherProposalId: resubmittedApproved.proposalId,
      effectiveVoucherStatus: 'posted',
      proposalStatus: 'executed',
      canResetProposal: false,
    });
    expect(liveResubmittedPosted.items[0]?.journalEntryId).toBeTruthy();

    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.reset_rejected_proposal', {
        projectId,
        expenseId: expJournal.expense.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_PROPOSAL_NOT_RESETTABLE', status: 409 });
  });

  it('enforces explicit human exchangeRate for USD expenses and preserves FX audit trail', async () => {
    const env = await seedOrgWithTeam('fx');
    const today = vnToday();

    const { projectId: usdProjId } = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án khách hàng Mỹ',
        billingMode: 'fixed_fee',
        budgetCurrency: 'USD',
        budgetAmount: '10000.00',
        clientPartyId: env.clientId,
      },
    );

    const usdExp = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create',
      {
        projectId: usdProjId,
        category: 'software',
        title: 'AWS Production Hosting',
        vendorName: 'Amazon Web Services',
        incurredOn: today,
        amount: '120.5000',
        currency: 'USD',
        billable: true,
      },
    );

    // Without human exchangeRate -> 422 PROJECT_EXPENSE_RATE_REQUIRED
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.propose_finance_voucher', {
        projectId: usdProjId,
        expenseId: usdExp.expense.id,
        mode: 'cash_voucher',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_RATE_REQUIRED', status: 422 });

    // With explicit human exchangeRate = 25400 -> 120.5 * 25400 = 3060700 VND
    const proposed = await execFull<ProjectExpenseProposeFinanceVoucherResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.propose_finance_voucher',
      {
        projectId: usdProjId,
        expenseId: usdExp.expense.id,
        mode: 'cash_voucher',
        voucherType: 'bank_debit',
        exchangeRate: '25400',
      },
    );
    expect(proposed.originalAmount).toBe('120.5000');
    expect(proposed.originalCurrency).toBe('USD');
    expect(proposed.exchangeRate).toBe('25400');
    expect(proposed.vndAmount).toBe('3060700');

    // Verify stored proposal payload carries the converted VND amount and FX suffix in description
    const propRow = await withAdmin((c) =>
      c.query<{ payload: { total: string; description: string } }>(
        `SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [env.orgId, proposed.proposalId],
      ),
    );
    expect(propRow.rows[0]?.payload.total).toBe('3060700');
    expect(propRow.rows[0]?.payload.description).toContain('[FX 120.5 USD x 25400]');

    // Pass-through e-invoice draft for USD expense also requires explicit human exchangeRate when Finance is ON
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.create_passthrough_invoice_draft', {
        projectId: usdProjId,
        expenseIds: [usdExp.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_RATE_REQUIRED', status: 422 });

    const usdDraft = await execFull<ProjectExpenseCreatePassthroughInvoiceDraftResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create_passthrough_invoice_draft',
      {
        projectId: usdProjId,
        expenseIds: [usdExp.expense.id],
        vatRate: '10%',
        exchangeRate: '25400',
      },
    );
    expect(usdDraft.mode).toBe('finance_draft');
    expect(usdDraft.appliedExchangeRate).toBe('25400');
    expect(usdDraft.financeInvoiceDraftId).toBeTruthy();
  });

  it('bundles billable expenses into Finance e-invoice draft, prevents double-billing, and supports Finance-OFF fallback', async () => {
    const env = await seedOrgWithTeam('passthrough');
    const today = vnToday();

    const { projectId: projId } = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án truyền thông Q4',
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '80000000.00',
        clientPartyId: env.clientId,
        ownerUserId: env.projLead.userId,
      },
    );

    const billable1 = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create',
      {
        projectId: projId,
        category: 'ads',
        title: 'Chi phí chạy quảng cáo thu hộ tuần 1',
        vendorName: 'Meta Ads',
        incurredOn: today,
        amount: '4000000.0000',
        billable: true,
      },
    );
    const billable2 = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create',
      {
        projectId: projId,
        category: 'travel',
        title: 'Vé máy bay khảo sát hiện trường',
        vendorName: 'Vietnam Airlines',
        incurredOn: today,
        amount: '2500000.0000',
        billable: true,
      },
    );
    const nonBillable = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create',
      {
        projectId: projId,
        category: 'other',
        title: 'Chi phí nội bộ không tính khách',
        incurredOn: today,
        amount: '500000.0000',
        billable: false,
      },
    );

    // 1. Preview excludes non-billable expenses and computes exact decimal.js total
    const preview = await queryFull<ProjectExpensePassthroughHandoffResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.passthrough_handoff',
      { projectId: projId },
    );
    expect(() => zProjectExpensePassthroughHandoffResult.parse(preview)).not.toThrow();
    expect(preview.financeEnabled).toBe(true);
    expect(preview.requiresExchangeRate).toBe(false);
    expect(preview.expenseCount).toBe(2);
    expect(preview.totalAmount).toBe('6500000.0000');
    expect(preview.expenseIds).not.toContain(nonBillable.expense.id);

    // 2. Attempting to bill a non-billable expense -> 422 PROJECT_EXPENSE_NOT_BILLABLE
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.create_passthrough_invoice_draft', {
        projectId: projId,
        expenseIds: [nonBillable.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_NOT_BILLABLE', status: 422 });

    // 3. Create Finance e-invoice draft for billable1 + billable2
    const drafted = await execFull<ProjectExpenseCreatePassthroughInvoiceDraftResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create_passthrough_invoice_draft',
      {
        projectId: projId,
        expenseIds: [billable1.expense.id, billable2.expense.id],
        vatRate: '10%',
      },
    );
    expect(() => zProjectExpenseCreatePassthroughInvoiceDraftResult.parse(drafted)).not.toThrow();
    expect(drafted.mode).toBe('finance_draft');
    expect(drafted.financeEnabled).toBe(true);
    expect(drafted.financeInvoiceDraftId).toBeTruthy();
    expect(drafted.financeDraftState).toBe('draft');
    expect(drafted.expenseCount).toBe(2);
    expect(drafted.totalAmount).toBe('6500000.0000');
    // 6,500,000 * 1.10 = 7,150,000 VND
    expect(drafted.financeDraftTotal).toBe('7150000');
    expect(drafted.marginSummary.unbilledExpenseAmount).toBe('0.0000');

    // 4. Double-billing and post-billing edit/delete return 409 PROJECT_EXPENSE_ALREADY_BILLED
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.create_passthrough_invoice_draft', {
        projectId: projId,
        expenseIds: [billable1.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_ALREADY_BILLED', status: 409 });

    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.update', {
        projectId: projId,
        expenseId: billable1.expense.id,
        title: 'Sửa chi phí đã lập hóa đơn thu hộ',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_ALREADY_BILLED', status: 409 });

    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.delete', {
        projectId: projId,
        expenseId: billable1.expense.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_ALREADY_BILLED', status: 409 });

    // 5. Live finance status resolves the e-invoice draft state
    const liveStatus = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId: projId, expenseIds: [billable1.expense.id] },
    );
    expect(liveStatus.items[0]).toMatchObject({
      expenseId: billable1.expense.id,
      financeInvoiceDraftId: drafted.financeInvoiceDraftId,
      financeDraftState: 'draft',
      financeDraftTotal: '7150000',
    });

    // 5a. While the Finance draft still exists (even in 'draft' state), unmark_billed is refused
    //     so users cannot orphan an active draft and double-bill the same expenses.
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.unmark_billed', {
        projectId: projId,
        expenseIds: [billable1.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_INVOICE_DRAFT_ACTIVE', status: 409 });

    // 5a2. Restricted-le_scope project manager (owner of this project, but scoped to another branch)
    //      sees 'unverified' in live_finance_status and is refused unmark_billed even though
    //      finance.einvoice_draft.get returns 404 under RESTRICTIVE le_scope RLS.
    const branchBId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`,
        [env.orgId, env.owner.userId],
      );
      return r.rows[0]!.id;
    });
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [env.orgId, env.projLead.userId, branchBId, env.owner.userId],
      ),
    );
    const liveScopedManager = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.projLead.userId,
      'projects.expense.live_finance_status',
      { projectId: projId, expenseIds: [billable1.expense.id] },
    );
    expect(liveScopedManager.items[0]).toMatchObject({
      expenseId: billable1.expense.id,
      financeInvoiceDraftId: drafted.financeInvoiceDraftId,
      financeDraftState: 'unverified',
      financeDraftTotal: null,
    });
    await expect(
      execFull(env.orgId, env.projLead.userId, 'projects.expense.unmark_billed', {
        projectId: projId,
        expenseIds: [billable1.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_INVOICE_UNVERIFIED', status: 409 });

    // 5b. Draft deleted in Finance -> owner sees financeDraftState='deleted' -> unmark_billed unlocks -> re-bill succeeds
    await execFull(env.orgId, env.owner.userId, 'finance.einvoice_draft.delete', {
      draftId: drafted.financeInvoiceDraftId!,
    });

    const liveAfterDelete = await queryFull<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId: projId, expenseIds: [billable1.expense.id] },
    );
    expect(liveAfterDelete.items[0]?.financeDraftState).toBe('deleted');

    const unmarkedAfterDelete = await execFull<ProjectExpenseUnmarkBilledResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.unmark_billed',
      {
        projectId: projId,
        expenseIds: [billable1.expense.id, billable2.expense.id],
      },
    );
    expect(() => zProjectExpenseUnmarkBilledResult.parse(unmarkedAfterDelete)).not.toThrow();
    expect(unmarkedAfterDelete.unmarkedCount).toBe(2);
    expect(unmarkedAfterDelete.expenses.every((e) => e.billedAt === null && e.financeInvoiceDraftId === null)).toBe(true);
    expect(unmarkedAfterDelete.marginSummary.unbilledExpenseAmount).toBe('6500000.0000');

    // Re-bill into a fresh Finance e-invoice draft
    const rebilled = await execFull<ProjectExpenseCreatePassthroughInvoiceDraftResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create_passthrough_invoice_draft',
      {
        projectId: projId,
        expenseIds: [billable1.expense.id, billable2.expense.id],
        vatRate: '10%',
      },
    );
    expect(rebilled.financeInvoiceDraftId).toBeTruthy();
    expect(rebilled.financeInvoiceDraftId).not.toBe(drafted.financeInvoiceDraftId);

    // 5c. Once the Finance e-invoice is issued, unmark_billed is strictly refused for both owner (409 ISSUED)
    //     and the restricted-le_scope project manager (409 UNVERIFIED)
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`SET LOCAL session_replication_role = replica`);
        await c.query(
          `UPDATE ludy_finance.einvoice_draft
              SET state = 'issued',
                  provider_ref = 'sbx-test',
                  issued_number = 'C26TAA/1',
                  submitted_at = pg_catalog.now(),
                  issued_at = pg_catalog.now()
            WHERE org_id = $1 AND id = $2`,
          [env.orgId, rebilled.financeInvoiceDraftId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.expense.unmark_billed', {
        projectId: projId,
        expenseIds: [billable1.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_INVOICE_ISSUED', status: 409 });
    await expect(
      execFull(env.orgId, env.projLead.userId, 'projects.expense.unmark_billed', {
        projectId: projId,
        expenseIds: [billable1.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_INVOICE_UNVERIFIED', status: 409 });

    // 6. Finance OFF fallback: propose_finance_voucher fails with 404 MODULE_OFF,
    //    passthrough invoice draft falls back cleanly to manual_ref, unmark_billed works for manual_ref
    //    (but refuses linked Finance drafts when Finance is off), and live_finance_status reports financeEnabled=false
    const billable3 = await execNoFinance<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create',
      {
        projectId: projId,
        category: 'equipment',
        title: 'Thuê máy chiếu sự kiện',
        incurredOn: today,
        amount: '1200000.0000',
        billable: true,
      },
    );

    await expect(
      execNoFinance(env.orgId, env.owner.userId, 'projects.expense.propose_finance_voucher', {
        projectId: projId,
        expenseId: billable3.expense.id,
        mode: 'cash_voucher',
      }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    const manualBilled = await execNoFinance<ProjectExpenseCreatePassthroughInvoiceDraftResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create_passthrough_invoice_draft',
      {
        projectId: projId,
        expenseIds: [billable3.expense.id],
        invoiceRef: 'INV-MANUAL-2026-09',
      },
    );
    expect(manualBilled.mode).toBe('manual_ref');
    expect(manualBilled.financeEnabled).toBe(false);
    expect(manualBilled.financeInvoiceDraftId).toBeNull();
    expect(manualBilled.invoiceRef).toBe('INV-MANUAL-2026-09');

    // Manual ref can be unmarked even when Finance is OFF; linked Finance draft cannot be verified when Finance is OFF
    const unmarkedManual = await execNoFinance<ProjectExpenseUnmarkBilledResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.unmark_billed',
      {
        projectId: projId,
        expenseIds: [billable3.expense.id],
      },
    );
    expect(unmarkedManual.unmarkedCount).toBe(1);
    expect(unmarkedManual.expenses[0]?.billedAt).toBeNull();

    await expect(
      execNoFinance(env.orgId, env.owner.userId, 'projects.expense.unmark_billed', {
        projectId: projId,
        expenseIds: [billable1.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_INVOICE_UNVERIFIED', status: 409 });

    const liveNoFinance = await queryNoFinance<ProjectExpenseLiveFinanceStatusResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.live_finance_status',
      { projectId: projId, expenseIds: [billable1.expense.id, billable3.expense.id] },
    );
    expect(liveNoFinance.financeEnabled).toBe(false);
    expect(liveNoFinance.items.every((item) => item.financeDraftState === null)).toBe(true);
  });

  it('enforces manager-only RBAC, private-project visibility, and cross-org tenant isolation', async () => {
    const orgA = await seedOrgWithTeam('sec-a');
    const orgB = await seedOrgWithTeam('sec-b');
    const today = vnToday();

    const { projectId: projAId } = await execFull<{ projectId: string }>(
      orgA.orgId,
      orgA.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án bảo mật A',
        ownerUserId: orgA.projLead.userId,
        visibility: 'private',
        budgetCurrency: 'VND',
      },
    );

    const expA = await execFull<ProjectExpenseMutateResult>(
      orgA.orgId,
      orgA.owner.userId,
      'projects.expense.create',
      {
        projectId: projAId,
        category: 'other',
        title: 'Chi phí mật A',
        incurredOn: today,
        amount: '900000.0000',
        billable: true,
      },
    );

    // Non-manager member and viewer are denied on every new query and command on a private project:
    // queries hide private projects via RLS (404), member commands get 404, viewer commands get 403 at WRITERS gate.
    for (const actor of [orgA.member, orgA.viewer]) {
      await expect(
        queryFull(orgA.orgId, actor.userId, 'projects.expense.passthrough_handoff', {
          projectId: projAId,
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

      await expect(
        queryFull(orgA.orgId, actor.userId, 'projects.expense.live_finance_status', {
          projectId: projAId,
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

      const expectedCmdErr =
        actor === orgA.viewer
          ? { code: 'FORBIDDEN', status: 403 }
          : { code: 'PROJECT_NOT_FOUND', status: 404 };

      await expect(
        execFull(orgA.orgId, actor.userId, 'projects.expense.propose_finance_voucher', {
          projectId: projAId,
          expenseId: expA.expense.id,
        }),
      ).rejects.toMatchObject(expectedCmdErr);

      await expect(
        execFull(orgA.orgId, actor.userId, 'projects.expense.create_passthrough_invoice_draft', {
          projectId: projAId,
          expenseIds: [expA.expense.id],
        }),
      ).rejects.toMatchObject(expectedCmdErr);

      await expect(
        execFull(orgA.orgId, actor.userId, 'projects.expense.reset_rejected_proposal', {
          projectId: projAId,
          expenseId: expA.expense.id,
        }),
      ).rejects.toMatchObject(expectedCmdErr);
    }

    // Org-visible project: non-owner member still gets 403 FORBIDDEN on manager-only endpoints
    const { projectId: orgVisibleProjId } = await execFull<{ projectId: string }>(
      orgA.orgId,
      orgA.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án toàn công ty A',
        ownerUserId: orgA.projLead.userId,
        visibility: 'org',
        budgetCurrency: 'VND',
      },
    );
    const expOrgVis = await execFull<ProjectExpenseMutateResult>(
      orgA.orgId,
      orgA.owner.userId,
      'projects.expense.create',
      {
        projectId: orgVisibleProjId,
        category: 'software',
        title: 'Phần mềm A',
        incurredOn: today,
        amount: '300000.0000',
        billable: true,
      },
    );
    await expect(
      queryFull(orgA.orgId, orgA.member.userId, 'projects.expense.passthrough_handoff', {
        projectId: orgVisibleProjId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      queryFull(orgA.orgId, orgA.viewer.userId, 'projects.expense.live_finance_status', {
        projectId: orgVisibleProjId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      execFull(orgA.orgId, orgA.member.userId, 'projects.expense.propose_finance_voucher', {
        projectId: orgVisibleProjId,
        expenseId: expOrgVis.expense.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org isolation: Org B owner cannot read or mutate Org A's project or expenses (404 PROJECT_NOT_FOUND)
    await expect(
      queryFull(orgB.orgId, orgB.owner.userId, 'projects.expense.passthrough_handoff', {
        projectId: orgVisibleProjId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      execFull(orgB.orgId, orgB.owner.userId, 'projects.expense.propose_finance_voucher', {
        projectId: orgVisibleProjId,
        expenseId: expOrgVis.expense.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      execFull(orgB.orgId, orgB.owner.userId, 'projects.expense.create_passthrough_invoice_draft', {
        projectId: orgVisibleProjId,
        expenseIds: [expOrgVis.expense.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
  });

  it('defaults pass-through invoice draft VAT to 8% on 2026-12-31 VN and 10% on 2027-01-01 VN when omitted (#14177)', async () => {
    const env = await seedOrgWithTeam('vat-2027');
    const { projectId: projId } = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án kiểm tra VAT 2027',
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '10000000.00',
        clientPartyId: env.clientId,
        ownerUserId: env.projLead.userId,
      },
    );
    const expDec = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create',
      {
        projectId: projId,
        category: 'ads',
        title: 'Chi hộ ngày 31/12/2026',
        incurredOn: '2026-12-31',
        amount: '1000000.0000',
        billable: true,
      },
    );
    const expJan = await execFull<ProjectExpenseMutateResult>(
      env.orgId,
      env.owner.userId,
      'projects.expense.create',
      {
        projectId: projId,
        category: 'ads',
        title: 'Chi hộ ngày 01/01/2027',
        incurredOn: '2027-01-01',
        amount: '1000000.0000',
        billable: true,
      },
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T16:59:59Z')); // 2026-12-31 23:59:59 VN
      const decDraft = await execFull<ProjectExpenseCreatePassthroughInvoiceDraftResult>(
        env.orgId,
        env.owner.userId,
        'projects.expense.create_passthrough_invoice_draft',
        { projectId: projId, expenseIds: [expDec.expense.id] },
      );
      expect(decDraft.financeDraftTotal).toBe('1080000');

      vi.setSystemTime(new Date('2026-12-31T17:00:00Z')); // 2027-01-01 00:00:00 VN
      await expect(
        execFull(env.orgId, env.owner.userId, 'projects.expense.create_passthrough_invoice_draft', {
          projectId: projId,
          expenseIds: [expJan.expense.id],
          vatRate: '8%',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_VAT_OUTSIDE_REDUCED_PERIOD', status: 422 });

      const janDraft = await execFull<ProjectExpenseCreatePassthroughInvoiceDraftResult>(
        env.orgId,
        env.owner.userId,
        'projects.expense.create_passthrough_invoice_draft',
        { projectId: projId, expenseIds: [expJan.expense.id] },
      );
      expect(janDraft.financeDraftTotal).toBe('1100000');
    } finally {
      vi.useRealTimers();
    }
  });
});
