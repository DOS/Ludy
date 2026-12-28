// Vouchers in the Excel import templates of MISA SME (issue #317). The firm keeps its system of record (decision
// D10); Ludy hands it purchase and sales vouchers, and cash and bank receipts and payments (#657), in the layout MISA's
// "Tệp > Nhập khẩu từ Excel" reads. Purchase lines on a stock account (152, 153, 156) go to the goods purchase
// template with the org's MISA item and warehouse codes; the other lines to the services template (#1398).
//
// Every column of a template is one entry of its `columns` array below: the header exactly as MISA's template
// spells it (MISA matches columns by header name) and the rule that fills it. To follow the partner's real
// template, edit that array; nothing else knows the column order. Sources, versions and which headers are
// confirmed: docs/integrations/misa-sme-import.md.
//
// A voucher with several invoice lines is several rows: the voucher columns repeat and the line columns change
// (MISA's rule for multi-line vouchers). Cells that name a MISA catalog entry (vendor, customer, item, unit,
// employee codes) are left blank: Ludy cannot know the firm's codes, and an unknown code makes MISA refuse the row.
//
// Values follow the same safety rules as the journal export (export.ts): amounts are exact (`decimalCell`) and
// text is written as inert string cells.
import {
  PAYABLE_ACCOUNT,
  VAT_INPUT_ASSETS,
  VAT_INPUT_GOODS,
  allocateResidual,
  fixedAssetVat,
  isFixedAssetAccount,
  parseVatRate,
  money,
  sum,
  type DecimalValue,
} from '@ludy/l10n-vn';
import { isInflow, isStockAccount, resolveMisaGoodsCodes, type AccountParents, type MisaGoodsCode, type ResolvedMisaGoodsCodes, type VoucherType } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { canonical, roundToCurrency } from './domain/money.ts';
import {
  resolveCatalogItemCode,
  resolveCatalogPartnerCode,
  resolveCatalogUnitCode,
  type MisaCatalogCodeIndex,
} from './domain/misa-catalog.ts';
import { decimalCell, textCell } from './export.ts';
import { pace, streamWorkbook, type StreamedWorkbook } from './xlsx-stream.ts';

// ---------------------------------------------------------------------------------------------------------------
// Inputs

export interface VoucherParty {
  // The party's id in Ludy (S3b, #4124): the key a name match is stored under for a party with no tax code. Never written to a file or sent: only the exports' own fields are.
  id?: string | null;
  name: string;
  taxCode: string | null;
  address: string | null;
}

export interface VoucherInvoice {
  series: string;
  number: string;
  /** YYYY-MM-DD */
  date: string;
}

export interface VoucherLine {
  lineNo: number;
  description: string;
  unit: string | null;
  quantity: string | null;
  unitPrice: string | null;
  /** Pre-tax line amount, signed (a trade discount line is negative). */
  amount: string;
  /** As on the invoice: "10%", "8%", "0%", "KCT", "KKKNT", "KHAC:5.26%", or null when unknown. */
  vatRate: string | null;
}

/** An approved purchase document with its journal entry, in VND (a foreign-currency invoice is booked in VND, #918). */
export interface PurchaseVoucher {
  /** The purchase document's id: stable across revisions of its journal entry, so the key of a push to an accounting system (#3901). */
  sourceId: string;
  entryId: string;
  /** Journal entry date, YYYY-MM-DD. */
  entryDate: string;
  description: string;
  invoice: VoucherInvoice;
  vendor: VoucherParty;
  /** VAT total of the document. */
  vatAmount: string;
  lines: Array<VoucherLine & { debitAccount: string }>;
}

/** An approved sales document (issue #313) with its journal entry, loaded by finance.vouchers.sales. */
export interface SalesVoucher {
  /** The sales document's id (see PurchaseVoucher.sourceId). */
  sourceId: string;
  entryId: string;
  entryDate: string;
  description: string;
  invoice: VoucherInvoice;
  customer: VoucherParty;
  /** Debit account of the sale, 131 when not paid at once. */
  receivableAccount: string;
  /** Output VAT account, 3331 in the TT133 chart Ludy uses. */
  vatAccount: string;
  vatAmount: string;
  lines: Array<VoucherLine & { revenueAccount: string }>;
}

/**
 * A posted cash or bank voucher (issue #657, from #327), loaded by finance.vouchers.cash: a phiếu thu or giấy báo Có
 * (Dr the cash or bank account, Cr each line), a phiếu chi or giấy báo Nợ (Dr each line, Cr the cash or bank account).
 * Each type has its own MISA template.
 */
export interface CashVoucher {
  /** The cash voucher's id (see PurchaseVoucher.sourceId). */
  sourceId: string;
  type: VoucherType;
  /** Ludy's voucher code, PT00001, PC00001, BC00001 or BN00001. */
  code: string;
  /**
   * The key of the number series' period the code was taken in (#1401): `2026` for a yearly reset (the default),
   * `2026-10` for a monthly one, `-` for a series that never resets. PT00001 of 2026 and of 2027 are two vouchers.
   */
  numberPeriod: string;
  /** Voucher date, which is its journal entry's date. */
  date: string;
  /** The account the money moves on: 111x for a cash voucher, 112x for a bank voucher. */
  cashAccount: string;
  party: VoucherParty | null;
  /** Người nộp or người nhận, as entered. */
  personName: string | null;
  description: string;
  lines: Array<{
    lineNo: number;
    account: string;
    amount: string;
    memo: string | null;
    side?: 'debit' | 'credit';
    debitAccount?: string;
    creditAccount?: string;
  }>;
}

// ---------------------------------------------------------------------------------------------------------------
// VAT rates and amounts

/** MISA's codes for "% thuế GTGT" (template cell notes): 0, 5, 8, 10, KCT, KKKNT, KHAC. */
export type MisaVatCode = '0' | '5' | '8' | '10' | 'KCT' | 'KKKNT' | 'KHAC';

export interface MisaVatRate {
  /** null: the invoice gave no rate Ludy understands; the cell stays blank and must be checked. */
  code: MisaVatCode | null;
  /** "Tỷ lệ tính thuế (Thuế suất KHAC)", only with KHAC. */
  otherRate: string | null;
  /** Percent used to spread the VAT over the lines; null when unknown. */
  percent: DecimalValue | null;
}

const STANDARD_RATES = new Set(['0', '5', '8', '10']);

