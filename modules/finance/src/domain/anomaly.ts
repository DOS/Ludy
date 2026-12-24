// SPDX-License-Identifier: AGPL-3.0-only
// Anomaly flags on a purchase invoice before a person approves it (#2380): the vendor's bank account is not one it used
// before, the amount is far from what this vendor usually bills, or a unit price jumped against its earlier invoices for
// the same item. Pure and deterministic, each rule with a simple threshold anyone can explain; a flag is a warning check
// (never blocking) whose sentence says why, and it never decides anything: the person looking at the proposal does.
//
// What each rule compares with is the vendor's own history, read by finance.extraction.lookup from the books: the totals
// of its last invoices, the unit prices of their lines, and the bank accounts its earlier proposals carried. A vendor
// with too little history raises nothing against history, except the narrow first-invoice fraud guard (#6772): a seller
// never seen in the books whose invoice is not signature-verified and names a receiving bank account.
import { isInternationalRegime, type AccountingRegime, type SignatureStatus } from '@ludy/kernel-contract';
import { bankAccountRuns, Decimal, money, normalizeRuleText, type DecimalValue, type InvoiceCheck } from '@ludy/l10n-vn';
import { canonical, minorUnits } from './money.ts';
import { nonCashThreshold, type NonCashThreshold } from './non-cash-payment.ts';

// What the books remember of a vendor.
export interface VendorHistory {
  // The positive VND totals of the vendor's last non-correction invoices in force, newest first.
  totals: readonly string[];
  // The lines of their last invoices in force, newest invoice first (unitPrice in VND as booked, null when unpriced).
  prices: ReadonlyArray<{ description: string; unitPrice: string | null; documentId?: string }>;
  // The bank accounts its earlier invoices named, newest first, as the invoice wrote them.
  bankAccounts: readonly string[];
}

// The rules' thresholds: at least this many earlier invoices before an amount is judged, how many times the usual amount
// (the median) counts as unusual, and the share a unit price may rise before it is flagged.
export const AMOUNT_MIN_HISTORY = 5;
export const AMOUNT_FACTOR = 3;
export const PRICE_RISE_PERCENT = 25;
// The earlier prices of an item that make its usual price: the latest few.
export const PRICE_BASELINE_PRICES = 3;
// How many earlier invoices or payments make a party's history: the last few.
export const HISTORY_WINDOW = 12;
// The longest item name a check carries.
const ITEM_MAX = 60;

// An account number as compared: letters and digits only, upper case, so spaces, dots and dashes do not make one account
// two.
export const normalizeBankAccount = (account: string): string => account.replace(/[^0-9A-Za-z]/g, '').toUpperCase();

// An account number for a sentence: all but its last four characters hidden (of its longest digit run when it has one).
export function maskBankAccount(account: string): string {
  const longest = bankAccountRuns(account).reduce((best, run) => (run.length > best.length ? run : best), '');
  const plain = longest === '' ? normalizeBankAccount(account) : longest;
  return plain.length <= 4 ? plain : `${'*'.repeat(Math.min(plain.length - 4, 8))}${plain.slice(-4)}`;
}

function median(values: readonly DecimalValue[]): DecimalValue {
  const sorted = [...values].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as DecimalValue) : (sorted[mid - 1] as DecimalValue).plus(sorted[mid] as DecimalValue).dividedBy(2);
}

const positive = (value: string | null): DecimalValue | null => {
  if (value === null) return null;
  try {
    const d = new Decimal(value);
    return d.isFinite() && d.greaterThan(0) ? d : null;
  } catch {
    return null;
  }
};

export const isPositiveAmount = (value: string | null): boolean => positive(value) !== null;

// Calendar dates, compact date ranges, and billing months stripped from a line description before building its anomaly
// price key (#2424): recurring service lines carry their billing period ("Cước internet tháng 10/2026." ->
// "cuoc internet thang", "01/10/2026-31/10/2026" stripped), while item variants, sizes and models with digits
// ("Giấy A4", "Giấy A3", "Dell 5420", "Gói 12 tháng", "T8") and hyphenated SKUs ("SN-05/2025-A", "Model-10/2026-v2")
// stay distinct.
const CALENDAR_DATE =
  /(?:0?[1-9]|[12]\d|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)\d{2}|(?:19|20)\d{2}[./-](?:0?[1-9]|1[0-2])(?:[./-](?:0?[1-9]|[12]\d|3[01]))?|t?(?:0?[1-9]|1[0-2])[./-](?:19|20)\d{2}/;
