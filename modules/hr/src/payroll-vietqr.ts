// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11E (S11-5, #7023): Per-employee payroll VietQR payment codes for Micro-SME runs.
// Non-custodial: Ludy builds standard NAPAS 247 (EMVCo QRIBFTTA) payloads for approved runs only and never initiates transfers.
// Sensitive query: requires owner/admin role, fresh MFA within 5 minutes (P11), legal-entity scope check,
// and opens sealed bank account numbers in one batch only after the before_read audit row is committed.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HR_PAYROLL_VIETQR_MAX_PEOPLE,
  zHrPayrollVietQrQuery,
  type HrPayrollVietQrItem,
  type HrPayrollVietQrList,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, hasFreshMfa } from '@ludy/kernel-runtime';
import { Decimal, bankByCode, money, vietQrBinOf, vietQrForBank } from '@ludy/l10n-vn';
import { ACCOUNT_PLACE, subjectOf } from './employees.ts';
import { cleanPayrollText, foldPayrollRunNetLines, verifyApprovedNetTotal } from './payroll-payout-lines.ts';
import { maskBankAccountNumber } from './stage11c-ess.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

/**
 * Deterministic ASCII alphanumeric transfer memo (`<= 25` chars, zero PII) matching `VIETQR_MEMO_PATTERN`.
 * Example: `'2026-03'` -> `'LUONG032026'`.
 */
export function payrollVietQrMemo(month: string): string {
  return `LUONG${month.slice(5, 7)}${month.slice(0, 4)}`;
}

export interface PayrollVietQrCandidate {
  employeeId: string;
  displayName: string;
  bankCode: string | null;
  erased: boolean;
  accountNumber: string | null;
  amount: string;
}

/**
 * Pure builder for per-employee payroll VietQR items and summary counts/totals.
 * Never logs or emits account numbers or employee names outside the returned DTO.
 */