/** Maps an invoice VAT rate (TSuat of the e-invoice XML, or what extraction read) to MISA's code. */
export function misaVatRate(rate: string | null): MisaVatRate {
  const parsed = parseVatRate(rate);
  switch (parsed.kind) {
    case 'exempt':
      return { code: parsed.code, otherRate: null, percent: parsed.percent };
    case 'other':
      return parsed.percent
        ? { code: 'KHAC', otherRate: canonical(parsed.percent), percent: parsed.percent }
        : { code: 'KHAC', otherRate: null, percent: null };
    case 'percent': {
      const key = canonical(parsed.percent);
      if (STANDARD_RATES.has(key)) return { code: key as MisaVatCode, otherRate: null, percent: parsed.percent };
      return parsed.percent.greaterThan(0) ? { code: 'KHAC', otherRate: key, percent: parsed.percent } : NO_RATE;
    }
    default:
      return NO_RATE;
  }
}

const NO_RATE: MisaVatRate = { code: null, otherRate: null, percent: null };

/**
 * Spreads a VAT total over lines so the line amounts add up to it exactly. When lines carry positive VAT rates,
 * allocates invoice VAT per rate first using the same rate-level taxable sum and canonical residual tie-breaker
 * as 01/GTGT (`documentVatByRate`: largest |taxable|, then higher VAT rate percent, then lowest index), and then
 * distributes each rate's VAT across its member lines (largest |amount|, then lowest line index), so MISA exports
 * and 01/GTGT VAT returns always agree per rate even on multi-line, multi-rate invoices. When no line carries a
 * positive rate, falls back to unknown-rate lines, else all lines.
 */
export function allocateVat(lines: ReadonlyArray<{ amount: string; percent: DecimalValue | null }>, total: string): string[] {
  const target = money(total);
  if (lines.length === 0) {
    if (!target.isZero()) throw new Error(`VAT ${total} has no line to carry it`);
    return [];
  }
  // No VAT on the invoice: no line carries any, whatever rate it shows.
  if (target.isZero()) return lines.map(() => '0');

  const rateGroups = new Map<string, { percent: DecimalValue; indices: number[] }>();
  for (let i = 0; i < lines.length; i += 1) {
    const percent = lines[i]?.percent;
    if (percent !== null && percent !== undefined && percent.greaterThan(0)) {
      const key = percent.toFixed();
      const group = rateGroups.get(key);
      if (group) group.indices.push(i);
      else rateGroups.set(key, { percent, indices: [i] });
    }
  }

  if (rateGroups.size > 0) {
    const groups = [...rateGroups.values()];
    const { amounts: groupVats } = allocateResidual(
      groups.map((g) => {
        const taxable = sum(g.indices.map((i) => lines[i]!.amount));
        return {
          estimate: roundToCurrency(taxable.times(g.percent).dividedBy(100), 'VND'),
          weight: taxable,
          priority: g.percent,
        };
      }),
      target,
    );

    const result = lines.map(() => money(0));
    groups.forEach((g, gi) => {
      const groupTarget = groupVats[gi] ?? money(0);
      const { amounts: lineVats } = allocateResidual(
        g.indices.map((i) => {
          const amount = money(lines[i]!.amount);
          return {
            estimate: roundToCurrency(amount.times(g.percent).dividedBy(100), 'VND'),
            weight: amount,
          };
        }),
        groupTarget,
      );
      g.indices.forEach((lineIndex, k) => {
        result[lineIndex] = lineVats[k] ?? money(0);
      });
    });
    return result.map(canonical);
  }

  const hasUnknownRate = lines.some((l) => l.percent === null);
  const { amounts } = allocateResidual(
    lines.map((l) => ({
      estimate: money(0),
      weight: money(l.amount),
      eligible: hasUnknownRate ? l.percent === null : true,
    })),
    target,
  );
  return amounts.map(canonical);
}

// ---------------------------------------------------------------------------------------------------------------
// Rows: one per voucher line

export interface MisaRow<V, L> {
  voucher: V;
  line: L;
  /** "Số chứng từ (*)" */
  voucherNo: string;
  vat: MisaVatRate;
  vatAmount: string;
  vatAccount: string;
}

export type PurchaseRow = MisaRow<PurchaseVoucher, PurchaseVoucher['lines'][number]>;
export type SalesRow = MisaRow<SalesVoucher, SalesVoucher['lines'][number]>;

/**
 * "Số chứng từ (*)", at most 20 characters. Ludy has no voucher numbering, so the number comes from the journal
 * entry: a prefix and the last 12 hex digits of its id (the random part of a UUIDv7). The same entry always gets
 * the same number, so importing a period twice does not create a second voucher under a new number.
 */
export function misaVoucherNo(prefix: string, entryId: string): string {
  return `${prefix}${entryId.replace(/-/g, '').slice(-12).toUpperCase()}`;
}

export const PURCHASE_VOUCHER_PREFIX = 'CRMDV';
export const SALES_VOUCHER_PREFIX = 'CRBH';
/** The goods purchase voucher's "Số phiếu nhập (*)" (#1398): CRMH and 12 hex digits, 16 characters. */
export const GOODS_PURCHASE_VOUCHER_PREFIX = 'CRMH';

/**
 * Purchase rows. Input VAT is split between 1331 and 1332 (fixed assets) with the rule the journal used
 * (`fixedAssetVat`), then spread over the lines of each account, so MISA posts the same VAT accounts and amounts.
 */
export function purchaseRows(voucher: PurchaseVoucher): PurchaseRow[] {
  const voucherNo = misaVoucherNo(PURCHASE_VOUCHER_PREFIX, voucher.entryId);
  const vat = money(voucher.vatAmount);
  const assetVat = fixedAssetVat(voucher.lines, vat);
  const rates = voucher.lines.map((l) => misaVatRate(l.vatRate));
  const vatAmounts: string[] = Array.from({ length: voucher.lines.length }, () => '0');
  const pools: Array<{ account: string; total: DecimalValue; isMember: (debitAccount: string) => boolean }> = [
    { account: VAT_INPUT_GOODS, total: vat.minus(assetVat), isMember: (a) => !isFixedAssetAccount(a) },
    { account: VAT_INPUT_ASSETS, total: assetVat, isMember: (a) => isFixedAssetAccount(a) },
  ];
  for (const pool of pools) {
    const members = voucher.lines.flatMap((l, i) => (pool.isMember(l.debitAccount) ? [i] : []));
    const amounts = allocateVat(
      members.map((i) => ({ amount: voucher.lines[i]?.amount ?? '0', percent: rates[i]?.percent ?? null })),
      canonical(pool.total),
    );
    members.forEach((lineIndex, k) => {
      vatAmounts[lineIndex] = amounts[k] ?? '0';
    });
  }
  return voucher.lines.map((line, i) => ({
    voucher,
    line,
    voucherNo,
    vat: rates[i] ?? misaVatRate(null),
    vatAmount: vatAmounts[i] ?? '0',
    vatAccount: isFixedAssetAccount(line.debitAccount) ? VAT_INPUT_ASSETS : VAT_INPUT_GOODS,
  }));
}

