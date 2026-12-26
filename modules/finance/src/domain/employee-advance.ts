// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain logic for standalone TK 141 Employee Advances & Multi-line Expense Claims (#10102, Wave 5C-B1; Refs #10099).
// - Zero ludy_hr dependency; all money arithmetic via decimal.js (@ludy/l10n-vn).
// - Reuses nonCashThreshold & findPaymentChecks from ./non-cash-payment.ts for the 5M VND non-cash VAT gate
//   (Law on VAT 48/2024/QH15 Art. 14; Decree 181/2025/ND-CP Art. 26).
// - Computes deterministic PII-free ly_flags (non_cash_vat_risk_5m, missing_vat_invoice, overdue_advance_141) with AI off.
import { createHash } from 'node:crypto';
import type {
  AccountingRegime,
  CostObjectTag,
  EmployeeAdvanceLyFlag,
  EmployeeAdvanceStatusContract,
  ExpenseClaimDeltaModeContract,
  ExpenseClaimKindContract,
  ExpenseClaimLinePaymentMethodContract,
  VoucherType,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { accountFor, isInternationalRegime } from './account-map.ts';
import { canonical } from './money.ts';
import { findPaymentChecks, nonCashThreshold, type PaymentCheckInvoice } from './non-cash-payment.ts';

export const ADVANCE_ACCOUNT_CODE = '141';
export const INPUT_VAT_ACCOUNT_CODE = '1331';
export const SUPPLIER_PAYABLE_ACCOUNT_CODE = '331';
export const OTHER_PAYABLE_ACCOUNT_CODE = '3388';
export const OVERDUE_DEFAULT_DAYS = 30;

export interface AdvanceRegimeAccounts {
  advance: string;
  inputVat: string;
  supplierPayable: string;
  otherPayable: string;
  cash: string;
  bank: string;
}

export function advanceAccountsFor(regime?: AccountingRegime): AdvanceRegimeAccounts {
  if (regime !== undefined && isInternationalRegime(regime)) {
    return {
      advance: accountFor(regime, 'employee_advances'),
      inputVat: accountFor(regime, 'vat_input'),
      supplierPayable: accountFor(regime, 'accounts_payable'),
      otherPayable: accountFor(regime, 'other_payables'),
      cash: accountFor(regime, 'cash_on_hand'),
      bank: accountFor(regime, 'bank_account'),
    };
  }
  return {
    advance: ADVANCE_ACCOUNT_CODE,
    inputVat: INPUT_VAT_ACCOUNT_CODE,
    supplierPayable: SUPPLIER_PAYABLE_ACCOUNT_CODE,
    otherPayable: OTHER_PAYABLE_ACCOUNT_CODE,
    cash: '111',
    bank: '112',
  };
}

export function isCashAccount(accountCode: string, regime?: AccountingRegime): boolean {
  if (regime !== undefined && isInternationalRegime(regime)) {
    const cashRoot = accountFor(regime, 'cash_on_hand');
    return accountCode === cashRoot || accountCode.startsWith(`${cashRoot}.`);
  }
  return accountCode.startsWith('111');
}

export function isBankAccount(accountCode: string, regime?: AccountingRegime): boolean {
  if (regime !== undefined && isInternationalRegime(regime)) {
    const bankRoot = accountFor(regime, 'bank_account');
    return accountCode === bankRoot || accountCode.startsWith(`${bankRoot}.`);
  }
  return accountCode.startsWith('112');
}

export function isCashOrBankAccount(accountCode: string, regime?: AccountingRegime): boolean {
  return isCashAccount(accountCode, regime) || isBankAccount(accountCode, regime);
}

export function voucherTypeForPayout(
  accountCode: string,
  direction: 'out' | 'in',
  regime?: AccountingRegime,
): VoucherType {
  if (isCashAccount(accountCode, regime)) {
    return direction === 'out' ? 'cash_payment' : 'cash_receipt';
  }
  if (isBankAccount(accountCode, regime)) {
    return direction === 'out' ? 'bank_debit' : 'bank_credit';
  }
  throw new Error(`Unsupported cash/bank account code: ${accountCode}`);
}

export function daysBetweenIso(earlierDate: string, laterDate: string): number {
  const a = Date.parse(`${earlierDate}T00:00:00Z`);
  const b = Date.parse(`${laterDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86_400_000);
}

export function evaluateAdvanceOverdue(input: {
  status: EmployeeAdvanceStatusContract;
  advanceDate: string;
  dueDate: string | null;
  asOfDate: string;
}): { isOverdue: boolean; daysOverdue: number; lyFlags: EmployeeAdvanceLyFlag[] } {
  const open = input.status === 'disbursed' || input.status === 'partially_settled';
  if (!open) return { isOverdue: false, daysOverdue: 0, lyFlags: [] };

  let daysOverdue = 0;
  if (input.dueDate !== null) {
    daysOverdue = daysBetweenIso(input.dueDate, input.asOfDate);
  } else {
    const daysOpen = daysBetweenIso(input.advanceDate, input.asOfDate);
    daysOverdue = daysOpen - OVERDUE_DEFAULT_DAYS;
  }

  if (daysOverdue > 0) {
    return {
      isOverdue: true,
      daysOverdue,
      lyFlags: [{ code: 'overdue_advance_141', severity: 'warning', daysOverdue }],
    };
  }
  return { isOverdue: false, daysOverdue: 0, lyFlags: [] };
}

export interface EvaluatedClaimLineInput {
  lineNo: number;
  expenseDate: string;
  description: string;
  expenseAccount: string;
  amountNet: string;
  vatAmount: string;
  vatDeductible: boolean;
  paymentMethod: ExpenseClaimLinePaymentMethodContract;
  vendorName: string | null;
  vendorTaxCode: string | null;
  invoiceSeries: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  purchaseDocumentId: string | null;
  receiptFileId: string | null;
  costObject?: CostObjectTag | null | undefined;
}

export interface EvaluatedClaimLine extends EvaluatedClaimLineInput {
  total: string;
  vatNonCashRisk: boolean;
  missingVatInvoice: boolean;
  blocksAutoVatDeduction: boolean;
}

export interface EvaluatedClaimSummary {
  lines: EvaluatedClaimLine[];
  totalNet: string;
  totalVat: string;
  totalAmount: string;
  hasVatNonCashRisk: boolean;
  hasMissingInvoice: boolean;
  blockingNonCashVatLineNos: number[];
  lyFlags: EmployeeAdvanceLyFlag[];
}

export function evaluateExpenseClaimLines(
  rawLines: readonly EvaluatedClaimLineInput[],
  options?: { localizationPack?: string | undefined },
): EvaluatedClaimSummary {
  const isVn = (options?.localizationPack ?? 'vn').trim().toLowerCase() === 'vn';
  const paymentCheckInputs: PaymentCheckInvoice[] = isVn
    ? rawLines.map((line) => {
        const lineTotal = money(line.amountNet).plus(money(line.vatAmount));
        return {
          id: String(line.lineNo),
          issueDate: line.invoiceDate ?? line.expenseDate,
          total: canonical(lineTotal),
          paymentMethod: line.paymentMethod === 'bank' ? 'Chuyển khoản' : 'Tiền mặt',
          sellerTaxCode: line.vendorTaxCode,
          partyId: line.vendorName,
        };
      })
    : [];

  // Vietnam 5M VND non-cash VAT gate (Decree 181/2025/ND-CP Art. 26) applies strictly to localizationPack === 'vn'.
  const flagged = isVn ? findPaymentChecks(paymentCheckInputs) : new Set<string>();

  let totalNet = new Decimal(0);
  let totalVat = new Decimal(0);
  let totalAmount = new Decimal(0);
  const vatRiskLineNos: number[] = [];
  const blockingNonCashVatLineNos: number[] = [];
  const missingInvoiceLineNos: number[] = [];
  let minRiskThreshold: InstanceType<typeof Decimal> | null = null;

  const lines: EvaluatedClaimLine[] = rawLines.map((line) => {
    const net = money(line.amountNet);
    const vat = money(line.vatAmount);
    const total = net.plus(vat);
    totalNet = totalNet.plus(net);
    totalVat = totalVat.plus(vat);
    totalAmount = totalAmount.plus(total);

    const hasPositiveVat = vat.greaterThan(0);
    const flaggedNonCash = flagged.has(String(line.lineNo));
    const vatNonCashRisk = flaggedNonCash && hasPositiveVat && !line.purchaseDocumentId;
    const blocksAutoVatDeduction = vatNonCashRisk && line.vatDeductible;
    const missingVatInvoice =
      hasPositiveVat && !line.purchaseDocumentId && !(line.invoiceNumber !== null && line.invoiceNumber.trim().length > 0);

    if (vatNonCashRisk) {
      vatRiskLineNos.push(line.lineNo);
      const t = money(nonCashThreshold(line.invoiceDate ?? line.expenseDate).amount);
      if (minRiskThreshold === null || t.lessThan(minRiskThreshold)) {
        minRiskThreshold = t;
      }
    }
    if (blocksAutoVatDeduction) {
      blockingNonCashVatLineNos.push(line.lineNo);
    }
    if (missingVatInvoice) {
      missingInvoiceLineNos.push(line.lineNo);
    }

    return {
      ...line,
      amountNet: canonical(net),
      vatAmount: canonical(vat),
      total: canonical(total),
      vatNonCashRisk,
      missingVatInvoice,
      blocksAutoVatDeduction,
    };
  });

  const lyFlags: EmployeeAdvanceLyFlag[] = [];
  if (vatRiskLineNos.length > 0) {
    lyFlags.push({
      code: 'non_cash_vat_risk_5m',
      severity: blockingNonCashVatLineNos.length > 0 ? 'blocker' : 'warning',
      lineNos: vatRiskLineNos,
      count: vatRiskLineNos.length,
      ...(minRiskThreshold !== null ? { threshold: canonical(minRiskThreshold) } : {}),
    });
  }
  if (missingInvoiceLineNos.length > 0) {
    lyFlags.push({
      code: 'missing_vat_invoice',
      severity: 'warning',
      lineNos: missingInvoiceLineNos,
      count: missingInvoiceLineNos.length,
    });
  }

  return {
    lines,
    totalNet: canonical(totalNet),
    totalVat: canonical(totalVat),
    totalAmount: canonical(totalAmount),
    hasVatNonCashRisk: vatRiskLineNos.length > 0,
    hasMissingInvoice: missingInvoiceLineNos.length > 0,
    blockingNonCashVatLineNos,
    lyFlags,
  };
}

export interface DeltaResolution {
  deltaAmount: string;
  deltaMode: ExpenseClaimDeltaModeContract;
  needsPayoutAccount: boolean;
  /** Amount applied to advance.settled_amount on approval (always >= 0, <= openAdvanceRemaining). */
  advanceSettledIncrement: string;
  /** Resulting advance status after approval (null for direct_reimbursement). */
  nextAdvanceStatus: EmployeeAdvanceStatusContract | null;
}

export function resolveClaimDelta(input: {
  kind: ExpenseClaimKindContract;
  claimTotal: string;
  openAdvanceRemaining: string | null;
  requestedDeltaMode?: ExpenseClaimDeltaModeContract | undefined;
}): { ok: true; value: DeltaResolution } | { ok: false; code: 'INVALID_DELTA_MODE' | 'ADVANCE_NOT_OPEN'; message: string } {
  const total = money(input.claimTotal);

  if (input.kind === 'direct_reimbursement') {
    const mode = input.requestedDeltaMode ?? 'payout_now';
    if (mode !== 'payout_now' && mode !== 'none') {
      return {
        ok: false,
        code: 'INVALID_DELTA_MODE',
        message: 'Đề nghị hoàn chi trực tiếp chỉ hỗ trợ chế độ chi hoàn ngay (payout_now)',
      };
    }
    return {
      ok: true,
      value: {
        deltaAmount: '0',
        deltaMode: 'payout_now',
        needsPayoutAccount: true,
        advanceSettledIncrement: '0',
        nextAdvanceStatus: null,
      },
    };
  }

  if (input.openAdvanceRemaining === null) {
    return { ok: false, code: 'ADVANCE_NOT_OPEN', message: 'Khoản tạm ứng không còn số dư mở để quyết toán' };
  }
  const open = money(input.openAdvanceRemaining);
  if (open.lessThanOrEqualTo(0)) {
    return { ok: false, code: 'ADVANCE_NOT_OPEN', message: 'Khoản tạm ứng đã quyết toán hết số dư' };
  }

  const delta = total.minus(open);
  if (delta.equals(0)) {
    const mode = input.requestedDeltaMode ?? 'none';
    if (mode !== 'none') {
      return {
        ok: false,
        code: 'INVALID_DELTA_MODE',
        message: 'Số tiền quyết toán khớp đúng số dư tạm ứng nên không có chênh lệch để thu/chi thêm',
      };
    }
    return {
      ok: true,
      value: {
        deltaAmount: '0',
        deltaMode: 'none',
        needsPayoutAccount: false,
        advanceSettledIncrement: canonical(open),
        nextAdvanceStatus: 'settled',
      },
    };
  }

  if (delta.lessThan(0)) {
    const mode = input.requestedDeltaMode ?? 'keep_open';
    if (mode !== 'keep_open' && mode !== 'refund_now') {
      return {
        ok: false,
        code: 'INVALID_DELTA_MODE',
        message: 'Chi thực tế nhỏ hơn số dư tạm ứng: chỉ chọn giữ dư mở (keep_open) hoặc hoàn quỹ ngay (refund_now)',
      };
    }
    if (mode === 'refund_now') {
      return {
        ok: true,
        value: {
          deltaAmount: canonical(delta),
          deltaMode: 'refund_now',
          needsPayoutAccount: true,
          advanceSettledIncrement: canonical(open),
          nextAdvanceStatus: 'settled',
        },
      };
    }
    return {
      ok: true,
      value: {
        deltaAmount: canonical(delta),
        deltaMode: 'keep_open',
        needsPayoutAccount: false,
        advanceSettledIncrement: canonical(total),
        nextAdvanceStatus: 'partially_settled',
      },
    };
  }

  // delta > 0: employee spent more than open advance remaining -> company owes extra payout.
  const mode = input.requestedDeltaMode ?? 'payout_now';
  if (mode !== 'payout_now') {
    return {
      ok: false,
      code: 'INVALID_DELTA_MODE',
      message: 'Chi thực tế vượt quá số dư tạm ứng: cần chọn chi bổ sung ngay (payout_now)',
    };
  }
  return {
    ok: true,
    value: {
      deltaAmount: canonical(delta),
      deltaMode: 'payout_now',
      needsPayoutAccount: true,
      advanceSettledIncrement: canonical(open),
      nextAdvanceStatus: 'settled',
    },
  };
}

export interface ClaimPostingLine {
  lineNo: number;
  accountCode: string;
  debit: string;
  credit: string;
  partyId: string | null;
  memo: string;
  costObject?: CostObjectTag | null | undefined;
}

export function buildSettlementJournalLines(input: {
  employeePartyId: string;
  clearingAccount?: string;
  regime?: AccountingRegime | undefined;
  lines: ReadonlyArray<{
    lineNo: number;
    description: string;
    expenseAccount: string;
    amountNet: string;
    vatAmount: string;
    vatDeductible: boolean;
    total: string;
    purchaseDocumentId: string | null;
    supplierPartyId?: string | null;
    costObject?: CostObjectTag | null | undefined;
  }>;
}): ClaimPostingLine[] {
  const result: ClaimPostingLine[] = [];
  let seq = 1;
  let totalCredit = new Decimal(0);
  const accounts = advanceAccountsFor(input.regime);
  const intl = input.regime !== undefined && isInternationalRegime(input.regime);
  const clearingAccount = input.clearingAccount ?? accounts.advance;

  for (const line of input.lines) {
    const net = money(line.amountNet);
    const vat = money(line.vatAmount);
    const total = money(line.total);
    totalCredit = totalCredit.plus(total);

    if (line.purchaseDocumentId) {
      result.push({
        lineNo: seq++,
        accountCode: accounts.supplierPayable,
        debit: canonical(total),
        credit: '0',
        partyId: line.supplierPartyId ?? null,
        memo: line.description.slice(0, 200),
      });
      continue;
    }

    if (line.vatDeductible && vat.greaterThan(0)) {
      if (net.greaterThan(0)) {
        result.push({
          lineNo: seq++,
          accountCode: line.expenseAccount,
          debit: canonical(net),
          credit: '0',
          partyId: null,
          memo: line.description.slice(0, 200),
          ...(line.costObject ? { costObject: line.costObject } : {}),
        });
      }
      result.push({
        lineNo: seq++,
        accountCode: accounts.inputVat,
        debit: canonical(vat),
        credit: '0',
        partyId: null,
        memo: (intl ? `Input tax - ${line.description}` : `Thuế GTGT đầu vào - ${line.description}`).slice(0, 200),
      });
    } else {
      result.push({
        lineNo: seq++,
        accountCode: line.expenseAccount,
        debit: canonical(total),
        credit: '0',
        partyId: null,
        memo: line.description.slice(0, 200),
        ...(line.costObject ? { costObject: line.costObject } : {}),
      });
    }
  }

  result.push({
    lineNo: seq,
    accountCode: clearingAccount,
    debit: '0',
    credit: canonical(totalCredit),
    partyId: input.employeePartyId,
    memo:
      clearingAccount === accounts.otherPayable
        ? intl
          ? 'Employee expense reimbursement payable'
          : 'Phải trả hoàn chi nhân viên (TK 3388)'
        : intl
          ? 'Employee advance settlement'
          : 'Quyết toán tạm ứng nhân viên',
  });

  return result;
}

export function computeClaimLinesDigest(input: {
  claimId: string;
  partyId: string;
  kind: ExpenseClaimKindContract;
  advanceId: string | null;
  claimDate: string;
  totalNet: string;
  totalVat: string;
  totalAmount: string;
  deltaAmount: string;
  deltaMode: ExpenseClaimDeltaModeContract;
  payoutAccount: string | null;
  lines: ReadonlyArray<{
    lineNo: number;
    expenseDate: string;
    expenseAccount: string;
    amountNet: string;
    vatAmount: string;
    vatDeductible: boolean;
    total: string;
    paymentMethod: ExpenseClaimLinePaymentMethodContract;
    vendorTaxCode: string | null;
    invoiceSeries: string | null;
    invoiceNumber: string | null;
    invoiceDate: string | null;
    purchaseDocumentId: string | null;
    costObject?: CostObjectTag | null | undefined;
  }>;
}): string {
  const canonicalPayload = JSON.stringify({
    claimId: input.claimId.toLowerCase(),
    partyId: input.partyId.toLowerCase(),
    kind: input.kind,
    advanceId: input.advanceId?.toLowerCase() ?? null,
    claimDate: input.claimDate,
    totalNet: canonical(money(input.totalNet)),
    totalVat: canonical(money(input.totalVat)),
    totalAmount: canonical(money(input.totalAmount)),
    deltaAmount: canonical(money(input.deltaAmount)),
    deltaMode: input.deltaMode,
    payoutAccount: input.payoutAccount,
    lines: input.lines.map((l) => ({
      lineNo: l.lineNo,
      expenseDate: l.expenseDate,
      expenseAccount: l.expenseAccount,
      amountNet: canonical(money(l.amountNet)),
      vatAmount: canonical(money(l.vatAmount)),
      vatDeductible: l.vatDeductible,
      total: canonical(money(l.total)),
      paymentMethod: l.paymentMethod,
      vendorTaxCode: l.vendorTaxCode ?? null,
      invoiceSeries: l.invoiceSeries ?? null,
      invoiceNumber: l.invoiceNumber ?? null,
      invoiceDate: l.invoiceDate ?? null,
      purchaseDocumentId: l.purchaseDocumentId?.toLowerCase() ?? null,
      ...(l.costObject
        ? {
            costObject: {
              kind: l.costObject.kind,
              code: l.costObject.code.trim().toUpperCase(),
              id: l.costObject.id?.toLowerCase() ?? null,
            },
          }
        : {}),
    })),
  });
  return createHash('sha256').update(canonicalPayload).digest('hex');
}
