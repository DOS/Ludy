// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for Wave 8B-1 (issue #11096) & Wave 17-3 (issue #12513):
// Balance-Sheet Supporting-Docs Roll-Forward across 7 tracked balance-sheet roles:
// - Vietnam TT133/TT99: TK 131/141/242/244/331/335/341 (100% unchanged)
// - Global (US GAAP, UK GAAP, IFRS for SMEs): 1100/1130/1300/1350/2000/2100/2400-2500
// All balance arithmetic strictly uses decimal.js (@ludy/l10n-vn); zero JS float math.
import {
  TB_SUPPORTING_ACCOUNT_CODES,
  isInternationalRegime,
  type AccountingRegime,
  type InternationalAccountingRegime,
  type TbSupportingAccountCodeContract,
  type TbSupportingAccountRowContract,
  type TbSupportingAccountSideContract,
  type TbSupportingBalanceChangeContract,
  type TbSupportingEvidenceItemContract,
  type TbSupportingFolderStatusContract,
  type TbSupportingRollForwardOut,
  type TbSupportingRollForwardSummaryContract,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { accountFor, type AccountRole } from './account-map.ts';

export interface TbTrackedAccountMeta {
  readonly accountCode: TbSupportingAccountCodeContract;
  readonly normalSide: TbSupportingAccountSideContract;
  readonly accountNameVi: string;
  readonly accountNameEn: string;
  readonly expectedDocsVi: string;
  readonly expectedDocsEn: string;
}

export const TB_TRACKED_ACCOUNTS: readonly TbTrackedAccountMeta[] = [
  {
    accountCode: '131',
    normalSide: 'debit',
    accountNameVi: 'Phải thu của khách hàng',
    accountNameEn: 'Trade Accounts Receivable',
    expectedDocsVi: 'biên bản đối chiếu công nợ khách hàng, hợp đồng và hóa đơn bán ra còn mở',
    expectedDocsEn: 'customer balance confirmation, contract, and open sales invoices',
  },
  {
    accountCode: '141',
    normalSide: 'debit',
    accountNameVi: 'Tạm ứng nhân viên',
    accountNameEn: 'Staff Advances',
    expectedDocsVi: 'đề nghị tạm ứng, phiếu chi tạm ứng và hồ sơ hoàn ứng/quyết toán',
    expectedDocsEn: 'advance request, disbursement voucher, and settlement expense claim',
  },
  {
    accountCode: '242',
    normalSide: 'debit',
    accountNameVi: 'Chi phí trả trước',
    accountNameEn: 'Prepaid Expenses',
    expectedDocsVi: 'bảng theo dõi phân bổ chi phí trả trước, hóa đơn và hợp đồng gốc',
    expectedDocsEn: 'prepaid amortization schedule, source invoice, and contract',
  },
  {
    accountCode: '244',
    normalSide: 'debit',
    accountNameVi: 'Cầm cố, thế chấp, ký quỹ, ký cược',
    accountNameEn: 'Deposits & Collateral',
    expectedDocsVi: 'hợp đồng thuê/ký quỹ, phiếu chi hoặc chứng từ ngân hàng đặt cọc',
    expectedDocsEn: 'lease/deposit agreement and bank or cash deposit voucher',
  },
  {
    accountCode: '331',
    normalSide: 'credit',
    accountNameVi: 'Phải trả cho người bán',
    accountNameEn: 'Trade Accounts Payable',
    expectedDocsVi: 'biên bản đối chiếu công nợ nhà cung cấp, hợp đồng và hóa đơn mua vào chưa thanh toán',
    expectedDocsEn: 'supplier balance confirmation, contract, and open purchase invoices',
  },
  {
    accountCode: '335',
    normalSide: 'credit',
    accountNameVi: 'Chi phí phải trả',
    accountNameEn: 'Accrued Expenses',
    expectedDocsVi: 'bảng tính trích trước chi phí, hợp đồng/biên bản nghiệm thu và chứng từ giải trình',
    expectedDocsEn: 'accrual calculation sheet, contract/acceptance minutes, and explanation note',
  },
  {
    accountCode: '341',
    normalSide: 'credit',
    accountNameVi: 'Vay và nợ thuê tài chính',
    accountNameEn: 'Loans & Finance Leases',
    expectedDocsVi: 'hợp đồng vay/khế ước nhận nợ, lịch trả nợ và chứng từ giải ngân/trả gốc lãi',
    expectedDocsEn: 'loan agreement, repayment schedule, and disbursement/repayment bank vouchers',
  },
] as const;

const TRACKED_ACCOUNT_MAP = new Map<TbSupportingAccountCodeContract, TbTrackedAccountMeta>(
  TB_TRACKED_ACCOUNTS.map((item) => [item.accountCode, item]),
);

export function getTrackedAccountMeta(code: TbSupportingAccountCodeContract): TbTrackedAccountMeta {
  const found = TRACKED_ACCOUNT_MAP.get(code);
  if (!found) {
    throw new Error(`Unsupported TB supporting account code: ${code}`);
  }
  return found;
}

export interface TbTrackedAccountRegimeMeta extends TbTrackedAccountMeta {
  readonly displayAccountCode: string;
  readonly prefixes: readonly string[];
}

interface GlobalBucketConfig {
  readonly roles: readonly AccountRole[];
  readonly accountNameVi: string;
  readonly accountNameEn: Readonly<Record<InternationalAccountingRegime, string>>;
}

const GLOBAL_BUCKET_CONFIG: Readonly<Record<TbSupportingAccountCodeContract, GlobalBucketConfig>> = {
  '131': {
    roles: ['accounts_receivable'],
    accountNameVi: 'Phải thu của khách hàng',
    accountNameEn: {
      us_gaap: 'Accounts Receivable',
      uk_gaap: 'Trade Debtors',
      ifrs_sme: 'Trade Receivables',
    },
  },
  '141': {
    roles: ['employee_advances'],
    accountNameVi: 'Tạm ứng nhân viên',
    accountNameEn: {
      us_gaap: 'Employee Advances',
      uk_gaap: 'Staff Advances',
      ifrs_sme: 'Employee Advances',
    },
  },
  '242': {
    roles: ['prepaid_expenses'],
    accountNameVi: 'Chi phí trả trước',
    accountNameEn: {
      us_gaap: 'Prepaid Expenses',
      uk_gaap: 'Prepayments',
      ifrs_sme: 'Prepaid Expenses',
    },
  },
  '244': {
    roles: ['security_deposits_paid'],
    accountNameVi: 'Tiền đặt cọc, ký quỹ đã trả',
    accountNameEn: {
      us_gaap: 'Security Deposits Paid',
      uk_gaap: 'Deposits Paid',
      ifrs_sme: 'Refundable Deposits Paid',
    },
  },
  '331': {
    roles: ['accounts_payable'],
    accountNameVi: 'Phải trả cho người bán',
    accountNameEn: {
      us_gaap: 'Accounts Payable',
      uk_gaap: 'Trade Creditors',
      ifrs_sme: 'Trade Payables',
    },
  },
  '335': {
    roles: ['accrued_expenses'],
    accountNameVi: 'Chi phí phải trả',
    accountNameEn: {
      us_gaap: 'Accrued Expenses',
      uk_gaap: 'Accruals',
      ifrs_sme: 'Accrued Liabilities',
    },
  },
  '341': {
    roles: ['short_term_loans', 'long_term_loans'],
    accountNameVi: 'Vay ngắn hạn và dài hạn',
    accountNameEn: {
      us_gaap: 'Short-Term & Long-Term Debt',
      uk_gaap: 'Short-Term & Long-Term Borrowings',
      ifrs_sme: 'Current & Non-Current Borrowings',
    },
  },
};

/**
 * Resolves metadata, display account code, and SQL account-code prefixes for one tracked bucket
 * under the active accounting regime.
 * - VN (tt133 / tt99): 131, 141, 242, 244, 331, 335, 341 (100% unchanged).
 * - Global (us_gaap / uk_gaap / ifrs_sme): 1100, 1130, 1300, 1350, 2000, 2100, 2400/2500 via accountFor().
 */
export function getTrackedAccountForRegime(
  code: TbSupportingAccountCodeContract,
  regime: AccountingRegime = 'tt133',
): TbTrackedAccountRegimeMeta {
  const base = getTrackedAccountMeta(code);
  if (!isInternationalRegime(regime)) {
    return {
      ...base,
      displayAccountCode: base.accountCode,
      prefixes: [base.accountCode],
    };
  }
  const cfg = GLOBAL_BUCKET_CONFIG[code];
  const prefixes = cfg.roles.map((role) => accountFor(regime, role));
  return {
    ...base,
    accountNameVi: cfg.accountNameVi,
    accountNameEn: cfg.accountNameEn[regime],
    displayAccountCode: prefixes.join('/'),
    prefixes,
  };
}

/**
 * Returns all 7 tracked balance-sheet accounts resolved for the given accounting regime.
 */
export function getTrackedAccountsForRegime(
  regime: AccountingRegime = 'tt133',
): readonly TbTrackedAccountRegimeMeta[] {
  return TB_SUPPORTING_ACCOUNT_CODES.map((code) => getTrackedAccountForRegime(code, regime));
}

/**
 * Returns the lookup map of canonical bucket code -> regime-specific account prefixes for SQL queries.
 */
export function trackedAccountPrefixesForRegime(
  regime: AccountingRegime = 'tt133',
): Readonly<Record<TbSupportingAccountCodeContract, readonly string[]>> {
  return {
    '131': getTrackedAccountForRegime('131', regime).prefixes,
    '141': getTrackedAccountForRegime('141', regime).prefixes,
    '242': getTrackedAccountForRegime('242', regime).prefixes,
    '244': getTrackedAccountForRegime('244', regime).prefixes,
    '331': getTrackedAccountForRegime('331', regime).prefixes,
    '335': getTrackedAccountForRegime('335', regime).prefixes,
    '341': getTrackedAccountForRegime('341', regime).prefixes,
  };
}

/**
 * Returns the calendar month immediately preceding `YYYY-MM`.
 */
export function previousMonthYm(month: string): string {
  const [yStr, mStr] = month.split('-');
  const year = Number(yStr);
  const m = Number(mStr);
  if (!Number.isInteger(year) || !Number.isInteger(m) || m < 1 || m > 12) {
    throw new Error(`Invalid YYYY-MM month: ${month}`);
  }
  if (m === 1) return `${year - 1}-12`;
  return `${year}-${String(m - 1).padStart(2, '0')}`;
}

/**
 * Computes signed closing balance in the account's normal side convention via decimal.js.
 * - Debit accounts (131, 141, 242, 244): debit - credit
 * - Credit accounts (331, 335, 341): credit - debit
 */
export function computeNormalSideClosingNet(
  normalSide: TbSupportingAccountSideContract,
  cumulativeDebit: string,
  cumulativeCredit: string,
): string {
  const d = money(cumulativeDebit);
  const c = money(cumulativeCredit);
  const net = normalSide === 'debit' ? d.minus(c) : c.minus(d);
  return net.isZero() ? '0' : net.toFixed();
}

/**
 * Classifies the balance change between prior and current closing net balances using decimal.js.
 */
export function classifyBalanceChange(
  priorClosingNet: string,
  currentClosingNet: string,
): TbSupportingBalanceChangeContract {
  const prior = money(priorClosingNet);
  const current = money(currentClosingNet);

  if (prior.isZero() && current.isZero()) return 'unchanged';
  if (prior.isZero()) return 'new_balance';
  if (current.isZero()) return 'settled_zero';
  if (current.equals(prior)) return 'unchanged';

  // A sign flip (e.g. debit receivable flipping to customer credit prepayment) settles the old side
  // and establishes a new balance on the opposite side that needs fresh supporting documentation.
  if (prior.isPositive() !== current.isPositive()) return 'new_balance';

  if (current.abs().greaterThan(prior.abs())) return 'increased';
  return 'decreased';
}

export interface TwoSidedBalanceInput {
  readonly priorGrossDebit: string;
  readonly priorGrossCredit: string;
  readonly currentGrossDebit: string;
  readonly currentGrossCredit: string;
  readonly partyBalanceChanged?: boolean;
}

/**
 * Classifies balance change for two-sided (luong tinh) party accounts (TK 131 & TK 331)
 * using per-canonical-party gross debit and credit totals so offsetting counterparties
 * (e.g. +100M Dr Customer A & -100M Cr Customer B) never collapse to zero.
 */
export function classifyTwoSidedBalanceChange(
  input: TwoSidedBalanceInput,
): TbSupportingBalanceChangeContract {
  const priorDr = money(input.priorGrossDebit);
  const priorCr = money(input.priorGrossCredit);
  const currDr = money(input.currentGrossDebit);
  const currCr = money(input.currentGrossCredit);
  const priorTotal = priorDr.plus(priorCr);
  const currTotal = currDr.plus(currCr);

  if (priorTotal.isZero() && currTotal.isZero()) return 'unchanged';
  if (priorTotal.isZero()) return 'new_balance';
  if (currTotal.isZero()) return 'settled_zero';
  if (currDr.equals(priorDr) && currCr.equals(priorCr) && !input.partyBalanceChanged) {
    return 'unchanged';
  }

  const priorOnlyDr = !priorDr.isZero() && priorCr.isZero();
  const priorOnlyCr = priorDr.isZero() && !priorCr.isZero();
  const currOnlyDr = !currDr.isZero() && currCr.isZero();
  const currOnlyCr = currDr.isZero() && !currCr.isZero();
  if ((priorOnlyDr && currOnlyCr) || (priorOnlyCr && currOnlyDr)) {
    return 'new_balance';
  }

  if (currTotal.greaterThan(priorTotal)) return 'increased';
  if (currTotal.lessThan(priorTotal)) return 'decreased';
  // Same aggregate gross exposure, but counterparty composition or side mix changed
  // (e.g. Customer A settled 100M while Customer B opened a new 100M balance): treat as
  // new_balance so fresh supporting confirmation is required instead of silent carry-forward.
  return 'new_balance';
}

/**
 * Returns true only when an evidence record represents real supporting documentation rather than
 * a bare ledger posting self-certifying itself.
 */
export function isSubstantiveSupportingEvidence(
  ev: Pick<TbSupportingEvidenceItemContract, 'source' | 'fileId' | 'status'>,
): boolean {
  if (ev.fileId !== null) return true;
  switch (ev.source) {
    case 'journal_entry':
    case 'journal_voucher':
    case 'purchase_document':
      return false;
    case 'cash_voucher':
      return ev.status === 'bank_verified';
    case 'balance_confirmation_request':
    case 'employee_advance':
    case 'expense_claim':
    case 'fixed_asset':
    case 'depreciation_line':
    case 'document_request_item':
    case 'tax_risk_explanation':
      return true;
  }
}

export interface FolderStatusGuidanceInput {
  readonly accountCode: TbSupportingAccountCodeContract;
  readonly displayAccountCode?: string;
  readonly regime?: AccountingRegime;
  readonly month: string;
  readonly currentClosingNet: string;
  readonly hasOpenBalance?: boolean;
  readonly balanceChange: TbSupportingBalanceChangeContract;
  readonly currentPeriodEvidenceCount: number;
  readonly carriedEvidenceCount: number;
  readonly originPeriodYm: string | null;
  readonly carriedFromPeriodYm: string | null;
  readonly lastMovementPeriodYm?: string | null;
}

export interface FolderStatusGuidanceResult {
  readonly folderStatus: TbSupportingFolderStatusContract;
  readonly guidanceVi: string;
  readonly guidanceEn: string;
}

/**
 * Resolves the supporting-docs folder status and plain-language VI/EN guidance for one tracked account.
 */
export function resolveFolderStatusAndGuidance(
  input: FolderStatusGuidanceInput,
): FolderStatusGuidanceResult {
  const regime: AccountingRegime = input.regime ?? 'tt133';
  const isIntl = isInternationalRegime(regime);
  const meta = getTrackedAccountForRegime(input.accountCode, regime);
  const current = money(input.currentClosingNet);
  const hasOpenBalance = input.hasOpenBalance ?? !current.isZero();
  const code = input.displayAccountCode ?? meta.displayAccountCode;
  const acctVi = isIntl ? `Tài khoản ${code}` : `TK ${code}`;
  const carriedLabel = input.carriedFromPeriodYm ?? input.originPeriodYm ?? 'kỳ trước';
  const carriedLabelEn = input.carriedFromPeriodYm ?? input.originPeriodYm ?? 'prior period';

  if (!hasOpenBalance) {
    if (input.balanceChange === 'settled_zero') {
      return {
        folderStatus: 'settled',
        guidanceVi: isIntl
          ? `${acctVi} (${meta.accountNameVi}) đã tất toán về 0 trong kỳ ${input.month}; lưu giữ chứng từ tất toán hoặc thanh lý để đối chiếu khi kiểm toán cuối kỳ.`
          : `TK ${code} (${meta.accountNameVi}) đã tất toán về 0 trong kỳ ${input.month}; lưu giữ chứng từ tất toán hoặc thanh lý để đối chiếu khi kiểm tra thuế.`,
        guidanceEn: isIntl
          ? `Account ${code} (${meta.accountNameEn}) was settled to zero in ${input.month}; retain settlement or payoff proof for month-end review and audit.`
          : `Account ${code} (${meta.accountNameEn}) was settled to zero in ${input.month}; retain settlement or liquidation proof for tax audit.`,
      };
    }
    return {
      folderStatus: 'no_balance',
      guidanceVi: `${acctVi} (${meta.accountNameVi}) không có số dư cuối kỳ ${input.month}; không cần bổ sung hồ sơ gốc.`,
      guidanceEn: `Account ${code} (${meta.accountNameEn}) has no closing balance in ${input.month}; no supporting folder is required.`,
    };
  }

  if (input.balanceChange === 'unchanged') {
    if (input.currentPeriodEvidenceCount > 0) {
      return {
        folderStatus: 'complete',
        guidanceVi: isIntl
          ? `${acctVi} (${meta.accountNameVi}) đã có ${input.currentPeriodEvidenceCount} chứng từ đối chiếu mới trong kỳ ${input.month}; hồ sơ đầy đủ cho kỳ kiểm toán.`
          : `TK ${code} (${meta.accountNameVi}) đã có ${input.currentPeriodEvidenceCount} chứng từ đối chiếu mới trong kỳ ${input.month}; hồ sơ đầy đủ cho kỳ kiểm tra.`,
        guidanceEn: `Account ${code} (${meta.accountNameEn}) has ${input.currentPeriodEvidenceCount} current-period supporting record(s) in ${input.month}; folder is complete.`,
      };
    }
    if (input.carriedEvidenceCount > 0) {
      if (
        input.lastMovementPeriodYm &&
        input.carriedFromPeriodYm &&
        input.lastMovementPeriodYm > input.carriedFromPeriodYm
      ) {
        return {
          folderStatus: 'needs_new_evidence',
          guidanceVi: `Số dư ${acctVi} giữ nguyên trong kỳ ${input.month} nhưng có biến động ở kỳ ${input.lastMovementPeriodYm} sau chứng từ gần nhất (${carriedLabel}); cần bổ sung chứng từ cho phần phát sinh chưa đối chiếu (${meta.expectedDocsVi}).`,
          guidanceEn: `Account ${code} balance is unchanged in ${input.month}, but ledger movement occurred in ${input.lastMovementPeriodYm} after the latest evidence (${carriedLabelEn}); add supporting records for the undocumented movement (${meta.expectedDocsEn}).`,
        };
      }
      return {
        folderStatus: 'carried_forward',
        guidanceVi: `Số dư ${acctVi} không đổi so với kỳ trước; tiếp tục kế thừa ảo ${input.carriedEvidenceCount} chứng từ gốc từ kỳ ${carriedLabel}, không cần tải lại.`,
        guidanceEn: `Account ${code} balance is unchanged from prior period; virtually carrying forward ${input.carriedEvidenceCount} supporting record(s) from ${carriedLabelEn} without re-upload.`,
      };
    }
    return {
      folderStatus: 'needs_evidence',
      guidanceVi: `${acctVi} (${meta.accountNameVi}) còn số dư cuối kỳ ${input.month} nhưng chưa có chứng từ gốc; cần bổ sung ${meta.expectedDocsVi}.`,
      guidanceEn: `Account ${code} (${meta.accountNameEn}) carries a closing balance in ${input.month} without supporting documents; add ${meta.expectedDocsEn}.`,
    };
  }

  if (input.balanceChange === 'new_balance') {
    if (input.currentPeriodEvidenceCount > 0) {
      return {
        folderStatus: 'complete',
        guidanceVi: `${acctVi} phát sinh số dư mới trong kỳ ${input.month} và đã có ${input.currentPeriodEvidenceCount} chứng từ gốc đối chiếu.`,
        guidanceEn: `Account ${code} has a new balance in ${input.month} backed by ${input.currentPeriodEvidenceCount} current-period supporting record(s).`,
      };
    }
    return {
      folderStatus: 'needs_evidence',
      guidanceVi: `${acctVi} (${meta.accountNameVi}) phát sinh số dư mới trong kỳ ${input.month} nhưng chưa có hồ sơ; cần bổ sung ${meta.expectedDocsVi}.`,
      guidanceEn: `Account ${code} (${meta.accountNameEn}) has a new balance in ${input.month} without supporting records; add ${meta.expectedDocsEn}.`,
    };
  }

  if (input.balanceChange === 'increased') {
    if (input.currentPeriodEvidenceCount > 0) {
      return {
        folderStatus: 'complete',
        guidanceVi: `${acctVi} tăng số dư trong kỳ ${input.month} và đã có ${input.currentPeriodEvidenceCount} chứng từ mới ghi nhận phần phát sinh tăng.`,
        guidanceEn: `Account ${code} balance increased in ${input.month} with ${input.currentPeriodEvidenceCount} new supporting record(s) for the increase.`,
      };
    }
    if (input.carriedEvidenceCount > 0) {
      return {
        folderStatus: 'needs_new_evidence',
        guidanceVi: `Số dư ${acctVi} tăng thêm trong kỳ ${input.month}; đã kế thừa ${input.carriedEvidenceCount} hồ sơ từ kỳ ${carriedLabel} nhưng cần bổ sung chứng từ cho phần phát sinh tăng mới (${meta.expectedDocsVi}).`,
        guidanceEn: `Account ${code} balance increased in ${input.month}; ${input.carriedEvidenceCount} prior record(s) carried forward from ${carriedLabelEn}, but new evidence is needed for the incremental increase (${meta.expectedDocsEn}).`,
      };
    }
    return {
      folderStatus: 'needs_evidence',
      guidanceVi: `Số dư ${acctVi} tăng thêm trong kỳ ${input.month} nhưng chưa có hồ sơ gốc nào; cần bổ sung ${meta.expectedDocsVi}.`,
      guidanceEn: `Account ${code} balance increased in ${input.month} with no supporting records; add ${meta.expectedDocsEn}.`,
    };
  }

  // balanceChange === 'decreased'
  if (input.currentPeriodEvidenceCount > 0) {
    return {
      folderStatus: 'complete',
      guidanceVi: `${acctVi} giảm số dư trong kỳ ${input.month} và đã có ${input.currentPeriodEvidenceCount} chứng từ đối chiếu phần tất toán/phân bổ.`,
      guidanceEn: `Account ${code} balance decreased in ${input.month} with ${input.currentPeriodEvidenceCount} current-period supporting record(s).`,
    };
  }
  if (input.carriedEvidenceCount > 0) {
    return {
      folderStatus: 'partial_settlement_check',
      guidanceVi: `Số dư ${acctVi} giảm một phần trong kỳ ${input.month}; cần rà soát chứng từ thanh toán, hoàn ứng hoặc phân bổ của phần đã giảm bên cạnh ${input.carriedEvidenceCount} hồ sơ kế thừa từ kỳ ${carriedLabel}.`,
      guidanceEn: `Account ${code} balance decreased partially in ${input.month}; verify partial settlement or amortization proof alongside ${input.carriedEvidenceCount} carried-forward record(s) from ${carriedLabelEn}.`,
    };
  }
  return {
    folderStatus: 'needs_evidence',
    guidanceVi: `Số dư ${acctVi} giảm một phần trong kỳ ${input.month} nhưng chưa có hồ sơ chứng minh số dư còn lại; cần bổ sung ${meta.expectedDocsVi}.`,
    guidanceEn: `Account ${code} balance decreased partially in ${input.month} with no supporting records for the remaining balance; add ${meta.expectedDocsEn}.`,
  };
}

export interface TbSupportingAccountInput {
  readonly accountCode: TbSupportingAccountCodeContract;
  readonly priorCumulativeDebit: string;
  readonly priorCumulativeCredit: string;
  readonly currentCumulativeDebit: string;
  readonly currentCumulativeCredit: string;
  readonly twoSided?: TwoSidedBalanceInput;
  readonly evidence: readonly Omit<TbSupportingEvidenceItemContract, 'carriedForward'>[];
  readonly evidenceTruncated?: boolean;
  readonly lastMovementPeriodYm?: string | null;
}

function compareEvidenceDeterministic(
  a: TbSupportingEvidenceItemContract,
  b: TbSupportingEvidenceItemContract,
): number {
  if (a.date !== b.date) return a.date > b.date ? -1 : 1;
  if (a.source !== b.source) return a.source < b.source ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/**
 * Pure evaluator for the 7-account Balance-Sheet Supporting-Docs Roll-Forward.
 */
export function evaluateTbSupportingRollForward(params: {
  readonly month: string;
  readonly legalEntityId: string;
  readonly asOfDate: string;
  readonly regime?: AccountingRegime;
  readonly bookCurrency?: string;
  readonly accounts: readonly TbSupportingAccountInput[];
}): TbSupportingRollForwardOut {
  const regime: AccountingRegime = params.regime ?? 'tt133';
  const normalizedCurrency = params.bookCurrency?.trim().toUpperCase();
  const bookCurrency =
    normalizedCurrency && /^[A-Z]{3}$/.test(normalizedCurrency) ? normalizedCurrency : undefined;
  const priorMonth = previousMonthYm(params.month);
  const inputByCode = new Map<TbSupportingAccountCodeContract, TbSupportingAccountInput>();
  for (const item of params.accounts) {
    inputByCode.set(item.accountCode, item);
  }

  const rows: TbSupportingAccountRowContract[] = [];
  let completeCount = 0;
  let carriedForwardCount = 0;
  let needsEvidenceCount = 0;
  let needsNewEvidenceCount = 0;
  let partialSettlementCheckCount = 0;
  let settledCount = 0;
  let noBalanceCount = 0;
  let totalEvidenceCount = 0;

  for (const code of TB_SUPPORTING_ACCOUNT_CODES) {
    const meta = getTrackedAccountForRegime(code, regime);
    const raw = inputByCode.get(code);
    const priorClosingNet = computeNormalSideClosingNet(
      meta.normalSide,
      raw?.priorCumulativeDebit ?? '0',
      raw?.priorCumulativeCredit ?? '0',
    );
    const currentClosingNet = computeNormalSideClosingNet(
      meta.normalSide,
      raw?.currentCumulativeDebit ?? '0',
      raw?.currentCumulativeCredit ?? '0',
    );
    const delta = money(currentClosingNet).minus(money(priorClosingNet));
    const deltaNet = delta.isZero() ? '0' : delta.toFixed();
    const hasOpenBalance = raw?.twoSided
      ? !money(raw.twoSided.currentGrossDebit).plus(money(raw.twoSided.currentGrossCredit)).isZero()
      : !money(currentClosingNet).isZero();
    const balanceChange = raw?.twoSided
      ? classifyTwoSidedBalanceChange(raw.twoSided)
      : classifyBalanceChange(priorClosingNet, currentClosingNet);

    // Filter to real supporting evidence (never self-certify bare ledger postings),
    // deduplicate by (source, id), and tag carriedForward strictly when periodYm < month.
    const seen = new Set<string>();
    const taggedEvidence: TbSupportingEvidenceItemContract[] = [];
    for (const ev of raw?.evidence ?? []) {
      if (ev.periodYm > params.month) continue;
      if (!isSubstantiveSupportingEvidence(ev)) continue;
      const key = `${ev.source}:${ev.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      taggedEvidence.push({
        ...ev,
        id: ev.id.slice(0, 128),
        reference: ev.reference.slice(0, 256),
        summary: ev.summary.slice(0, 512),
        status: ev.status ? ev.status.slice(0, 64) : null,
        filename: ev.filename ? ev.filename.slice(0, 512) : null,
        carriedForward: ev.periodYm < params.month,
      });
    }
    taggedEvidence.sort(compareEvidenceDeterministic);

    let currentPeriodEvidenceCount = 0;
    let carriedEvidenceCount = 0;
    let originPeriodYm: string | null = null;
    let carriedFromPeriodYm: string | null = null;

    for (const ev of taggedEvidence) {
      if (originPeriodYm === null || ev.periodYm < originPeriodYm) {
        originPeriodYm = ev.periodYm;
      }
      if (ev.carriedForward) {
        carriedEvidenceCount += 1;
        if (carriedFromPeriodYm === null || ev.periodYm > carriedFromPeriodYm) {
          carriedFromPeriodYm = ev.periodYm;
        }
      } else {
        currentPeriodEvidenceCount += 1;
      }
    }

    const { folderStatus, guidanceVi, guidanceEn } = resolveFolderStatusAndGuidance({
      accountCode: code,
      displayAccountCode: meta.displayAccountCode,
      regime,
      month: params.month,
      currentClosingNet,
      hasOpenBalance,
      balanceChange,
      currentPeriodEvidenceCount,
      carriedEvidenceCount,
      originPeriodYm,
      carriedFromPeriodYm,
      lastMovementPeriodYm: raw?.lastMovementPeriodYm ?? null,
    });

    if (folderStatus === 'complete') completeCount += 1;
    else if (folderStatus === 'carried_forward') carriedForwardCount += 1;
    else if (folderStatus === 'needs_evidence') needsEvidenceCount += 1;
    else if (folderStatus === 'needs_new_evidence') needsNewEvidenceCount += 1;
    else if (folderStatus === 'partial_settlement_check') partialSettlementCheckCount += 1;
    else if (folderStatus === 'settled') settledCount += 1;
    else if (folderStatus === 'no_balance') noBalanceCount += 1;

    totalEvidenceCount += taggedEvidence.length;

    rows.push({
      accountCode: code,
      displayAccountCode: meta.displayAccountCode,
      accountNameVi: meta.accountNameVi,
      accountNameEn: meta.accountNameEn,
      normalSide: meta.normalSide,
      priorClosingNet,
      currentClosingNet,
      deltaNet,
      balanceChange,
      folderStatus,
      originPeriodYm,
      carriedFromPeriodYm,
      currentPeriodEvidenceCount,
      carriedEvidenceCount,
      totalEvidenceCount: taggedEvidence.length,
      evidenceTruncated: raw?.evidenceTruncated ?? false,
      guidanceVi,
      guidanceEn,
      evidence: taggedEvidence,
    });
  }

  const summary: TbSupportingRollForwardSummaryContract = {
    trackedAccountCount: rows.length,
    completeCount,
    carriedForwardCount,
    needsEvidenceCount,
    needsNewEvidenceCount,
    partialSettlementCheckCount,
    settledCount,
    noBalanceCount,
    attentionRequiredCount: needsEvidenceCount + needsNewEvidenceCount + partialSettlementCheckCount,
    totalEvidenceCount,
  };

  return {
    month: params.month,
    priorMonth,
    legalEntityId: params.legalEntityId,
    asOfDate: params.asOfDate,
    regime,
    ...(bookCurrency ? { bookCurrency } : {}),
    summary,
    accounts: rows,
  };
}