/** A goods purchase row: a stock line with the MISA codes that apply to its account. */
export type GoodsPurchaseRow = PurchaseRow & { goods: ResolvedMisaGoodsCodes };

/**
 * The services template's rows of a purchase voucher (#1398): its lines that are not on a stock account. An invoice
 * that mixes both becomes two MISA vouchers, this one (CRMDV…) and a goods voucher (CRMH…) with the stock lines, both
 * with the invoice's series, number and date. VAT is spread over all the invoice's lines first (purchaseRows), so the
 * two vouchers' VAT adds up to the invoice's exactly.
 */
export function servicePurchaseRows(voucher: PurchaseVoucher): PurchaseRow[] {
  return purchaseRows(voucher).filter((r) => !isStockAccount(r.line.debitAccount));
}

/**
 * The goods template's rows of a purchase voucher (#1398): its lines on a stock account (152, 153, 156 or a
 * sub-account of one), under the goods voucher number, each with the org's MISA item and warehouse codes for its
 * account (`saved`, from finance.misa_goods_codes.list; resolveMisaGoodsCodes picks the account's own, its nearest
 * ancestor's along the chart's parent chain `parents`, or the default).
 */
export function goodsPurchaseRows(
  voucher: PurchaseVoucher,
  saved: ReadonlyArray<Pick<MisaGoodsCode, 'accountCode' | 'itemCode' | 'warehouseCode'>>,
  parents: AccountParents,
): GoodsPurchaseRow[] {
  const voucherNo = misaVoucherNo(GOODS_PURCHASE_VOUCHER_PREFIX, voucher.entryId);
  return purchaseRows(voucher).flatMap((row) => {
    const goods = resolveMisaGoodsCodes(row.line.debitAccount, saved, parents);
    return goods ? [{ ...row, voucherNo, goods }] : [];
  });
}

/** Sales rows: the output VAT is spread over the lines the same way. */
export function salesRows(voucher: SalesVoucher): SalesRow[] {
  const voucherNo = misaVoucherNo(SALES_VOUCHER_PREFIX, voucher.entryId);
  const rates = voucher.lines.map((l) => misaVatRate(l.vatRate));
  const amounts = allocateVat(
    voucher.lines.map((l, i) => ({ amount: l.amount, percent: rates[i]?.percent ?? null })),
    voucher.vatAmount,
  );
  return voucher.lines.map((line, i) => ({
    voucher,
    line,
    voucherNo,
    vat: rates[i] ?? misaVatRate(null),
    vatAmount: amounts[i] ?? '0',
    vatAccount: voucher.vatAccount,
  }));
}

export interface CashRow {
  voucher: CashVoucher;
  line: CashVoucher['lines'][number];
  /** "Số chứng từ (*)" */
  voucherNo: string;
}

/**
 * Cash and bank vouchers keep Ludy's own number behind this prefix: the firm's MISA numbers its own vouchers PT00001,
 * PC00001 ..., so the bare code could collide with one of them. Same number on every export.
 */
export const CASH_VOUCHER_PREFIX = 'CR';

/** MISA's limit for "Số chứng từ (*)". */
const CASH_VOUCHER_NO_MAX = 20;

/**
 * "Số chứng từ (*)" of a cash or bank voucher: `CR`, the two letters of the code, the digits of the number series' period
 * (#2346), then the code's number: `CRBN202700001` for BN00001 of 2027 under a yearly reset, `CRBN20271000001` for
 * October 2027 under a monthly one, `CRBN00001` for a series that never resets. A series restarts at 1 in each period,
 * and MISA groups rows by this number, so two vouchers of one type from two periods must not share it. The period is in
 * the number whatever range is exported, so a voucher keeps its number from one export to the next. At most 20
 * characters, MISA's limit: up to 12 digits of number under a yearly reset, 10 under a monthly one. A longer number is
 * refused, never cut: two vouchers that differ in their last digits would export under one number.
 */
export function cashVoucherNo(voucher: Pick<CashVoucher, 'code' | 'numberPeriod'>): string {
  const period = voucher.numberPeriod.replace(/\D/g, '');
  const number = `${CASH_VOUCHER_PREFIX}${voucher.code.slice(0, 2)}${period}${voucher.code.slice(2)}`;
  if (number.length > CASH_VOUCHER_NO_MAX) {
    throw new DomainError('EXPORT_VOUCHER_NUMBER_TOO_LONG', 422, `Số chứng từ ${voucher.code} quá dài để xuất cho MISA (tối đa ${CASH_VOUCHER_NO_MAX} ký tự)`, { code: voucher.code });
  }
  return number;
}

/** Debit account of a cash/bank row (direct override when offsetting FX differences, counter-account on payments, or cashAccount on opposite debits). */
export function cashLineDebitAccount(voucher: Pick<CashVoucher, 'type' | 'cashAccount'>, line: CashVoucher['lines'][number]): string {
  if (line.debitAccount) return line.debitAccount;
  if (line.side === 'debit') return line.account;
  if (line.side === 'credit') return voucher.cashAccount;
  return isInflow(voucher.type) ? voucher.cashAccount : line.account;
}

/** Credit account of a cash/bank row (direct override when offsetting FX differences, counter-account on receipts, or cashAccount on opposite credits). */
export function cashLineCreditAccount(voucher: Pick<CashVoucher, 'type' | 'cashAccount'>, line: CashVoucher['lines'][number]): string {
  if (line.creditAccount) return line.creditAccount;
  if (line.side === 'debit') return voucher.cashAccount;
  if (line.side === 'credit') return line.account;
  return isInflow(voucher.type) ? line.account : voucher.cashAccount;
}

/** One row per voucher line: the cash account on one side, the line's account on the other. */
export function cashRows(voucher: CashVoucher): CashRow[] {
  const voucherNo = cashVoucherNo(voucher);
  return voucher.lines.map((line) => ({ voucher, line, voucherNo }));
}

// ---------------------------------------------------------------------------------------------------------------
// Templates: the column mapping

export type MisaValue =
  | { kind: 'blank' }
  | { kind: 'text'; value: string }
  /** An exact decimal string, written as a number when Excel can hold it exactly. */
  | { kind: 'decimal'; value: string }
  /** YYYY-MM-DD, written as an Excel date (dd/mm/yyyy). */
  | { kind: 'date'; value: string };