const CALENDAR_DATE_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}/.-])(?:${CALENDAR_DATE.source})(?:-(?:${CALENDAR_DATE.source}))?(?![\\p{L}\\p{N}/-]|\\.(?=[\\p{L}\\p{N}]))`,
  'gu',
);
const BILLING_MONTH_PATTERN = /(?<![\p{L}\p{N}])tháng\s+(?:0?[1-9]|1[0-2])(?:\s+năm\s+(?:19|20)\d{2})?(?![\p{L}\p{N}])/gu;

// Item key used only by anomaly price checks (#2424), leaving categorization's descriptionRuleText unchanged.
// Preserves digit-bearing variants (A4 vs A3, models, sizes) while normalizing case, Vietnamese marks,
// punctuation, whitespace and calendar month/date noise.
export function anomalyPriceKey(description: string): string | null {
  const withoutDates = description
    .normalize('NFC')
    .toLowerCase()
    .replace(CALENDAR_DATE_PATTERN, ' ')
    .replace(BILLING_MONTH_PATTERN, 'tháng');
  const key = normalizeRuleText(withoutDates);
  return key.length >= 2 && /[a-z]/.test(key) ? key : null;
}

// The invoice names a bank account the vendor's earlier invoices did not: the classic payment fraud. Nothing without an
// account on this invoice or without earlier ones to compare with.
export function bankAccountCheck(account: string | null | undefined, earlier: readonly string[]): InvoiceCheck | null {
  const now = account ? bankAccountRuns(account) : [];
  const before = earlier.map(bankAccountRuns).filter((runs) => runs.length > 0);
  if (now.length === 0 || before.length === 0) return null;
  // Every account this invoice names must be one the vendor used before: a single new one is the change (an old account printed beside it does not hide it).
  const seen = new Set(before.flat());
  const fresh = now.find((run) => !seen.has(run));
  if (fresh === undefined) return null;
  const last = maskBankAccount((earlier.find((a) => bankAccountRuns(a).length > 0) as string));
  const current = maskBankAccount(fresh);
  return {
    id: 'anomaly_bank',
    status: 'warn',
    code: 'anomaly_bank.changed',
    message: `Cảnh báo: tài khoản nhận tiền khác lần trước (lần trước ${last}, lần này ${current}); hãy xác nhận với nhà cung cấp trước khi thanh toán`,
    params: { previous: last, current },
  };
}

// What an amount is the amount of: an invoice of a vendor, or a payment voucher to a party (#2419), which share the rule.
export type AmountSubject = 'invoice' | 'payment';

function formatAnomalyAmount(value: DecimalValue, bookCurrency: string): { raw: string; unit: string } {
  const code = bookCurrency.trim().toUpperCase();
  if (code === 'VND') {
    return { raw: value.toFixed(0), unit: 'đ' };
  }
  const scale = minorUnits(code);
  return { raw: canonical(value.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP)), unit: code };
}

// The invoice's total is at least AMOUNT_FACTOR times, or at most a third of, the median of the vendor's last invoices; judged
// only with AMOUNT_MIN_HISTORY of them. Both are in the book currency as booked; a null total (a foreign-currency invoice still waiting for
// its rate) is judged by nothing, since its amount is not in book currency.
export function amountCheck(
  total: string | null,
  earlier: readonly string[],
  subject: AmountSubject = 'invoice',
  bookCurrency = 'VND',
): InvoiceCheck | null {
  const now = positive(total);
  const history = earlier.map(positive).filter((d): d is DecimalValue => d !== null);
  if (now === null || history.length < AMOUNT_MIN_HISTORY) return null;
  const usual = median(history);
  const high = now.greaterThanOrEqualTo(usual.times(AMOUNT_FACTOR));
  const low = now.lessThanOrEqualTo(usual.dividedBy(AMOUNT_FACTOR));
  if (!high && !low) return null;
  // How far from the usual: how many times it, and the share of it, as the sentence says them.
  const ratio = now.dividedBy(usual).toFixed(1);
  const percent = now.dividedBy(usual).times(100).toFixed(0);
  const payment = subject === 'payment';
  const nowFmt = formatAnomalyAmount(now, bookCurrency);
  const usualFmt = formatAnomalyAmount(usual, bookCurrency);
  return {
    id: 'anomaly_amount',
    status: 'warn',
    code: 'anomaly_amount.unusual',
    message: payment
      ? high
        ? `Cảnh báo: số tiền chi ${nowFmt.raw} ${nowFmt.unit} cao gấp ${ratio} lần mức thường chi cho đối tượng này (${usualFmt.raw} ${usualFmt.unit}, trung vị của ${history.length} lần chi gần nhất; cảnh báo từ ${AMOUNT_FACTOR} lần)`
        : `Cảnh báo: số tiền chi ${nowFmt.raw} ${nowFmt.unit} chỉ bằng ${percent}% mức thường chi cho đối tượng này (${usualFmt.raw} ${usualFmt.unit}, trung vị của ${history.length} lần chi gần nhất; cảnh báo khi dưới một phần ${AMOUNT_FACTOR})`
      : high
        ? `Cảnh báo: số tiền ${nowFmt.raw} ${nowFmt.unit} cao gấp ${ratio} lần mức thường của nhà cung cấp này (${usualFmt.raw} ${usualFmt.unit}, trung vị của ${history.length} hóa đơn gần nhất; cảnh báo từ ${AMOUNT_FACTOR} lần)`
        : `Cảnh báo: số tiền ${nowFmt.raw} ${nowFmt.unit} chỉ bằng ${percent}% mức thường của nhà cung cấp này (${usualFmt.raw} ${usualFmt.unit}, trung vị của ${history.length} hóa đơn gần nhất; cảnh báo khi dưới một phần ${AMOUNT_FACTOR})`,
    params: { total: nowFmt.raw, usual: usualFmt.raw, count: String(history.length), direction: high ? 'high' : 'low', ratio, percent, ...(payment ? { subject: 'payment' } : {}) },
  };
}

// A line's unit price is at least PRICE_RISE_PERCENT above the median of up to PRICE_BASELINE_PRICES earlier invoices of
// the same item (at most one price per earlier invoice; any invoice where the key appears on more than one line is
// skipped, as is a multi-line key on the current invoice, #2424). The largest rise is named; a price that fell is no flag.
export function priceCheck(
  lines: ReadonlyArray<{ description: string; unitPrice: string | null }>,
  earlier: ReadonlyArray<{ description: string; unitPrice: string | null; documentId?: string }>,
  bookCurrency = 'VND',
): InvoiceCheck | null {
  // Group earlier lines by (key, invoice) so each invoice contributes at most one price and multi-line keys on one invoice are skipped.
  const perKeyByInvoice = new Map<string, Map<string, { count: number; price: DecimalValue | null }>>();
  for (const [i, e] of earlier.entries()) {
    const key = anomalyPriceKey(e.description);
    if (key === null) continue;
    const invoice = e.documentId ? `doc:${e.documentId}` : `row:${i}`;
    let invoices = perKeyByInvoice.get(key);
    if (!invoices) {
      invoices = new Map();
      perKeyByInvoice.set(key, invoices);
    }
    const existing = invoices.get(invoice);
    if (!existing) {
      invoices.set(invoice, { count: 1, price: positive(e.unitPrice) });
    } else {
      existing.count += 1;
    }
  }
  const byItem = new Map<string, DecimalValue[]>();
  for (const [key, invoices] of perKeyByInvoice) {
    const baseline: DecimalValue[] = [];
    for (const entry of invoices.values()) {
      if (entry.count !== 1 || entry.price === null) continue;
      baseline.push(entry.price);
      if (baseline.length >= PRICE_BASELINE_PRICES) break;
    }
    if (baseline.length > 0) byItem.set(key, baseline);
  }
  // Skip any price key appearing on more than one line of the current invoice as well.
  const currentCounts = new Map<string, number>();
  const keyedLines: Array<{ key: string; line: { description: string; unitPrice: string | null } }> = [];
  for (const line of lines) {
    const key = anomalyPriceKey(line.description);
    if (key === null) continue;
    currentCounts.set(key, (currentCounts.get(key) ?? 0) + 1);
    keyedLines.push({ key, line });
  }
  let worst: { item: string; usual: DecimalValue; now: DecimalValue; percent: DecimalValue } | null = null;
  for (const { key, line } of keyedLines) {
    if ((currentCounts.get(key) ?? 0) !== 1) continue;
    const now = positive(line.unitPrice);
    const before = byItem.get(key);
    if (now === null || before === undefined || before.length === 0) continue;
    const usual = median(before);
    const percent = now.minus(usual).dividedBy(usual).times(100);
    if (percent.lessThan(PRICE_RISE_PERCENT)) continue;
    if (worst === null || percent.greaterThan(worst.percent)) worst = { item: line.description.trim().replace(/\s+/g, ' ').slice(0, ITEM_MAX), usual, now, percent };
  }
  if (worst === null) return null;
  const percent = worst.percent.toFixed(0);
  const usualFmt = formatAnomalyAmount(worst.usual, bookCurrency);
  const nowFmt = formatAnomalyAmount(worst.now, bookCurrency);
  return {
    id: 'anomaly_price',
    status: 'warn',
    code: 'anomaly_price.jump',
    message: `Cảnh báo: đơn giá "${worst.item}" tăng ${percent}% so với mức thường (${usualFmt.raw} ${usualFmt.unit}, trung vị tối đa ${PRICE_BASELINE_PRICES} hóa đơn trước) lên ${nowFmt.raw} ${nowFmt.unit}; cảnh báo từ ${PRICE_RISE_PERCENT}%`,
    params: { item: worst.item, usual: usualFmt.raw, current: nowFmt.raw, percent },
  };
}

// First invoice from a seller not yet in the books (no earlier in-force purchase document), when its digital signature
// is not verified and it names a receiving bank account (#6772): the classic fake-invoice payment fraud. A verified XML
// from a new seller raises nothing, and an invoice without a bank account raises nothing.
export function newSellerCheck(
  account: string | null | undefined,
  signatureStatus: SignatureStatus | null | undefined,
): InvoiceCheck | null {
  if (signatureStatus === 'verified') return null;
  const runs = account ? bankAccountRuns(account) : [];
  if (runs.length === 0) return null;
  const current = maskBankAccount(runs[0] as string);
  return {
    id: 'anomaly_new_seller',
    status: 'warn',
    code: 'anomaly_new_seller.unverified_bank',
    message: `Cảnh báo: hóa đơn đầu tiên từ nhà cung cấp chưa từng ghi sổ, chưa xác minh chữ ký số và có tài khoản nhận tiền (${current}); hãy xác nhận nhà cung cấp và số tài khoản trước khi thanh toán`,
    params: { current },
  };
}

// The flags of a purchase invoice, in a fixed order. `history` is null when the books have no earlier in-force purchase
// document for this vendor in the legal entity.
// An adjustment or replacement invoice (`related` set) carries a delta or reissued total against an earlier invoice, so
// the amount rule skips it while bank account and unit price checks still run (#2425).
export function anomalyChecks(
  invoice: {
    sellerBankAccount: string | null | undefined;
    total: string | null;
    lines: ReadonlyArray<{ description: string; unitPrice: string | null }>;
    related?: boolean | { kind: 'replacement' | 'adjustment' } | null | undefined;
    signatureStatus?: SignatureStatus | null | undefined;
  },
  history: VendorHistory | null,
  bookCurrency = 'VND',
): InvoiceCheck[] {
  if (history === null) {
    const flag = newSellerCheck(invoice.sellerBankAccount, invoice.signatureStatus);
    return flag ? [flag] : [];
  }
  return [
    bankAccountCheck(invoice.sellerBankAccount, history.bankAccounts),
    invoice.related ? null : amountCheck(invoice.total, history.totals, 'invoice', bookCurrency),
    priceCheck(invoice.lines, history.prices, bookCurrency),
  ].filter((c): c is InvoiceCheck => c !== null);
}

// The net pay of a pay run paid in cash while some net pay is 5 million or more (#2532, docs/plan/payroll.md row 19: a payment of 5 million or more in one go must be non-cash for the pay to be
// deductible; commentary until the accountant confirms it, #2535). `count` is how many people's net pay reaches the limit, a number and never a name or a figure; none raises nothing. A warning that
// never blocks, in the same family as the flags above, so the proposal that carries it is approved one by one.
// Applies strictly to the Vietnam statutory pack (`localizationPack === 'vn'`).
export function payrollCashCheck(count: number, localizationPack = 'vn'): InvoiceCheck | null {
  if (localizationPack.trim().toLowerCase() !== 'vn') return null;
  if (!Number.isInteger(count) || count <= 0) return null;
  return {
    id: 'anomaly_cash',
    status: 'warn',
    code: 'anomaly_cash.payroll_limit',
    message: `Cảnh báo: ${count} người có lương thực lĩnh từ 5.000.000 đồng trở lên mà chi bằng tiền mặt; khoản chi từ 5 triệu đồng một lần cần thanh toán không dùng tiền mặt mới được tính chi phí được trừ. Hãy chuyển khoản hoặc hỏi kế toán`,
    params: { count: String(count) },
  };
}

// Account prefixes on a cash payment voucher that indicate a supplier, inventory, COGS or expense payment (#6644, #12442).
// VN TT133/TT99 uses 331 (AP), 15* (inventory), 6* (COGS and expenses).
// Global 4-digit COA (US GAAP, UK GAAP, IFRS for SMEs) uses 2000 (AP), 12* (inventory), 5* (COGS), 6* (operating expenses).
export const VN_SUPPLIER_CASH_ACCOUNT_PREFIXES = ['331', '15', '6'] as const;
export const GLOBAL_SUPPLIER_CASH_ACCOUNT_PREFIXES = ['2000', '12', '5', '6'] as const;
export const SUPPLIER_CASH_ACCOUNT_PREFIXES = ['331', '15', '6', '2000', '12', '5'] as const;

export function supplierCashAccountPrefixesFor(regime?: AccountingRegime): readonly string[] {
  if (regime !== undefined && isInternationalRegime(regime)) {
    return GLOBAL_SUPPLIER_CASH_ACCOUNT_PREFIXES;
  }
  return VN_SUPPLIER_CASH_ACCOUNT_PREFIXES;
}

export function isSupplierCashAccount(account: string, regime?: AccountingRegime): boolean {
  const code = account.trim();
  if (code.length === 0) return false;
  return supplierCashAccountPrefixesFor(regime).some((prefix) => code.startsWith(prefix));
}

export interface SupplierCashCheckInput {
  type: 'cash_receipt' | 'cash_payment' | 'bank_credit' | 'bank_debit';
  date: string;
  amount: string | null;
  isSupplier: boolean;
  lines: ReadonlyArray<{ account: string }>;
  regime?: AccountingRegime | undefined;
}

const formatVndInteger = (value: string): string => value.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

// A cash payment voucher to a supplier, or touching a supplier/inventory/expense account (331*, 15*, 6*), at or above
// the statutory non-cash threshold for the voucher date (#6644; Law on VAT 48/2024/QH15 Art. 14 / Decree 181/2025/ND-CP:
// 5,000,000 VND from 2025-07-01, 20,000,000 VND before). Non-blocking warning in the anomaly_cash family, so the
// proposal is approved one by one; never tries to judge which invoice is being paid.
// Applies strictly to the Vietnam statutory pack (`localizationPack === 'vn'`) and Vietnam regimes.
export function supplierCashCheck(
  input: SupplierCashCheckInput,
  rules?: readonly NonCashThreshold[],
  localizationPack = 'vn',
): InvoiceCheck | null {
  if (localizationPack.trim().toLowerCase() !== 'vn') return null;
  if (input.regime !== undefined && isInternationalRegime(input.regime)) return null;
  if (input.type !== 'cash_payment') return null;
  if (!input.isSupplier && !input.lines.some((line) => isSupplierCashAccount(line.account, input.regime))) return null;
  if (input.amount === null) return null;
  let amount: DecimalValue;
  try {
    amount = money(input.amount);
  } catch {
    return null;
  }
  if (!amount.isFinite() || !amount.greaterThan(0)) return null;
  const threshold = nonCashThreshold(input.date, rules);
  if (amount.lessThan(money(threshold.amount))) return null;
  const formattedThreshold = formatVndInteger(threshold.amount);
  return {
    id: 'anomaly_cash',
    status: 'warn',
    code: 'anomaly_cash.supplier_limit',
    message: `Cảnh báo: phiếu chi tiền mặt cho nhà cung cấp hoặc chi phí từ ${formattedThreshold} đồng trở lên có rủi ro không được khấu trừ thuế GTGT đầu vào và không được tính chi phí được trừ nếu không thanh toán không dùng tiền mặt; hãy chuyển khoản ngân hàng hoặc hỏi kế toán`,
    params: { threshold: threshold.amount },
  };
}

// An ordinary payment voucher (finance.voucher.record) debits a payroll payable account while the same legal entity has a
// pending or recorded pay-run payment voucher for that liability (#2793). Only the voucher's own account codes are named
// (never a person, run id or payroll figure), and the check id starts with `anomaly` so the reviewer checks it one by one.
export function payrollLiabilityCheck(accounts: readonly string[]): InvoiceCheck | null {
  const unique = [...new Set(accounts.map((a) => a.trim()).filter((a) => a.length > 0))].sort();
  if (unique.length === 0) return null;
  const joined = unique.join(', ').slice(0, 180);
  return {
    id: 'anomaly_payroll',
    status: 'warn',
    code: 'anomaly_payroll.active_payment',
    message: `Cảnh báo: chứng từ chi thẳng vào tài khoản công nợ lương (${joined}) trong khi pháp nhân đang có chứng từ chi lương theo bảng lương chờ duyệt hoặc đã ghi sổ; hãy kiểm tra để tránh chi trùng nghĩa vụ của bảng lương`,
    params: { accounts: joined },
  };
}
