// SPDX-License-Identifier: AGPL-3.0-only
// Shared payroll payout line folding and control-character cleanup for bank salary files (#2532)
// and per-employee VietQR payment codes (#7023).
import { DomainError } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';

const isControl = (ch: string): boolean => {
  const code = ch.codePointAt(0) as number;
  return code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029;
};

/** Replace control characters (tabs, line breaks) with spaces and normalize whitespace. */
export const cleanPayrollText = (text: string): string =>
  Array.from(text, (ch) => (isControl(ch) ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

export interface PayrollNetLineRow {
  employee_id: string;
  net: string | null;
  status: string;
}

export interface PaidPayrollEmployee {
  employee_id: string;
  net: string;
}

export interface FoldPayrollLinesMessages {
  uncalculated?: string;
  negative?: (count: number) => string;
  empty?: string;
  mismatch?: string;
}

/**
 * Fold regular and adjustment payroll lines per employee via Decimal, refusing uncalculated lines,
 * negative net totals, or empty payouts, and returning positive-net employees with their summed net.
 */
export function foldPayrollRunNetLines(
  lines: readonly PayrollNetLineRow[],
  messages: FoldPayrollLinesMessages = {},
): { paid: PaidPayrollEmployee[]; runTotal: InstanceType<typeof Decimal> } {
  if (lines.some((l) => l.status !== 'calculated' || l.net === null)) {
    throw new DomainError(
      'HR_BANK_FILE_MISMATCH',
      422,
      messages.uncalculated ?? 'Bảng lương có dòng chưa tính; không xuất được file chuyển lương',
    );
  }
  const totalOf = new Map<string, InstanceType<typeof Decimal>>();
  for (const l of lines) {
    totalOf.set(l.employee_id, (totalOf.get(l.employee_id) ?? new Decimal(0)).plus(money(l.net as string)));
  }
  const negative = [...totalOf.values()].filter((n) => n.isNegative()).length;
  if (negative > 0) {
    throw new DomainError(
      'HR_BANK_FILE_NEGATIVE',
      422,
      messages.negative
        ? messages.negative(negative)
        : `${negative} người có tổng thực nhận âm sau các điều chỉnh (phải hoàn lại); không xuất được file chuyển lương, kế toán xử lý riêng`,
      { negative },
    );
  }
  const paid = [...totalOf.entries()]
    .filter(([, n]) => n.greaterThan(0))
    .map(([employee_id, n]) => ({ employee_id, net: n.toFixed() }));
  if (paid.length === 0) {
    throw new DomainError(
      'HR_BANK_FILE_EMPTY',
      422,
      messages.empty ?? 'Bảng lương này không có khoản thực nhận nào để chuyển',
    );
  }
  const runTotal = paid.reduce((acc, l) => acc.plus(money(l.net)), new Decimal(0));
  return { paid, runTotal };
}

/** Verify the summed positive net total matches the run's frozen approval net to the dong. */
export function verifyApprovedNetTotal(
  runTotal: InstanceType<typeof Decimal>,
  approval: unknown,
  message = 'Tổng tiền của file chuyển lương không khớp tổng thực nhận lúc duyệt bảng lương; không xuất được file',
): void {
  const approvedNet = (approval as { totals?: { net?: string } } | null)?.totals?.net;
  if (approvedNet === undefined || !money(approvedNet).equals(runTotal)) {
    throw new DomainError('HR_BANK_FILE_MISMATCH', 422, message);
  }
}