export interface MisaColumn<Row> {
  /** The header exactly as in MISA's template. */
  header: string;
  /** MISA's length limit from the template's cell note; longer text is cut so the row is not refused. */
  maxLength?: number;
  /** When true for a row, a synced MISA catalog match may replace a fallback default cell value. */
  allowCatalogOverride?: (row: Row) => boolean;
  cell: (row: Row) => MisaValue;
}

export interface MisaTemplate<Row> {
  /** MISA's template file this follows, for the docs and the file name. */
  id: string;
  sheetName: string;
  columns: ReadonlyArray<MisaColumn<Row>>;
}

const blank = (): MisaValue => ({ kind: 'blank' });
const text = (value: string | null | undefined): MisaValue => (value ? { kind: 'text', value } : { kind: 'blank' });
const decimal = (value: string | null | undefined): MisaValue => (value ? { kind: 'decimal', value } : { kind: 'blank' });
const date = (value: string): MisaValue => ({ kind: 'date', value });
const fixed = (value: string): MisaValue => ({ kind: 'decimal', value });

/** "% thuế GTGT": the numeric codes as numbers (as typed into the template), the others as text. */
function vatCode(vat: MisaVatRate): MisaValue {
  if (vat.code === null) return blank();
  return STANDARD_RATES.has(vat.code) ? fixed(vat.code) : text(vat.code);
}

/**
 * MISA SME "Chứng từ mua dịch vụ" (Mua hàng > Chứng từ mua dịch vụ), template
 * Chung_tu_mua_dich_vu_chua_thanh_toan_VND.xls: a purchase not paid yet, in VND. Ludy posts purchases as
 * Nợ expense or asset accounts, Nợ 1331/1332, Có 331, which is this voucher. Lines on a stock account (152, 153, 156)
 * are received into a warehouse instead, in the goods purchase template below (#1398).
 */
export const MISA_SME_PURCHASE_SERVICE: MisaTemplate<PurchaseRow> = {
  id: 'Chung_tu_mua_dich_vu_chua_thanh_toan_VND',
  sheetName: 'Chứng từ mua dịch vụ',
  columns: [
    { header: 'Hiển thị trên sổ', cell: blank }, // blank: both the financial and the management books
    { header: 'Phương thức thanh toán', cell: blank }, // blank: not paid yet
    { header: 'Là CP mua hàng', cell: blank },
    { header: 'Ngày hạch toán (*)', cell: (r) => date(r.voucher.entryDate) },
    { header: 'Ngày chứng từ (*)', cell: (r) => date(r.voucher.entryDate) },
    { header: 'Số chứng từ (*)', maxLength: 20, cell: (r) => text(r.voucherNo) },
    { header: 'Mã nhà cung cấp', cell: blank }, // MISA catalog code
    { header: 'Tên nhà cung cấp', maxLength: 128, cell: (r) => text(r.voucher.vendor.name) },
    { header: 'Địa chỉ', maxLength: 255, cell: (r) => text(r.voucher.vendor.address) },
    { header: 'Diễn giải/Lý do chi/Nội dung thanh toán', maxLength: 255, cell: (r) => text(r.voucher.description) },
    { header: 'NV mua hàng', cell: blank }, // MISA catalog code
    { header: 'Mã dịch vụ (*)', cell: blank }, // MISA catalog code: the accountant fills it before importing
    { header: 'Tên dịch vụ', maxLength: 255, cell: (r) => text(r.line.description) },
    { header: 'TK chi phí/TK kho', cell: (r) => text(r.line.debitAccount) },
    { header: 'TK công nợ/TK tiền', cell: () => text(PAYABLE_ACCOUNT) },
    { header: 'Đối tượng', cell: blank }, // MISA catalog code
    { header: 'ĐVT', cell: blank }, // MISA catalog code (unit)
    { header: 'Số lượng', cell: (r) => decimal(r.line.quantity) },
    { header: 'Đơn giá', cell: (r) => decimal(r.line.unitPrice) },
    { header: 'Thành tiền', cell: (r) => fixed(r.line.amount) },
    { header: '% thuế GTGT', cell: (r) => vatCode(r.vat) },
    { header: 'Tỷ lệ tính thuế (Thuế suất KHAC)', cell: (r) => decimal(r.vat.otherRate) },
    { header: 'Tiền thuế GTGT', cell: (r) => fixed(r.vatAmount) },
    { header: 'TK thuế GTGT', cell: (r) => text(r.vatAccount) },
    { header: 'Mẫu số HĐ', cell: blank }, // not stored by Ludy (KHMSHDon)
    { header: 'Ký hiệu HĐ', cell: (r) => text(r.voucher.invoice.series) },
    // Never cut (MISA allows 25 characters): a cut number could make two invoices look the same.
    { header: 'Số hóa đơn', cell: (r) => text(r.voucher.invoice.number) },
    { header: 'Ngày hóa đơn', cell: (r) => date(r.voucher.invoice.date) },
    { header: 'Nhóm HHDV mua vào', cell: blank }, // MISA code of the input VAT group
    { header: 'Mã NCC', cell: blank }, // MISA catalog code
    { header: 'Tên NCC', maxLength: 128, cell: (r) => text(r.voucher.vendor.name) },
    { header: 'Mã số thuế NCC', maxLength: 20, cell: (r) => text(r.voucher.vendor.taxCode) },
    { header: 'Địa chỉ NCC', maxLength: 255, cell: (r) => text(r.voucher.vendor.address) },
  ],
};

/**
 * MISA SME "Chứng từ mua hàng nhập kho" (Mua hàng > Chứng từ mua hàng hóa, Mua hàng trong nước nhập kho), template
 * Mua_hang_qua_kho_VND.xls (#1398): goods bought in Vietnam, received into a warehouse, not paid yet, in VND, with
 * their invoice. Ludy posts a stock line Nợ 152/153/156, Nợ 1331, Có 331, which is this voucher. Headers and value
 * codes come from the template file of MISA SME 2026 itself (its 44 headers in row 1 and its input note per column;
 * source S9 in docs/integrations/misa-sme-import.md). The import tax columns are for "Mua nhập khẩu" and stay blank.
 */
