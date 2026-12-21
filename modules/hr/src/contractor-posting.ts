// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-2, #7407): TT133 / TT99 Finance ledger posting proposal for approved/paid CTV payouts.
// Creates ONE balanced finance.journal_voucher.record proposal via kernel.proposal.request (R3 financial,
// human Inbox approval required; never auto-posts). Zero-setup fallback to TT133 when Finance is unconfigured.
// Non-authoritative regulatory commentary pending formal confirmation (#2535).
import {
  HR_CONTRACTOR_POSTING_REGULATORY_NOTE,
  JOURNAL_VOUCHER_COMMAND,
  zHrContractorPostingSubmit,
  type HrContractorPostingResult,
  type HrPayFunction,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import {
  CONTRACTOR_POSTING_MAPS,
  buildContractorPostingLines,
  money,
  type PayrollRegime,
} from '@ludy/l10n-vn';
import { MANAGERS, assertLegalEntityAllowed, resolveEntity } from './employees.ts';
import { isoDate as iso } from './payroll-dates.ts';

export const contractorPostingSubmit = defineCommand({
  name: 'hr.contractor.posting.submit',
  input: zHrContractorPostingSubmit,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  // Intentionally omits `writes`: calls `ctx.run('kernel.proposal.request', ...)`,
  // which inserts into `ludy_kernel.proposal` without its own `writes` declaration.
  handler: async (ctx, input): Promise<HrContractorPostingResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới lập được đề xuất hạch toán chi trả CTV');
    }

    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);

    let q = ctx.trx
      .selectFrom('ludy_hr.contractor_payout')
      .select([
        'id',
        'payout_date',
        'cost_function',
        'gross_amount',
        'pit_amount',
        'net_amount',
        'status',
        'finance_proposal_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('payout_month', '=', input.payoutMonth);

    const uniqueIds = input.payoutIds ? [...new Set(input.payoutIds)] : null;
    if (uniqueIds) {
      q = q.where('id', 'in', uniqueIds);
    } else {
      q = q.where('status', 'in', ['approved', 'paid']);
    }

    const rows = await q.orderBy('id', 'asc').forUpdate().execute();

    if (uniqueIds && rows.length !== uniqueIds.length) {
      throw new DomainError(
        'HR_CONTRACTOR_PAYOUT_NOT_FOUND',
        404,
        'Một hoặc nhiều khoản chi trả cộng tác viên không thuộc tháng và pháp nhân đã chọn',
      );
    }

    if (uniqueIds && rows.some((r) => r.status !== 'approved' && r.status !== 'paid')) {
      throw new DomainError(
        'HR_CONTRACTOR_PAYOUT_NOT_APPROVED',
        409,
        'Chỉ khoản chi trả cộng tác viên đã duyệt hoặc đã chi mới được lập đề xuất hạch toán',
      );
    }

    if (rows.length === 0) {
      throw new DomainError(
        'HR_CONTRACTOR_PAYOUT_NOTHING_TO_POST',
        422,
        'Không có khoản chi trả cộng tác viên đã duyệt hoặc đã chi nào trong tháng này để hạch toán',
      );
    }

    const existingProposalIds = [
      ...new Set(rows.map((r) => r.finance_proposal_id).filter((id): id is string => id !== null)),
    ];
    const activeProposalIds = new Set<string>();
    if (existingProposalIds.length > 0) {
      const existingProposals = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', existingProposalIds)
        .execute();
      for (const prop of existingProposals) {
        if (prop.status !== 'rejected' && prop.status !== 'expired') {
          activeProposalIds.add(prop.id);
        }
      }
    }

    const eligible = rows.filter(
      (r) => r.finance_proposal_id === null || !activeProposalIds.has(r.finance_proposal_id),
    );

    if (uniqueIds && eligible.length !== rows.length) {
      throw new DomainError(
        'HR_CONTRACTOR_POSTING_ALREADY_PROPOSED',
        409,
        'Khoản chi trả đã có đề xuất hạch toán đang chờ duyệt hoặc đã được ghi sổ',
      );
    }

    if (eligible.length === 0) {
      throw new DomainError(
        'HR_CONTRACTOR_POSTING_ALREADY_PROPOSED',
        409,
        'Tất cả khoản chi trả cộng tác viên trong tháng này đã có đề xuất hạch toán hoặc đã ghi sổ',
      );
    }

    const latestPayoutDate = eligible.reduce(
      (maxDate, r) => {
        const d = iso(r.payout_date);
        return d > maxDate ? d : maxDate;
      },
      iso(eligible[0]!.payout_date),
    );
    const postingDate = input.postingDate ?? latestPayoutDate;

    let regime: PayrollRegime = 'tt133';
    if (ctx.installed('finance')) {
      try {
        const res = await ctx.tryRun<{ regime: string; chartVersion: string }>(
          'finance.payroll_posting.regime',
          { legalEntityId, date: postingDate },
          {
            recover: (refusal) =>
              refusal.code === 'MODULE_OFF' ||
              refusal.code === 'NOT_FOUND' ||
              refusal.code === 'FINANCE_LEDGER_UNCONFIGURED',
          },
        );
        if (res.status === 'ok' && res.value.regime === 'tt99') {
          regime = 'tt99';
        }
      } catch (err) {
        // resolveNested throws COMMAND_NOT_FOUND before the savepoint when Finance commands are unregistered;
        // rethrow all other errors (including DB/transient Errors and permission refusals) so TT99 never silently falls back to TT133.
        if (!(err instanceof DomainError && err.code === 'COMMAND_NOT_FOUND')) {
          throw err;
        }
      }
    }

    const tenantLocale = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('base_currency')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    if (tenantLocale.base_currency !== 'VND') {
      throw new DomainError(
        'HR_POSTING_REQUIRES_VND',
        422,
        'Hạch toán chi trả cộng tác viên sang Tài chính hiện chỉ hỗ trợ tổ chức dùng đồng tiền cơ sở VND',
      );
    }

    const built = buildContractorPostingLines({
      regime,
      payableChoice: input.payableAccount,
      costFunctionOverride: input.costFunction,
      items: eligible.map((r) => ({
        costFunction: r.cost_function as HrPayFunction,
        grossAmount: money(String(r.gross_amount)).toFixed(0),
        pitAmount: money(String(r.pit_amount)).toFixed(0),
        netAmount: money(String(r.net_amount)).toFixed(0),
      })),
    });

    const monthLabel = `${input.payoutMonth.slice(5, 7)}/${input.payoutMonth.slice(0, 4)}`;
    const description = `Hạch toán chi trả cộng tác viên tháng ${monthLabel} (${eligible.length} khoản)`;

    const proposalRes = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: JOURNAL_VOUCHER_COMMAND,
      input: {
        date: postingDate,
        description,
        lines: built.lines,
        legalEntityId,
      },
    });

    const eligibleIds = eligible.map((r) => r.id);
    await ctx.trx
      .updateTable('ludy_hr.contractor_payout')
      .set({
        finance_proposal_id: proposalRes.proposalId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', eligibleIds)
      .execute();

    const auditPayableAccount = CONTRACTOR_POSTING_MAPS[regime].payable[input.payableAccount];
    const payoutCount = eligible.length;
    ctx.audit({
      legalEntityId,
      payoutMonth: input.payoutMonth,
      postingDate,
      regime,
      payableAccount: auditPayableAccount,
      proposalId: proposalRes.proposalId,
      payoutCount,
    });

    return {
      proposalId: proposalRes.proposalId,
      legalEntityId,
      payoutMonth: input.payoutMonth,
      postingDate,
      regime,
      payableAccount: built.payableAccount,
      payoutCount: eligible.length,
      grossTotal: built.grossTotal,
      pitTotal: built.pitTotal,
      netTotal: built.netTotal,
      lines: built.lines,
      regulatoryNote: HR_CONTRACTOR_POSTING_REGULATORY_NOTE,
    };
  },
});

export const hrContractorPostingCommands = [contractorPostingSubmit];