export function buildPayrollVietQrList(params: {
  runId: string;
  month: string;
  candidates: readonly PayrollVietQrCandidate[];
}): HrPayrollVietQrList {
  const memo = payrollVietQrMemo(params.month);
  const items: HrPayrollVietQrItem[] = params.candidates
    .map((candidate): HrPayrollVietQrItem => {
      const displayName = cleanPayrollText(candidate.displayName);
      const amount = money(candidate.amount).toFixed(0);
      const bank = candidate.bankCode !== null ? bankByCode(candidate.bankCode) : undefined;
      const bankCode = bank?.code ?? candidate.bankCode ?? null;
      const bankShortName = bank?.shortName ?? null;
      const napasBin = (bank ? vietQrBinOf(bank.code) : undefined) ?? null;

      const cleanedAccount =
        candidate.erased || candidate.accountNumber === null
          ? ''
          : cleanPayrollText(candidate.accountNumber).replace(/\s+/g, '');

      if (candidate.erased || candidate.accountNumber === null || cleanedAccount === '') {
        return {
          employeeId: candidate.employeeId,
          displayName,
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
          employeeId: candidate.employeeId,
          displayName,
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
          employeeId: candidate.employeeId,
          displayName,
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
          employeeId: candidate.employeeId,
          displayName,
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
        employeeId: candidate.employeeId,
        displayName,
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
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName, 'vi') || a.employeeId.localeCompare(b.employeeId));

  let total = new Decimal(0);
  let readyTotal = new Decimal(0);
  let readyCount = 0;

  for (const item of items) {
    total = total.plus(item.amount);
    if (item.status === 'ready') {
      readyCount += 1;
      readyTotal = readyTotal.plus(item.amount);
    }
  }

  return {
    runId: params.runId,
    month: params.month,
    memo,
    total: total.toFixed(0),
    readyTotal: readyTotal.toFixed(0),
    readyCount,
    skippedCount: items.length - readyCount,
    items,
  };
}

export const payrollVietQrList = defineQuery({
  name: 'hr.payroll.vietqr.list',
  input: zHrPayrollVietQrQuery,
  access: MANAGERS,
  sensitive: true,
  stepUp: true,
  auditDetail: () => ({ kind: 'payroll_vietqr' }),
  handler: async (ctx, input): Promise<HrPayrollVietQrList> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để thực hiện việc này');
    }

    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'approval', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) {
      throw new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
    }

    const { rows: scopeRows } = await sql<{
      scope: Array<string | null | undefined> | null;
    }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(ctx.trx);
    const scope = (scopeRows[0]?.scope ?? [])
      .filter((entry): entry is string => entry != null)
      .map((entry) => entry.toLowerCase());
    if (!scope.includes('*') && !scope.includes(run.legal_entity_id.toLowerCase())) {
      throw new DomainError('FORBIDDEN', 403, 'Pháp nhân nằm ngoài phạm vi quản lý của bạn');
    }

    if (run.localization_pack !== 'vn' || run.currency !== 'VND') {
      throw new DomainError(
        'HR_VIETQR_VN_ONLY',
        422,
        'VietQR payroll payout codes are only available for Vietnam VND payroll runs; use CSV bank export for Global Mode runs',
      );
    }

    if (run.status !== 'approved') {
      throw new DomainError('HR_RUN_NOT_APPROVED', 409, 'Chỉ bảng lương đã được duyệt mới tạo được danh sách mã VietQR chi lương');
    }

    const lines = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['employee_id', 'net', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .execute();

    const { paid, runTotal } = foldPayrollRunNetLines(lines, {
      uncalculated: 'Bảng lương có dòng chưa tính; không tạo được danh sách mã VietQR chi lương',
      negative: (negative) =>
        `${negative} người có tổng thực nhận âm sau các điều chỉnh (phải hoàn lại); không tạo được mã VietQR chi lương, kế toán xử lý riêng`,
    });

    if (paid.length > HR_PAYROLL_VIETQR_MAX_PEOPLE) {
      throw new DomainError(
        'HR_VIETQR_TOO_MANY_PEOPLE',
        422,
        `Bảng lương có hơn ${HR_PAYROLL_VIETQR_MAX_PEOPLE} người nhận lương; vui lòng dùng file chuyển lương ngân hàng hàng loạt`,
        { max: HR_PAYROLL_VIETQR_MAX_PEOPLE },
      );
    }

    verifyApprovedNetTotal(
      runTotal,
      run.approval,
      'Tổng tiền của bảng lương không khớp tổng thực nhận lúc duyệt; không tạo được mã VietQR chi lương',
    );

    for (const row of paid) {
      const amount = money(row.net);
      if (!amount.isInteger()) {
        throw new DomainError('HR_BANK_FILE_MISMATCH', 422, 'Số tiền thực nhận phải là số nguyên đồng (VND) để tạo mã VietQR');
      }
    }

    const ids = paid.map((p) => p.employee_id);
    const employees = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'display_name', 'erased_at', 'bank_account_sealed', 'bank_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ids)
      .execute();
    if (employees.length !== new Set(ids).size) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 409, 'Một dòng lương nêu một nhân viên không còn trong danh sách');
    }

    const byId = new Map(employees.map((e) => [e.id, e]));
    const sealedToOpen: Array<{ employeeId: string; sealed: string; place: string; ref: string }> = [];
    for (const row of paid) {
      const emp = byId.get(row.employee_id);
      if (emp && emp.erased_at === null && emp.bank_account_sealed !== null) {
        sealedToOpen.push({
          employeeId: emp.id,
          sealed: emp.bank_account_sealed,
          place: ACCOUNT_PLACE,
          ref: subjectOf(emp.id),
        });
      }
    }

    const openedAccountByEmployee = new Map<string, string | null>();
    if (sealedToOpen.length > 0) {
      const opened = await ctx.openMany(
        sealedToOpen.map((item) => ({ sealed: item.sealed, place: item.place, ref: item.ref })),
      );
      for (let i = 0; i < sealedToOpen.length; i += 1) {
        const entry = sealedToOpen[i];
        const value = opened[i];
        if (entry) {
          openedAccountByEmployee.set(entry.employeeId, typeof value === 'string' ? value : null);
        }
      }
    }

    const candidates: PayrollVietQrCandidate[] = paid.map((row) => {
      const emp = byId.get(row.employee_id)!;
      const erased = emp.erased_at !== null;
      const accountNumber = erased || emp.bank_account_sealed === null ? null : (openedAccountByEmployee.get(emp.id) ?? null);
      return {
        employeeId: emp.id,
        displayName: emp.display_name,
        bankCode: emp.bank_code,
        erased: erased || (emp.bank_account_sealed !== null && accountNumber === null),
        accountNumber,
        amount: row.net,
      };
    });

    return buildPayrollVietQrList({ runId: run.id, month: run.month, candidates });
  },
});

export const hrPayrollVietQrQueries = [payrollVietQrList];