export const MISA_SME_PURCHASE_GOODS: MisaTemplate<GoodsPurchaseRow> = {
  id: 'Mua_hang_qua_kho_VND',
  sheetName: 'Chứng từ mua hàng nhập kho',
  columns: [
    { header: 'Hiển thị trên sổ', cell: blank }, // blank: both the financial and the management books
    { header: 'Hình thức mua hàng', cell: blank }, // blank: bought in Vietnam (1 would be an import)
    { header: 'Phương thức thanh toán', cell: blank }, // blank: not paid yet
    { header: 'Nhận kèm hóa đơn', cell: () => fixed('1') }, // 1: the goods came with their invoice
    { header: 'Ngày hạch toán (*)', cell: (r) => date(r.voucher.entryDate) },
    { header: 'Ngày chứng từ (*)', cell: (r) => date(r.voucher.entryDate) },
    { header: 'Số phiếu nhập (*)', maxLength: 20, cell: (r) => text(r.voucherNo) },
    { header: 'Số chứng từ thanh toán', cell: blank }, // not paid yet
    { header: 'Mẫu số HĐ', cell: blank }, // not stored by Ludy (KHMSHDon)
    { header: 'Ký hiệu HĐ', maxLength: 20, cell: (r) => text(r.voucher.invoice.series) },
    // Never cut (MISA allows 25 characters): a cut number could make two invoices look the same.
    { header: 'Số hóa đơn', cell: (r) => text(r.voucher.invoice.number) },
    { header: 'Ngày hóa đơn', cell: (r) => date(r.voucher.invoice.date) },
    { header: 'Mã nhà cung cấp', cell: blank }, // MISA catalog code
    { header: 'Tên nhà cung cấp', maxLength: 128, cell: (r) => text(r.voucher.vendor.name) },
    { header: 'Người giao hàng', cell: blank },
    { header: 'Diễn giải', maxLength: 255, cell: (r) => text(r.voucher.description) },
    { header: 'NV mua hàng', cell: blank }, // MISA catalog code
    // The org's MISA catalog codes (Settings), at most 25 characters by the database, so never cut.
    // Fallback defaults (NVL/CCDC/HH, where from === null) may be overridden by a matching synced catalog item.
    { header: 'Mã hàng (*)', allowCatalogOverride: (r) => r.goods.from === null, cell: (r) => text(r.goods.itemCode) },
    { header: 'Tên hàng', maxLength: 255, cell: (r) => text(r.line.description) },
    { header: 'Kho', cell: (r) => text(r.goods.warehouseCode) },
    { header: 'Hàng hóa giữ hộ/bán hộ', cell: blank }, // blank: the firm's own goods
    { header: 'TK kho (*)', maxLength: 20, cell: (r) => text(r.line.debitAccount) },
    { header: 'TK công nợ/TK tiền (*)', maxLength: 20, cell: () => text(PAYABLE_ACCOUNT) },
    { header: 'ĐVT', cell: blank }, // MISA catalog code (unit), as in the services template
    { header: 'Số lượng', cell: (r) => decimal(r.line.quantity) },
    { header: 'Đơn giá', cell: (r) => decimal(r.line.unitPrice) },
    { header: 'Thành tiền', cell: (r) => fixed(r.line.amount) },
    { header: 'Tỷ lệ CK', cell: blank },
    { header: 'Tiền chiết khấu', cell: blank },
    { header: 'Phí hàng về kho/Chi phí mua hàng', cell: blank },
    { header: '% thuế GTGT', cell: (r) => vatCode(r.vat) },
    { header: 'Tỷ lệ tính thuế (Thuế suất KHAC)', cell: (r) => decimal(r.vat.otherRate) },
    { header: 'Tiền thuế GTGT', cell: (r) => fixed(r.vatAmount) },
    { header: 'TKĐƯ thuế GTGT', cell: blank }, // imports only
    { header: 'TK thuế GTGT', cell: (r) => text(r.vatAccount) },
    { header: 'Nhóm HHDV mua vào', cell: blank }, // MISA code of the input VAT group
    { header: 'Phí trước hải quan', cell: blank }, // this and the columns after it: imports only
    { header: 'Giá tính thuế NK', cell: blank },
    { header: '% thuế NK', cell: blank },
    { header: 'Tiền thuế NK', cell: blank },
    { header: 'TK thuế NK', cell: blank },
    { header: '% thuế TTĐB', cell: blank },
    { header: 'Tiền thuế TTĐB', cell: blank },
    { header: 'TK thuế TTĐB', cell: blank },
  ],
};

/**
 * MISA SME "Chứng từ bán hàng" (Bán hàng > Chứng từ bán hàng), template Ban_hang_VND.xls: a domestic sale in VND,
 * not collected yet, with its invoice already issued (the e-invoice comes from Ludy's provider, issue #313), no
 * warehouse issue.
 */
