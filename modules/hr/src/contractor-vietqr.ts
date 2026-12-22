// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-2, #7407): Non-custodial NAPAS 247 VietQR payout generator for approved CTV payouts.
// Gated behind owner/admin access, fresh 5-min MFA step-up (hasFreshMfa), and legal-entity scope.
// Opens bank_account_sealed via SubjectVault only here and uses zero-PII transfer memo CTV<YYYYMM>.
import {
  HR_CONTRACTOR_ERASED_NAME,
  zHrContractorPayoutRef,
  type HrContractorVietQrResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, hasFreshMfa } from '@ludy/kernel-runtime';
import { bankByCode, money, vietQrBinOf, vietQrForBank } from '@ludy/l10n-vn';
import { CONTRACTOR_BANK_ACCOUNT_PLACE, contractorSubjectOf } from './contractors.ts';
import { MANAGERS, assertLegalEntityAllowed } from './employees.ts';
import { cleanPayrollText } from './payroll-payout-lines.ts';
import { maskBankAccountNumber } from './stage11c-ess.ts';

/**
 * Deterministic ASCII alphanumeric transfer memo (zero PII) matching VIETQR_MEMO_PATTERN.
 * Example: '2026-03' -> 'CTV202603'.
 */
export function contractorVietQrMemo(payoutMonth: string): string {
  return `CTV${payoutMonth.slice(0, 4)}${payoutMonth.slice(5, 7)}`;
}

export const contractorVietQrGet = defineQuery({
  name: 'hr.contractor.vietqr.get',
  input: zHrContractorPayoutRef,
  access: MANAGERS,
  sensitive: true,
  stepUp: true,
  auditDetail: () => ({ kind: 'contractor_vietqr' }),
  handler: async (ctx, input): Promise<HrContractorVietQrResult> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để tạo mã VietQR chi trả cộng tác viên',
      );
    }

    const payout = await ctx.trx
      .selectFrom('ludy_hr.contractor_payout')
      .select(['id', 'legal_entity_id', 'contractor_id', 'payout_month', 'net_amount', 'status', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.payoutId)
      .executeTakeFirst();
    if (!payout) {
      throw new DomainError('HR_CONTRACTOR_PAYOUT_NOT_FOUND', 404, 'Không tìm thấy khoản chi trả cộng tác viên này');
    }

    await assertLegalEntityAllowed(ctx, payout.legal_entity_id);

    if (payout.localization_pack !== 'vn' || payout.currency !== 'VND') {
      throw new DomainError(
        'HR_VIETQR_VN_ONLY',
        422,
        'VietQR contractor payout codes are only available for Vietnam VND payouts',
      );
    }

    if (payout.status !== 'approved' && payout.status !== 'paid') {
      throw new DomainError(
        'HR_CONTRACTOR_PAYOUT_NOT_APPROVED',
        409,
        'Chỉ khoản chi trả cộng tác viên đã duyệt hoặc đã chi mới tạo được mã VietQR',
      );
    }

    const net = money(String(payout.net_amount));
    if (!net.isInteger() || net.lte(0)) {
      throw new DomainError(
        'HR_CONTRACTOR_PAYOUT_INVALID_STATE',
        422,
        'Số tiền thực nhận phải là số nguyên dương (VND) để tạo mã VietQR',
      );
    }
    const amount = net.toFixed(0);
    const memo = contractorVietQrMemo(payout.payout_month);

    const contractor = await ctx.trx
      .selectFrom('ludy_hr.contractor')
      .select(['id', 'display_name', 'bank_code', 'bank_account_sealed', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payout.contractor_id)
      .executeTakeFirst();
    if (!contractor) {
      throw new DomainError('HR_CONTRACTOR_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên này');
    }

    let erased = contractor.erased_at !== null;
    let openedAccount: string | null = null;
    if (!erased && contractor.bank_account_sealed !== null) {
      const [unsealed] = await ctx.openMany([
        {
          sealed: contractor.bank_account_sealed,
          place: CONTRACTOR_BANK_ACCOUNT_PLACE,
          ref: contractorSubjectOf(contractor.id),
        },
      ]);
      if (typeof unsealed === 'string') {
        openedAccount = unsealed;
      } else {
        erased = true;
      }
    }

    const displayName = erased ? HR_CONTRACTOR_ERASED_NAME : cleanPayrollText(contractor.display_name);
    const bank = !erased && contractor.bank_code !== null ? bankByCode(contractor.bank_code) : undefined;
    const bankCode = erased ? null : (bank?.code ?? contractor.bank_code ?? null);
    const bankShortName = bank?.shortName ?? null;
    const napasBin = (bank ? vietQrBinOf(bank.code) : undefined) ?? null;

    const cleanedAccount =
      erased || openedAccount === null ? '' : cleanPayrollText(openedAccount).replace(/\s+/g, '');

    if (erased || openedAccount === null || cleanedAccount === '') {
      return {
        payoutId: payout.id,
        contractorId: contractor.id,
        displayName,
        payoutMonth: payout.payout_month,
        bankCode,
        bankShortName,
        napasBin,
        maskedAccount: null,
        accountNumber: null,
        amount,
        memo,
        status: 'missing_account',
        qrPayload: null,
      };
    }

    const maskedAccount = maskBankAccountNumber(cleanedAccount);

    if (!bank) {
      return {
        payoutId: payout.id,
        contractorId: contractor.id,
        displayName,
        payoutMonth: payout.payout_month,
        bankCode,
        bankShortName: null,
        napasBin: null,
        maskedAccount,
        accountNumber: cleanedAccount,
        amount,
        memo,
        status: 'missing_bank',
        qrPayload: null,
      };
    }

    if (napasBin === null) {
      return {
        payoutId: payout.id,
        contractorId: contractor.id,
        displayName,
        payoutMonth: payout.payout_month,
        bankCode: bank.code,
        bankShortName: bank.shortName,
        napasBin: null,
        maskedAccount,
        accountNumber: cleanedAccount,
        amount,
        memo,
        status: 'unsupported_bank_bin',
        qrPayload: null,
      };
    }

    const qrPayload = vietQrForBank(bank.code, { accountNumber: cleanedAccount, amount, memo });
    if (qrPayload === null) {
      return {
        payoutId: payout.id,
        contractorId: contractor.id,
        displayName,
        payoutMonth: payout.payout_month,
        bankCode: bank.code,
        bankShortName: bank.shortName,
        napasBin,
        maskedAccount,
        accountNumber: cleanedAccount,
        amount,
        memo,
        status: 'invalid_account_format',
        qrPayload: null,
      };
    }

    return {
      payoutId: payout.id,
      contractorId: contractor.id,
      displayName,
      payoutMonth: payout.payout_month,
      bankCode: bank.code,
      bankShortName: bank.shortName,
      napasBin,
      maskedAccount,
      accountNumber: cleanedAccount,
      amount,
      memo,
      status: 'ready',
      qrPayload,
    };
  },
});

export const hrContractorVietQrQueries = [contractorVietQrGet];
