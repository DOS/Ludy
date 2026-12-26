// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-2, #7407): Contractor service payouts, TT111/2013 Art. 25 PIT withholding (0%/10%/20%),
// monthly split-payment warning, and draft -> approved -> paid / void lifecycle.
import {
  HR_CONTRACTOR_ERASED_NAME,
  tableWrite,
  zHrContractorPayoutCreate,
  zHrContractorPayoutList,
  zHrContractorPayoutMarkPaid,
  zHrContractorPayoutRef,
  zHrContractorPayoutStatuses,
  zHrContractorPayoutVoid,
  type HrContractorPayoutPaymentMethod,
  type HrContractorPayoutStatus,
  type HrContractorPayoutStatusItem,
  type HrContractorPayoutSummary,
  type HrContractorPayoutWriteResult,
  type HrPayFunction,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
} from '@ludy/kernel-runtime';
import {
  computeContractorPit,
  computeGlobalContractorPayout,
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  sum,
} from '@ludy/l10n-vn';
import { loadContractorForWrite, lockContractorErasure } from './contractors.ts';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  userOf,
} from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const PAYOUT_CREATE_COLUMNS = [
  'org_id',
  'legal_entity_id',
  'contractor_id',
  'payout_month',
  'payout_date',
  'description',
  'cost_function',
  'gross_amount',
  'pit_rate',
  'pit_amount',
  'net_amount',
  'exemption_commitment_id',
  'split_payment_warning',
  'status',
  'payment_method',
  'currency',
  'localization_pack',
  'notes',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const payoutNotFound = () =>
  new DomainError('HR_CONTRACTOR_PAYOUT_NOT_FOUND', 404, 'Không tìm thấy khoản chi trả cộng tác viên này');

const invalidPayoutState = (message: string) =>
  new DomainError('HR_CONTRACTOR_PAYOUT_INVALID_STATE', 409, message);

const payoutTargetOf = (input: { payoutId: string }) => ({
  type: 'hr.contractor_payout',
  id: input.payoutId,
});

async function loadLockedPayout(ctx: CommandContext, payoutId: string) {
  const pre = await ctx.trx
    .selectFrom('ludy_hr.contractor_payout')
    .select(['id', 'contractor_id', 'legal_entity_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', payoutId)
    .executeTakeFirst();
  if (!pre) throw payoutNotFound();

  await lockContractorErasure(ctx.trx, ctx.orgId, pre.contractor_id);
  await loadContractorForWrite(ctx, pre.contractor_id);

  const payout = await ctx.trx
    .selectFrom('ludy_hr.contractor_payout')
    .select([
      'id',
      'legal_entity_id',
      'contractor_id',
      'payout_month',
      'payout_date',
      'cost_function',
      'gross_amount',
      'pit_rate',
      'pit_amount',
      'net_amount',
      'exemption_commitment_id',
      'split_payment_warning',
      'status',
      'payment_method',
      'currency',
      'localization_pack',
      'finance_proposal_id',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', payoutId)
    .forUpdate()
    .executeTakeFirst();
  if (!payout) throw payoutNotFound();
  await assertLegalEntityAllowed(ctx, payout.legal_entity_id);
  return payout;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function readTenantContractorPack(
  ctx: CommandContext,
): Promise<{ base_currency: string; localization_pack: 'vn' | 'global' }> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['base_currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return tenant ?? { base_currency: 'VND', localization_pack: 'vn' };
}

function formatContractorAmount(raw: unknown, currency: string): string {
  const minorUnits = payrollCurrencyMinorUnits(currency);
  return formatPayrollAmount(money(String(raw)), minorUnits);
}

export const contractorPayoutCreate = defineCommand({
  name: 'hr.contractor.payout.create',
  input: zHrContractorPayoutCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'contractor_payout', PAYOUT_CREATE_COLUMNS)],
  handler: async (ctx, input): Promise<HrContractorPayoutWriteResult> => {
    const userId = userOf(ctx.actor);
    const tenant = await readTenantContractorPack(ctx);
    await lockContractorErasure(ctx.trx, ctx.orgId, input.contractorId);
    const contractor = await loadContractorForWrite(ctx, input.contractorId);
    if (contractor.status !== 'active') {
      throw new DomainError('HR_CONTRACTOR_ENDED', 409, 'Cộng tác viên này đã ngừng hợp tác');
    }

    const payoutMonth = input.payoutDate.slice(0, 7);
    const taxYear = Number(input.payoutDate.slice(0, 4));
    const hasTaxCode = contractor.has_tax_code && contractor.tax_code_sealed !== null;

    let pit: {
      grossAmount: string;
      pitRate: string;
      pitAmount: string;
      netAmount: string;
      exemptionCommitmentId: string | null;
      splitPaymentWarning: boolean;
    };

    if (tenant.localization_pack === 'global') {
      try {
        const globalCalc = computeGlobalContractorPayout({
          grossAmount: input.grossAmount,
          currency: tenant.base_currency,
          ...(input.withholdingMode !== undefined ? { withholdingMode: input.withholdingMode } : {}),
          withholdingFlatAmount: input.withholdingFlatAmount ?? null,
          withholdingRatePct: input.withholdingRatePct ?? null,
        });
        pit = {
          grossAmount: globalCalc.grossAmount,
          pitRate: globalCalc.pitRate,
          pitAmount: globalCalc.pitAmount,
          netAmount: globalCalc.netAmount,
          exemptionCommitmentId: null,
          splitPaymentWarning: false,
        };
      } catch (err) {
        throw new DomainError(
          'VALIDATION',
          422,
          err instanceof Error ? err.message : 'Invalid global contractor payout input',
        );
      }
    } else {
      if (!/^[1-9]\d{0,14}$/.test(input.grossAmount.trim())) {
        throw new DomainError(
          'VALIDATION',
          422,
          'Số tiền chi trả cộng tác viên bằng VND phải là số nguyên dương',
        );
      }
      // Parent contractor row is already locked FOR UPDATE above via lockContractorErasure + loadContractorForWrite,
      // which serializes concurrent payout.create calls for this contractor before summing existing monthly payouts
      // scoped to the contractor's legal entity (TT111/2013 Art. 25).
      const existingMonthlyRows = await ctx.trx
        .selectFrom('ludy_hr.contractor_payout')
        .select(['gross_amount'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', contractor.legal_entity_id)
        .where('contractor_id', '=', input.contractorId)
        .where('payout_month', '=', payoutMonth)
        .where('status', '!=', 'void')
        .execute();
      const existingMonthlyNonVoidGross = sum(existingMonthlyRows.map((r) => String(r.gross_amount))).toFixed(0);

      const activeCommitment =
        contractor.residency_status === 'resident' && hasTaxCode
          ? await ctx.trx
              .selectFrom('ludy_hr.contractor_commitment')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('contractor_id', '=', input.contractorId)
              .where('tax_year', '=', taxYear)
              .where('status', '=', 'active')
              .where('estimated_annual_income_below_threshold', '=', true)
              .executeTakeFirst()
          : undefined;

      pit = computeContractorPit({
        grossAmount: input.grossAmount,
        residencyStatus: contractor.residency_status as 'resident' | 'non_resident',
        hasTaxCode,
        activeCommitmentId: activeCommitment?.id ?? null,
        existingMonthlyNonVoidGross,
      });
    }

    const row = await ctx.trx
      .insertInto('ludy_hr.contractor_payout')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: contractor.legal_entity_id,
        contractor_id: input.contractorId,
        payout_month: payoutMonth,
        payout_date: input.payoutDate,
        description: input.description,
        cost_function: input.costFunction,
        gross_amount: pit.grossAmount,
        pit_rate: pit.pitRate,
        pit_amount: pit.pitAmount,
        net_amount: pit.netAmount,
        exemption_commitment_id: pit.exemptionCommitmentId,
        split_payment_warning: pit.splitPaymentWarning,
        status: 'draft',
        payment_method: input.paymentMethod,
        currency: tenant.base_currency,
        localization_pack: tenant.localization_pack,
        notes: input.notes ?? null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const usedExemptionCommitment = pit.exemptionCommitmentId !== null;
    const splitPaymentWarning = pit.splitPaymentWarning === true;
    const hasNotes = input.notes !== undefined && input.notes !== null;
    ctx.audit({
      payoutId: row.id,
      contractorId: input.contractorId,
      legalEntityId: contractor.legal_entity_id,
      payoutMonth,
      payoutDate: input.payoutDate,
      costFunction: input.costFunction,
      residencyStatus: contractor.residency_status,
      hasTaxCode,
      usedExemptionCommitment,
      splitPaymentWarning,
      paymentMethod: input.paymentMethod,
      hasNotes,
    });

    return {
      payoutId: row.id,
      contractorId: input.contractorId,
      status: 'draft',
      currency: tenant.base_currency,
      localizationPack: tenant.localization_pack,
      pitRate: pit.pitRate,
      pitAmount: pit.pitAmount,
      netAmount: pit.netAmount,
      exemptionCommitmentId: pit.exemptionCommitmentId,
      splitPaymentWarning: pit.splitPaymentWarning,
    };
  },
});

export const contractorPayoutApprove = defineCommand({
  name: 'hr.contractor.payout.approve',
  input: zHrContractorPayoutRef,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: payoutTargetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contractor_payout', [
      'status',
      'approved_by',
      'approved_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrContractorPayoutWriteResult> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để duyệt khoản chi trả cộng tác viên',
      );
    }
    const userId = userOf(ctx.actor);
    const payout = await loadLockedPayout(ctx, input.payoutId);
    if (payout.status !== 'draft') {
      throw invalidPayoutState('Chỉ duyệt được khoản chi trả cộng tác viên đang ở trạng thái nháp');
    }

    await ctx.trx
      .updateTable('ludy_hr.contractor_payout')
      .set({
        status: 'approved',
        approved_by: userId,
        approved_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payout.id)
      .execute();

    ctx.audit({
      payoutId: payout.id,
      contractorId: payout.contractor_id,
      legalEntityId: payout.legal_entity_id,
      payoutMonth: payout.payout_month,
      status: 'approved',
    });

    return {
      payoutId: payout.id,
      contractorId: payout.contractor_id,
      status: 'approved',
      currency: payout.currency,
      localizationPack: payout.localization_pack,
      pitRate: money(String(payout.pit_rate)).toFixed(4),
      pitAmount: formatContractorAmount(payout.pit_amount, payout.currency),
      netAmount: formatContractorAmount(payout.net_amount, payout.currency),
      exemptionCommitmentId: payout.exemption_commitment_id,
      splitPaymentWarning: payout.split_payment_warning,
    };
  },
});

export const contractorPayoutMarkPaid = defineCommand({
  name: 'hr.contractor.payout.mark_paid',
  input: zHrContractorPayoutMarkPaid,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: payoutTargetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contractor_payout', [
      'status',
      'paid_on',
      'payment_method',
      'notes',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrContractorPayoutWriteResult> => {
    const payout = await loadLockedPayout(ctx, input.payoutId);
    if (payout.status !== 'approved') {
      throw invalidPayoutState('Chỉ đánh dấu đã chi cho khoản chi trả cộng tác viên đã được duyệt');
    }

    const nextMethod = input.paymentMethod ?? (payout.payment_method as HrContractorPayoutPaymentMethod);
    await ctx.trx
      .updateTable('ludy_hr.contractor_payout')
      .set({
        status: 'paid',
        paid_on: input.paidOn,
        payment_method: nextMethod,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payout.id)
      .execute();

    const hasNotes = input.notes !== undefined && input.notes !== null;
    ctx.audit({
      payoutId: payout.id,
      contractorId: payout.contractor_id,
      legalEntityId: payout.legal_entity_id,
      payoutMonth: payout.payout_month,
      paidOn: input.paidOn,
      paymentMethod: nextMethod,
      status: 'paid',
      hasNotes,
    });

    return {
      payoutId: payout.id,
      contractorId: payout.contractor_id,
      status: 'paid',
      currency: payout.currency,
      localizationPack: payout.localization_pack,
      pitRate: money(String(payout.pit_rate)).toFixed(4),
      pitAmount: formatContractorAmount(payout.pit_amount, payout.currency),
      netAmount: formatContractorAmount(payout.net_amount, payout.currency),
      exemptionCommitmentId: payout.exemption_commitment_id,
      splitPaymentWarning: payout.split_payment_warning,
    };
  },
});

export const contractorPayoutVoid = defineCommand({
  name: 'hr.contractor.payout.void',
  input: zHrContractorPayoutVoid,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: payoutTargetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contractor_payout', ['status', 'notes', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrContractorPayoutWriteResult> => {
    const payout = await loadLockedPayout(ctx, input.payoutId);
    if (payout.status !== 'draft' && payout.status !== 'approved') {
      throw invalidPayoutState('Không thể hủy khoản chi trả cộng tác viên đã chi hoặc đã hủy');
    }
    if (payout.finance_proposal_id !== null) {
      const proposal = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', payout.finance_proposal_id)
        .executeTakeFirst();
      if (proposal && (proposal.status === 'pending' || proposal.status === 'approved')) {
        throw new DomainError(
          'HR_CONTRACTOR_PAYOUT_HAS_PROPOSAL',
          409,
          'Khoản chi trả đã gắn đề xuất hạch toán đang chờ duyệt hoặc đã ghi sổ; không thể hủy',
        );
      }
    }

    await ctx.trx
      .updateTable('ludy_hr.contractor_payout')
      .set({
        status: 'void',
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payout.id)
      .execute();

    const hasNotes = input.notes !== undefined && input.notes !== null;
    ctx.audit({
      payoutId: payout.id,
      contractorId: payout.contractor_id,
      legalEntityId: payout.legal_entity_id,
      payoutMonth: payout.payout_month,
      previousStatus: payout.status,
      status: 'void',
      hasNotes,
    });

    return {
      payoutId: payout.id,
      contractorId: payout.contractor_id,
      status: 'void',
      currency: payout.currency,
      localizationPack: payout.localization_pack,
      pitRate: money(String(payout.pit_rate)).toFixed(4),
      pitAmount: formatContractorAmount(payout.pit_amount, payout.currency),
      netAmount: formatContractorAmount(payout.net_amount, payout.currency),
      exemptionCommitmentId: payout.exemption_commitment_id,
      splitPaymentWarning: payout.split_payment_warning,
    };
  },
});

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const contractorPayoutList = defineQuery({
  name: 'hr.contractor.payout.list',
  input: zHrContractorPayoutList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrContractorPayoutSummary[]> => {
    let q = ctx.trx
      .selectFrom('ludy_hr.contractor_payout as p')
      .innerJoin('ludy_hr.contractor as c', (join) =>
        join.onRef('c.org_id', '=', 'p.org_id').onRef('c.id', '=', 'p.contractor_id'),
      )
      .select([
        'p.id',
        'p.legal_entity_id',
        'p.contractor_id',
        'p.payout_month',
        'p.payout_date',
        'p.description',
        'p.cost_function',
        'p.gross_amount',
        'p.pit_rate',
        'p.pit_amount',
        'p.net_amount',
        'p.exemption_commitment_id',
        'p.split_payment_warning',
        'p.status',
        'p.currency',
        'p.localization_pack',
        'p.approved_by',
        'p.approved_at',
        'p.paid_on',
        'p.payment_method',
        'p.finance_proposal_id',
        'p.notes',
        'p.created_at',
        'c.display_name',
        'c.residency_status',
        'c.bank_code',
        'c.bank_account_sealed',
        'c.has_tax_code',
        'c.tax_code_sealed',
        'c.erased_at',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('p.legal_entity_id'));

    if (input.legalEntityId !== undefined) {
      q = q.where('p.legal_entity_id', '=', input.legalEntityId);
    }
    if (input.contractorId !== undefined) {
      q = q.where('p.contractor_id', '=', input.contractorId);
    }
    if (input.payoutMonth !== undefined) {
      q = q.where('p.payout_month', '=', input.payoutMonth);
    }
    if (input.status !== 'all') {
      q = q.where('p.status', '=', input.status);
    }

    const rows = await q
      .orderBy('p.payout_date', 'desc')
      .orderBy('p.created_at', 'desc')
      .orderBy('p.id', 'desc')
      .limit(input.limit)
      .execute();

    if (rows.length === 0) return [];

    const proposalIds = [
      ...new Set(rows.map((r) => r.finance_proposal_id).filter((id): id is string => id !== null)),
    ];
    const proposalStatusById = new Map<string, 'pending' | 'approved' | 'rejected' | 'expired'>();
    if (proposalIds.length > 0) {
      const proposalRows = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', proposalIds)
        .execute();
      for (const prop of proposalRows) {
        if (
          prop.status === 'pending' ||
          prop.status === 'approved' ||
          prop.status === 'rejected' ||
          prop.status === 'expired'
        ) {
          proposalStatusById.set(prop.id, prop.status);
        }
      }
    }

    return rows.map((r) => {
      const contractorErased = r.erased_at !== null;
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        contractorId: r.contractor_id,
        contractorName: contractorErased ? HR_CONTRACTOR_ERASED_NAME : r.display_name,
        contractorResidencyStatus: r.residency_status as 'resident' | 'non_resident',
        contractorBankCode: contractorErased ? null : r.bank_code,
        contractorBankAccountMasked: !contractorErased && r.bank_account_sealed !== null ? '****' : null,
        contractorHasBankAccount: !contractorErased && r.bank_account_sealed !== null,
        contractorHasTaxCode: !contractorErased && r.has_tax_code && r.tax_code_sealed !== null,
        contractorErased,
        payoutMonth: r.payout_month,
        payoutDate: iso(r.payout_date),
        description: r.description,
        costFunction: r.cost_function as HrPayFunction,
        grossAmount: formatContractorAmount(r.gross_amount, r.currency),
        pitRate: money(String(r.pit_rate)).toFixed(4),
        pitAmount: formatContractorAmount(r.pit_amount, r.currency),
        netAmount: formatContractorAmount(r.net_amount, r.currency),
        exemptionCommitmentId: r.exemption_commitment_id,
        splitPaymentWarning: r.split_payment_warning,
        status: r.status as HrContractorPayoutStatus,
        currency: r.currency,
        localizationPack: r.localization_pack,
        approvedBy: r.approved_by,
        approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null,
        paidOn: r.paid_on === null ? null : iso(r.paid_on),
        paymentMethod: r.payment_method as HrContractorPayoutPaymentMethod,
        financeProposalId: r.finance_proposal_id,
        financeProposalStatus: r.finance_proposal_id
          ? (proposalStatusById.get(r.finance_proposal_id) ?? null)
          : null,
        notes: contractorErased ? null : r.notes,
        createdAt: new Date(r.created_at).toISOString(),
      };
    });
  },
});

// Zero-PII status-only lookup for cross-module bridges (for example Projects timesheet handoff
// verification and unmark guards). Returns only payoutId and lifecycle status under org_id +
// legalEntityScopeSql; wages, tax codes, bank info, and contractor names stay behind sensitive
// `hr.contractor.payout.list`.
export const contractorPayoutStatuses = defineQuery({
  name: 'hr.contractor.payout.statuses',
  input: zHrContractorPayoutStatuses,
  access: MANAGERS,
  handler: async (ctx, input): Promise<HrContractorPayoutStatusItem[]> => {
    const uniqueIds = [...new Set(input.payoutIds.map((id) => id.toLowerCase()))];
    if (uniqueIds.length === 0) return [];
    const rows = await ctx.trx
      .selectFrom('ludy_hr.contractor_payout')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', uniqueIds)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute();
    return rows.map((r) => ({
      payoutId: r.id,
      status: r.status as HrContractorPayoutStatus,
    }));
  },
});

export const hrContractorPayoutCommands = [
  contractorPayoutCreate,
  contractorPayoutApprove,
  contractorPayoutMarkPaid,
  contractorPayoutVoid,
];

export const hrContractorPayoutQueries = [contractorPayoutList, contractorPayoutStatuses];