export const MISA_SME_SALES: MisaTemplate<SalesRow> = {
  id: 'Ban_hang_VND',
  sheetName: 'Chứng từ bán hàng',
  columns: [
    { header: 'Hiển thị trên sổ', cell: blank }, // blank: both books
    { header: 'Hình thức bán hàng', cell: blank }, // blank: domestic sale
    { header: 'Phương thức thanh toán', cell: blank }, // blank: not collected yet
    { header: 'Kiêm phiếu xuất kho', cell: () => fixed('0') }, // 0: no warehouse issue (blank would mean 1)
    { header: 'XK vào khu phi thuế quan và các TH được coi như XK', cell: blank },
    { header: 'Lập kèm hóa đơn', cell: () => fixed('1') },
    { header: 'Đã lập hóa đơn', cell: () => fixed('1') }, // the e-invoice is already issued
    { header: 'Ngày hạch toán (*)', cell: (r) => date(r.voucher.entryDate) },
    { header: 'Ngày chứng từ (*)', cell: (r) => date(r.voucher.entryDate) },
    { header: 'Số chứng từ (*)', maxLength: 20, cell: (r) => text(r.voucherNo) },
    { header: 'Số phiếu xuất', cell: blank },
    { header: 'Lý do xuất', cell: blank },
    { header: 'Số hóa đơn', cell: (r) => text(r.voucher.invoice.number) }, // never cut, as for purchases
    { header: 'Ngày hóa đơn', cell: (r) => date(r.voucher.invoice.date) },
    { header: 'Mã khách hàng', cell: blank }, // MISA catalog code
    { header: 'Tên khách hàng', maxLength: 128, cell: (r) => text(r.voucher.customer.name) },
    { header: 'Địa chỉ', maxLength: 255, cell: (r) => text(r.voucher.customer.address) },
    { header: 'Mã số thuế', maxLength: 50, cell: (r) => text(r.voucher.customer.taxCode) },
    { header: 'Diễn giải', maxLength: 255, cell: (r) => text(r.voucher.description) },
    { header: 'Nộp vào TK', cell: blank },
    { header: 'NV bán hàng', cell: blank }, // MISA catalog code
    { header: 'Mã hàng (*)', cell: blank }, // MISA catalog code: the accountant fills it before importing
    { header: 'Tên hàng', maxLength: 255, cell: (r) => text(r.line.description) },
    { header: 'Hàng khuyến mại', cell: blank },
    { header: 'TK Tiền/Chi phí/Nợ (*)', maxLength: 20, cell: (r) => text(r.voucher.receivableAccount) },
    { header: 'TK Doanh thu/Có (*)', maxLength: 20, cell: (r) => text(r.line.revenueAccount) },
    { header: 'ĐVT', cell: blank }, // MISA catalog code (unit)
    { header: 'Số lượng', cell: (r) => decimal(r.line.quantity) },
    { header: 'Đơn giá sau thuế', cell: blank },
    { header: 'Đơn giá', cell: (r) => decimal(r.line.unitPrice) },
    { header: 'Thành tiền', cell: (r) => fixed(r.line.amount) },
    { header: 'Tỷ lệ CK (%)', cell: blank },
    { header: 'Tiền chiết khấu', cell: blank },
    { header: 'TK chiết khấu', cell: blank },
    { header: 'Giá tính thuế XK', cell: blank },
    { header: '% thuế XK', cell: blank },
    { header: 'Tiền thuế XK', cell: blank },
    { header: 'TK thuế XK', cell: blank },
    { header: '% thuế GTGT', cell: (r) => vatCode(r.vat) },
    { header: 'Tỷ lệ tính thuế (Thuế suất KHAC)', cell: (r) => decimal(r.vat.otherRate) },
    { header: 'Tiền thuế GTGT', cell: (r) => fixed(r.vatAmount) },
    { header: 'TK thuế GTGT', cell: (r) => text(r.vatAccount) },
    { header: 'HH không TH trên tờ khai thuế GTGT', cell: blank },
    { header: 'Kho', cell: blank },
    { header: 'TK giá vốn', cell: blank },
    { header: 'TK Kho', cell: blank },
    { header: 'Đơn giá vốn', cell: blank },
    { header: 'Tiền vốn', cell: blank },
    { header: 'Hàng hóa giữ hộ/bán hộ', cell: blank },
  ],
};

/**
 * MISA SME "Phiếu thu" (Tiền mặt > Thu tiền): money into the cash box, Dr 111x, Cr each line. "Lý do nộp" is left
 * blank, which MISA reads as 13 (Thu khác).
 */
export const MISA_SME_CASH_RECEIPT: MisaTemplate<CashRow> = {
  id: 'Phieu_thu',
  sheetName: 'Phiếu thu',
  columns: [
    { header: 'Hiển thị trên sổ', cell: blank }, // blank: both books
    { header: 'Ngày hạch toán (*)', cell: (r) => date(r.voucher.date) },
    { header: 'Ngày chứng từ (*)', cell: (r) => date(r.voucher.date) },
    { header: 'Số chứng từ (*)', maxLength: 20, cell: (r) => text(r.voucherNo) },
    { header: 'Mã đối tượng', cell: blank }, // MISA catalog code
    { header: 'Tên đối tượng', maxLength: 128, cell: (r) => text(r.voucher.party?.name) },
    { header: 'Địa chỉ', maxLength: 255, cell: (r) => text(r.voucher.party?.address) },
    { header: 'Lý do nộp', cell: blank }, // MISA code; blank is 13, Thu khác
    { header: 'Diễn giải lý do nộp', maxLength: 255, cell: (r) => text(r.voucher.description) },
    { header: 'Người nộp', maxLength: 255, cell: (r) => text(r.voucher.personName) },
    { header: 'Nhân viên thu', cell: blank }, // MISA catalog code
    { header: 'Kèm theo', cell: blank },
    { header: 'Diễn giải', maxLength: 255, cell: (r) => text(r.line.memo || r.voucher.description) },
    { header: 'TK Nợ (*)', cell: (r) => text(cashLineDebitAccount(r.voucher, r.line)) },
    { header: 'TK Có (*)', cell: (r) => text(cashLineCreditAccount(r.voucher, r.line)) },
    { header: 'Số tiền', cell: (r) => fixed(r.line.amount) },
    { header: 'Đối tượng', cell: blank }, // MISA catalog code
    { header: 'TK ngân hàng', cell: blank },
  ],
};

/**
 * MISA SME "Phiếu chi" (Tiền mặt > Chi tiền): money out of the cash box, Dr each line, Cr 111x. "Lý do chi" is left
 * blank, which MISA reads as 23 (Chi khác). The VAT and invoice columns stay blank: a purchase invoice reaches the
 * books as a purchase voucher, and the phiếu chi only settles it (Dr 331).
 */
export const MISA_SME_CASH_PAYMENT: MisaTemplate<CashRow> = {
  id: 'Phieu_chi',
  sheetName: 'Phiếu chi',
  columns: [
    { header: 'Hiển thị trên sổ', cell: blank }, // blank: both books
    { header: 'Ngày hạch toán (*)', cell: (r) => date(r.voucher.date) },
    { header: 'Ngày chứng từ (*)', cell: (r) => date(r.voucher.date) },
    { header: 'Số chứng từ (*)', maxLength: 20, cell: (r) => text(r.voucherNo) },
    { header: 'Mã đối tượng', cell: blank }, // MISA catalog code
    { header: 'Tên đối tượng', maxLength: 128, cell: (r) => text(r.voucher.party?.name) },
    { header: 'Địa chỉ', maxLength: 255, cell: (r) => text(r.voucher.party?.address) },
    { header: 'Nhân viên', cell: blank }, // MISA catalog code
    { header: 'Kèm theo', cell: blank },
    { header: 'Lý do chi', cell: blank }, // MISA code; blank is 23, Chi khác
    { header: 'Diễn giải lý do chi', maxLength: 255, cell: (r) => text(r.voucher.description) },
    { header: 'Người nhận', maxLength: 255, cell: (r) => text(r.voucher.personName) },
    { header: 'Diễn giải', maxLength: 255, cell: (r) => text(r.line.memo || r.voucher.description) },
    { header: 'TK Nợ (*)', cell: (r) => text(cashLineDebitAccount(r.voucher, r.line)) },
    { header: 'TK Có (*)', cell: (r) => text(cashLineCreditAccount(r.voucher, r.line)) },
    { header: 'Số tiền', cell: (r) => fixed(r.line.amount) },
    { header: 'Đối tượng', cell: blank }, // MISA catalog code
    { header: 'TK ngân hàng', cell: blank },
    { header: 'Diễn giải (Thuế)', cell: blank },
    { header: 'TK thuế GTGT', cell: blank },
    { header: 'Tiền thuế GTGT', cell: blank },
    { header: '% thuế GTGT', cell: blank },
    { header: 'Tỷ lệ tính thuế (Thuế suất KHAC)', cell: blank },
    { header: 'Giá trị HHDV chưa thuế', cell: blank },
    { header: 'Ngày hóa đơn', cell: blank },
    { header: 'Số hóa đơn', cell: blank },
    { header: 'Mẫu số hóa đơn', cell: blank },
    { header: 'Ký hiệu hóa đơn', cell: blank },
    { header: 'Nhóm HHDV mua vào', cell: blank },
    { header: 'Mã nhà cung cấp', cell: blank },
    { header: 'Tên nhà cung cấp', cell: blank },
    { header: 'Mã số thuế nhà cung cấp', cell: blank },
  ],
};

/**
 * MISA SME 2026 "Chứng từ thu tiền" (Tiền gửi > Thu tiền, the giấy báo Có): money into the bank account, Dr 112x, Cr each
 * line. Headers from one source (S9, `Phieu_thu_tien_gui_VND.xls`), spelled as that file spells them, the trailing space
 * of "Diễn giải lý do thu " included. The template has no "Người nộp" column, so the payer's name is not written. "Lý do
 * thu" and the catalog columns stay blank. Length limits are the ones of the same fields in the cash templates (S6),
 * unconfirmed for this file.
 */
export const MISA_SME_BANK_CREDIT: MisaTemplate<CashRow> = {
  id: 'Phieu_thu_tien_gui',
  sheetName: 'Chứng từ thu tiền',
  columns: [
    { header: 'Hiển thị trên sổ', cell: blank }, // blank: both books
    { header: 'Ngày hạch toán (*)', cell: (r) => date(r.voucher.date) },
    { header: 'Ngày chứng từ (*)', cell: (r) => date(r.voucher.date) },
    { header: 'Số chứng từ (*)', maxLength: 20, cell: (r) => text(r.voucherNo) },
    { header: 'Mã đối tượng', cell: blank }, // MISA catalog code
    { header: 'Tên đối tượng', maxLength: 128, cell: (r) => text(r.voucher.party?.name) },
    { header: 'Địa chỉ', maxLength: 255, cell: (r) => text(r.voucher.party?.address) },
    { header: 'Nộp vào TK', cell: blank }, // MISA bank account catalog entry
    { header: 'Mở tại NH', cell: blank },
    { header: 'Lý do thu', cell: blank }, // MISA code
    { header: 'Diễn giải lý do thu ', maxLength: 255, cell: (r) => text(r.voucher.description) },
    { header: 'Nhân viên thu', cell: blank }, // MISA catalog code
    { header: 'Diễn giải', maxLength: 255, cell: (r) => text(r.line.memo || r.voucher.description) },
    { header: 'TK Nợ (*)', cell: (r) => text(cashLineDebitAccount(r.voucher, r.line)) },
    { header: 'TK Có (*)', cell: (r) => text(cashLineCreditAccount(r.voucher, r.line)) },
    { header: 'Số tiền', cell: (r) => fixed(r.line.amount) },
    { header: 'Đối tượng', cell: blank }, // MISA catalog code
    { header: 'Khoản mục CP', cell: blank },
    { header: 'Đơn vị', cell: blank },
    { header: 'Đối tượng THCP', cell: blank },
    { header: 'Công trình', cell: blank },
    { header: 'Đơn đặt hàng', cell: blank },
    { header: 'Hợp đồng mua', cell: blank },
    { header: 'Hợp đồng bán', cell: blank },
    { header: 'Mã thống kê', cell: blank },
  ],
};

/**
 * MISA SME 2026 "Chứng từ Chi tiền gửi" (Tiền gửi > Chi tiền, the giấy báo Nợ): money out of the bank account, Dr each
 * line, Cr 112x. Headers from one source (S9, `Phieu_chi_tien_gui_VND.xls`). The paying account, the payee's bank, the
 * payment method and the VAT and invoice columns stay blank (catalog entries and codes the firm sets in MISA; filling the
 * bank account columns from the account numbers of Settings is open question 12 in the doc; a purchase invoice reaches
 * the books as a purchase voucher, and the báo Nợ only settles it, Dr 331). "Người lĩnh tiền" carries
 * the payee named on the voucher. Length limits are the ones of the same fields in the cash templates (S6), unconfirmed
 * for this file.
 */
export const MISA_SME_BANK_DEBIT: MisaTemplate<CashRow> = {
  id: 'Phieu_chi_tien_gui',
  sheetName: 'Chứng từ Chi tiền gửi',
  columns: [
    { header: 'Hiển thị trên sổ', cell: blank }, // blank: both books
    { header: 'Phương thức thanh toán', cell: blank }, // MISA code
    { header: 'Ngày hạch toán (*)', cell: (r) => date(r.voucher.date) },
    { header: 'Ngày chứng từ (*)', cell: (r) => date(r.voucher.date) },
    { header: 'Số chứng từ (*)', maxLength: 20, cell: (r) => text(r.voucherNo) },
    { header: 'Tài khoản chi', cell: blank }, // MISA bank account catalog entry
    { header: 'Mở tại NH', cell: blank },
    { header: 'Nội dung thanh toán', cell: blank }, // MISA code
    { header: 'Diễn giải nội dung thanh toán', maxLength: 255, cell: (r) => text(r.voucher.description) },
    { header: 'Mã đối tượng', cell: blank }, // MISA catalog code
    { header: 'Tên đối tượng', maxLength: 128, cell: (r) => text(r.voucher.party?.name) },
    { header: 'Địa chỉ', maxLength: 255, cell: (r) => text(r.voucher.party?.address) },
    { header: 'Tài khoản nhận', cell: blank },
    { header: 'Tên NH nhận', cell: blank },
    { header: 'Người lĩnh tiền', maxLength: 255, cell: (r) => text(r.voucher.personName) },
    { header: 'Số CMND', cell: blank },
    { header: 'Ngày cấp CMND', cell: blank },
    { header: 'Nơi cấp CMND', cell: blank },
    { header: 'Nhân viên', cell: blank }, // MISA catalog code
    { header: 'Diễn giải', maxLength: 255, cell: (r) => text(r.line.memo || r.voucher.description) },
    { header: 'TK Nợ (*)', cell: (r) => text(cashLineDebitAccount(r.voucher, r.line)) },
    { header: 'TK Có (*)', cell: (r) => text(cashLineCreditAccount(r.voucher, r.line)) },
    { header: 'Số tiền', cell: (r) => fixed(r.line.amount) },
    { header: 'Mã đối tượng (Chi tiết)', cell: blank },
    { header: 'Khoản mục chi phí', cell: blank },
    { header: 'Đơn vị', cell: blank },
    { header: 'ĐT tập hợp chi phí', cell: blank },
    { header: 'Công trình', cell: blank },
    { header: 'Đơn đặt hàng', cell: blank },
    { header: 'Hợp đồng mua', cell: blank },
    { header: 'Hợp đồng bán', cell: blank },
    { header: 'Chi phí không hợp lý', cell: blank },
    { header: 'Mã thống kê', cell: blank },
    { header: 'Diễn giải (Thuế)', cell: blank },
    { header: 'TK thuế GTGT', cell: blank },
    { header: 'Tiền thuế GTGT', cell: blank },
    { header: '% thuế GTGT', cell: blank },
    { header: 'Tỷ lệ tính thuế (Thuế suất KHAC)', cell: blank },
    { header: 'Giá trị HHDV chưa thuế', cell: blank },
    { header: 'Mẫu số hóa đơn', cell: blank },
    { header: 'Ký hiệu hóa đơn', cell: blank },
    { header: 'Số hóa đơn', cell: blank },
    { header: 'Ngày hóa đơn', cell: blank },
    { header: 'Nhóm HHDV mua vào', cell: blank },
    { header: 'Mã NCC', cell: blank },
    { header: 'Tên NCC', cell: blank },
    { header: 'Mã số thuế NCC', cell: blank },
  ],
};

// ---------------------------------------------------------------------------------------------------------------
// Workbook

const TEXT_FORMAT = '@';
const DATE_FORMAT = 'dd/mm/yyyy';

function clip(value: string, maxLength: number | undefined): string {
  if (maxLength === undefined) return value;
  const chars = Array.from(value);
  return chars.length > maxLength ? chars.slice(0, maxLength).join('') : value;
}

function excelDate(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`not a date: ${value}`);
  // UTC midnight: ExcelJS turns it into a whole serial day, with no time zone shift.
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

/** One sheet named as MISA's template, its header row, then one row per voucher line. */
// brand: the product name users see (BRAND_NAME, #1045), as the file's creator.
// Written as a stream (#2121), like the journal: a voucher export holds up to 50,000 vouchers.
export function applyMisaCatalogToTemplate<Row>(
  template: MisaTemplate<Row>,
  catalog: MisaCatalogCodeIndex | undefined,
  resolvers: {
    party?: (row: Row) => { taxCode?: string | null; name?: string | null } | null | undefined;
    itemDescription?: (row: Row) => string | null | undefined;
    itemCodeHint?: (row: Row) => string | null | undefined;
    unit?: (row: Row) => string | null | undefined;
  },
): MisaTemplate<Row> {
  if (!catalog) return template;
  const PARTY_HEADERS = new Set(['Mã nhà cung cấp', 'Mã NCC', 'Mã khách hàng', 'Mã đối tượng']);
  const ITEM_HEADERS = new Set(['Mã hàng (*)', 'Mã dịch vụ (*)']);
  const UNIT_HEADERS = new Set(['ĐVT']);
  return {
    ...template,
    columns: template.columns.map((col) => {
      if (PARTY_HEADERS.has(col.header) && resolvers.party) {
        return {
          ...col,
          cell: (row: Row) => {
            const existing = col.cell(row);
            if (existing.kind !== 'blank') return existing;
            const mapped = resolveCatalogPartnerCode(catalog, resolvers.party?.(row));
            return mapped ? { kind: 'text', value: mapped } : existing;
          },
        };
      }
      if (ITEM_HEADERS.has(col.header) && (resolvers.itemDescription || resolvers.itemCodeHint)) {
        return {
          ...col,
          cell: (row: Row) => {
            const existing = col.cell(row);
            const allowOverride = existing.kind !== 'blank' && col.allowCatalogOverride?.(row) === true;
            if (existing.kind !== 'blank' && !allowOverride) return existing;
            const mapped = resolveCatalogItemCode(
              catalog,
              resolvers.itemDescription?.(row),
              allowOverride ? undefined : resolvers.itemCodeHint?.(row),
            );
            return mapped ? { kind: 'text', value: mapped } : existing;
          },
        };
      }
      if (UNIT_HEADERS.has(col.header) && resolvers.unit) {
        return {
          ...col,
          cell: (row: Row) => {
            const existing = col.cell(row);
            if (existing.kind !== 'blank') return existing;
            const mapped = resolveCatalogUnitCode(catalog, resolvers.unit?.(row));
            return mapped ? { kind: 'text', value: mapped } : existing;
          },
        };
      }
      return col;
    }),
  };
}

export function buildMisaWorkbook<Row>(template: MisaTemplate<Row>, rows: readonly Row[], brand = 'Ludy'): Promise<Uint8Array> {
  return streamWorkbook((workbook) => writeMisa(workbook, template, rows, brand));
}

async function writeMisa<Row>(workbook: StreamedWorkbook, template: MisaTemplate<Row>, rows: readonly Row[], brand: string): Promise<void> {
  workbook.creator = brand;
  workbook.lastModifiedBy = brand;
  const sheet = workbook.addWorksheet(template.sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });
  // Column widths come before the first row: a streamed row is written as soon as it is committed.
  template.columns.forEach((c, i) => {
    sheet.getColumn(i + 1).width = Math.min(Math.max(c.header.length + 2, 12), 40);
  });
  const header = sheet.addRow(template.columns.map((c) => c.header));
  header.font = { bold: true };
  header.commit();
  let written = 0;
  for (const row of rows) {
    const excelRow = sheet.addRow([]);
    template.columns.forEach((column, i) => {
      const value = column.cell(row);
      const cell = excelRow.getCell(i + 1);
      if (value.kind === 'text') {
        cell.value = textCell(clip(value.value, column.maxLength));
        cell.numFmt = TEXT_FORMAT;
      } else if (value.kind === 'date') {
        cell.value = excelDate(value.value);
        cell.numFmt = DATE_FORMAT;
      } else if (value.kind === 'decimal') {
        const number = decimalCell(value.value);
        cell.value = number.value;
        if (number.kind === 'number') {
          cell.numFmt = number.numFmt;
        } else {
          cell.numFmt = TEXT_FORMAT;
          cell.alignment = { horizontal: 'right' };
        }
      }
    });
    excelRow.commit();
    await pace(++written);
  }
  sheet.commit();
}
