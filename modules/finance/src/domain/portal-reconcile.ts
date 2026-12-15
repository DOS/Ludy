// Reconciling the tax portal's purchase-invoice list with what Ludy holds (issue #465). Pure functions: the portal
// rows of the period's imported lists on one side; on the other, the purchase documents Ludy recorded and the
// purchase proposals still waiting in the Inbox. Amounts are decimal strings, compared through decimal.js.
//
// An invoice is the same on both sides when the seller's tax code, the series (ký hiệu hóa đơn) and the number match,
// and the template (ký hiệu mẫu số) does not contradict them (either side may lack it: AI-read invoices often do). A
// Ludy invoice without a seller tax code matches on series and number when exactly one portal invoice has them.
// The amount is a check, not part of the key: a match with a different total (or VAT, or currency) is reported.
//
// The same function compares the sales list (#2141, the portal's "bán ra" export) with the org's recorded sales: the
// portal rows keep the seller that issued them (the org or one of its branches) and a recorded sale has no seller, so it
// meets a row on series and number, when exactly one portal invoice has them (the rule for an invoice without a tax
// code), and two branches' invoices of the same series and number are flagged rather than merged. "missing" is a sale
// the tax authority has that the books lack (output VAT understated), "amount_mismatch" a sale booked with another
// total or VAT. Nothing here writes to the books.
//
// Status on the portal (Trạng thái hóa đơn):
// - original, replacement, adjustment, adjusted, unknown: the invoice counts; missing from Ludy means "upload it".
//   An adjusted invoice still counts (the adjustment is a separate invoice).
// - replaced, cancelled: the invoice no longer counts. Missing from Ludy is right; present in Ludy means the books
//   hold an invoice the tax authority no longer accepts (reverse it, or reject the proposal).
//
// Late invoices (#478, #560): the portal lists an invoice by its invoice date, the VAT working counts a purchase in the
// period of its posting date. They differ for an invoice approved after its own month was locked and posted in a later
// open month. The match stays by invoice date (that is what the portal's list holds), and the reconciliation says where
// the VAT working declares it: in its own period the item is flagged declaredInLaterPeriod (with the posting date on
// the Ludy side), and in the period it was posted in it is reported as declared_late, so both periods agree with the
// VAT working instead of one of them silently disagreeing.
import {
  PORTAL_CHECK_RESULT_KINDS,
  PORTAL_DOC_CATEGORIES,
  PORTAL_INVOICE_CHANNELS,
  PORTAL_INVOICE_STATUSES,
  PORTAL_RECONCILE_WARNING_CODES,
  RECONCILE_DIFFERENCES,
  RECONCILE_OUTCOMES,
  THREE_WAY_BANK_MATCH_REASONS,
  THREE_WAY_OUTCOMES,
  THREE_WAY_SETTLEMENT_STATUSES,
  type PortalCategoryCounts,
  type PortalChannelCounts,
  type PortalCheckResultKind,
  type PortalDocCategory,
  type PortalInvoiceChannel,
  type PortalInvoiceStatus,
  type PortalListDirection,
  type PortalReconcileWarningCode,
  type PortalThreeWayVndTotals,
  type ReconcileDifference,
  type ReconcileOutcome,
  type ThreeWayBankMatch,
  type ThreeWayBankMatchReason,
  type ThreeWayOutcome,
  type ThreeWayReconcileItem,
  type ThreeWayReconcileSummary,
  type ThreeWaySettlementStatus,
} from '@ludy/kernel-contract';
import { Decimal, approxEqual, money, normalizeNumber, normalizeSeries, parseTaxCode, reducedRateApplies, type Money } from '@ludy/l10n-vn';
import { CURRENCY_MINOR_UNITS, canonical } from './money.ts';
import { foldVietnamese } from './portal-status.ts';

export {
  PORTAL_CHECK_RESULT_KINDS,
  PORTAL_DOC_CATEGORIES,
  PORTAL_INVOICE_CHANNELS,
  PORTAL_INVOICE_STATUSES,
  PORTAL_RECONCILE_WARNING_CODES,
  RECONCILE_DIFFERENCES,
  RECONCILE_OUTCOMES,
  THREE_WAY_BANK_MATCH_REASONS,
  THREE_WAY_OUTCOMES,
  THREE_WAY_SETTLEMENT_STATUSES,
  type PortalCategoryCounts,
  type PortalChannelCounts,
  type PortalCheckResultKind,
  type PortalDocCategory,
  type PortalInvoiceChannel,
  type PortalInvoiceStatus,
  type PortalReconcileWarningCode,
  type PortalThreeWayVndTotals,
  type ReconcileDifference,
  type ReconcileOutcome,
  type ThreeWayBankMatch,
  type ThreeWayBankMatchReason,
  type ThreeWayOutcome,
  type ThreeWayReconcileItem,
  type ThreeWayReconcileSummary,
  type ThreeWaySettlementStatus,
};

// Statuses after which the invoice no longer counts for the period.
const VOID_STATUSES: ReadonlySet<PortalInvoiceStatus> = new Set(['replaced', 'cancelled']);

export interface PortalRow {
  listId: string;
  rowNo: number;
  sellerTaxCode: string;
  sellerName: string;
  // The buyer on a sales list's row (null on a purchase row, and where the list has none).
  buyerTaxCode: string | null;
  buyerName: string | null;
  template: string | null;
  series: string;
  number: string;
  issueDate: string;
  currency: string;
  subtotal: Money | null;
  vatAmount: Money | null;
  total: Money | null;
  status: PortalInvoiceStatus;
  statusLabel: string | null;
  checkResult?: string | null;
}

export interface LudyInvoice {
  // document: recorded in the books; proposal: read from a file and waiting for approval in the Inbox.
  kind: 'document' | 'proposal';
  id: string;
  sellerTaxCode: string | null;
  sellerName: string;
  // The customer of a recorded sale (null on a purchase).
  buyerTaxCode: string | null;
  buyerName: string | null;
  template: string | null;
  series: string;
  number: string;
  issueDate: string;
  currency: string;
  vatAmount: Money;
  total: Money;
  sourceFileId: string | null;
  // A recorded document's posting date (its journal entry's date), which picks its VAT period; null for a proposal.
  postingDate: string | null;
  // True when a foreign-currency invoice lacks stored original foreign amounts (#963).
  foreignAmountsMissing?: boolean;
  // Optional accounting metadata used for deterministic A/B/C/D classification (#8834).
  accountCodes?: readonly string[];
  description?: string | null;
}

// The outcomes (RECONCILE_OUTCOMES, shared with the API contract):
// - matched: on both sides, amounts agree. in_inbox: the same, but Ludy's copy waits in the Inbox.
// - unvalued: a counting portal row with blank VAT and total that matches a booked document in Ludy with matching
//   currency, so amounts could not be compared and it is kept out of matched (#2157).
// - amount_mismatch: on both sides with a different total, VAT or currency.
// - missing: a counting invoice on the portal that Ludy lacks: upload its XML.
// - void_in_ludy: replaced or cancelled on the portal but held by Ludy (booked or waiting): reverse it or reject it.
// - void: replaced or cancelled on the portal and absent from Ludy, as it should be.
// - not_on_portal: in Ludy for the period but on none of the period's lists.
// - declared_late: a Ludy document dated before the period and posted in it (its month was locked), on none of the
//   period's lists: the VAT working declares it in this period, while the portal lists it in its own. Nothing to do.

export interface ReconcileItem {
  outcome: ReconcileOutcome;
  portal: PortalRow | null;
  ludy: LudyInvoice | null;
  differences: ReconcileDifference[];
  // Matched on series and number alone (the Ludy invoice has no seller tax code).
  withoutTaxCode: boolean;
  // A portal invoice dated outside the period it was imported for.
  outsidePeriod: boolean;
  // Further rows of the same invoice on the period's lists (the same list exported twice, or two overlapping lists).
  duplicateRows: number;
  // A second copy in Ludy of an invoice already matched to a portal row (not_on_portal only): reject or reverse it.
  duplicateInLudy: boolean;
  // The Ludy document is dated in (or before) the period but posted after it: the VAT working declares it in the
  // period of its posting date, not in this one.
  declaredInLaterPeriod: boolean;
  // Channel classified from CQT check_result or TT78 4th series character 'M' (#8833).
  channel: PortalInvoiceChannel;
  // CQT check_result classification; null for Ludy-only items not present on the portal (#8833).
  checkResultKind: PortalCheckResultKind | null;
  // Inline deterministic compliance warnings (#8833).
  warnings: PortalReconcileWarningCode[];
  // Deterministic A/B/C/D document category (#8834).
  docCategory: PortalDocCategory;
}

export interface PortalReconcileFilter {
  channel?: PortalInvoiceChannel | undefined;
  checkResultKind?: PortalCheckResultKind | undefined;
  docCategory?: PortalDocCategory | undefined;
}

export interface ReconcileSummary {
  portalInvoices: number;
  matched: number;
  unvaluedCount: number;
  inInbox: number;
  amountMismatch: number;
  missing: number;
  voidInLudy: number;
  void: number;
  notOnPortal: number;
  declaredLate: number;
  duplicateRows: number;
}

export interface Reconciliation {
  items: ReconcileItem[];
  summary: ReconcileSummary;
  threeWayVnd: PortalThreeWayVndTotals;
  channelCounts: PortalChannelCounts;
  categoryCounts: PortalCategoryCounts;
}

// Classifies an invoice into standard e-invoice vs POS cash register (máy tính tiền) and CQT checkResultKind (#8833).
// Checks both CQT check_result text and TT78 4th series letter 'M' (e.g. C26MAA or 1C26MAA).
export function classifyPortalChannel(input: {
  template: string | null;
  series: string;
  checkResult?: string | null;
}): { channel: PortalInvoiceChannel; checkResultKind: PortalCheckResultKind } {
  const { series } = invoiceSymbol(input.template, input.series);
  const foldedCheck = input.checkResult ? foldVietnamese(input.checkResult) : '';
  const isPosSeries = /^(?:[0-9])?[CK][0-9]{2}M[A-Z0-9]{2}$/.test(series);
  const isPosCheck = foldedCheck.includes('may tinh tien');
  if (isPosCheck || isPosSeries) {
    return { channel: 'pos_cash_register', checkResultKind: 'pos_coded' };
  }
  if (foldedCheck.includes('khong ma') || (!foldedCheck && /^(?:[0-9])?K[0-9]{2}[A-Z0-9]{3}$/.test(series))) {
    return { channel: 'einvoice', checkResultKind: 'uncoded_received' };
  }
  return { channel: 'einvoice', checkResultKind: 'coded' };
}

const EIGHT_PERCENT_MIN = money('0.0795');
const EIGHT_PERCENT_MAX = money('0.0805');

const TT78_SERIES_RE = /^(?:[0-9])?[CK][0-9]{2}[A-Z0-9]{3}$/;
const CUSTOMS_PREFIX_RE = /^(?:TKHQ|HQ[-/\s]|CUSTOMS)/;
const NSNN_PREFIX_RE = /^(?:NSNN|KBNN|GNT|BLT)(?:[-/\s0-9]|$)/;
const INTERNAL_VOUCHER_PREFIX_RE = /^(?:PC|PT|BC|BN|UNC|PKT|01\/TNDN|BK01|BF|BANKFEE)(?:[-/\s0-9]|$)/;

const CUSTOMS_TEXT_MARKERS = ['to khai hai quan', 'hai quan', 'customs', 'thue nhap khau'];
const NSNN_TEXT_MARKERS = [
  'kho bac nha nuoc',
  'ngan sach nha nuoc',
  'nsnn',
  'giay nop tien',
  'le phi mon bai',
  'bien lai thu thue',
  'bien lai thu phi',
  'cuc thue',
  'chi cuc thue',
  'tong cuc thue',
  'bao hiem xa hoi',
];
const INTERNAL_TEXT_MARKERS = [
  '01/tndn',
  'bang ke 01',
  'phi ngan hang',
  'phi chuyen khoan',
  'phi dich vu ngan hang',
  'bank fee',
  'phieu chi',
  'phieu thu',
  'chung tu noi bo',
  'khong co hoa don',
];

function includesAnyMarker(text: string, markers: readonly string[]): boolean {
  return text.length > 0 && markers.some((m) => text.includes(m));
}

// Deterministic A/B/C/D document categorization (#8834):
// - A: standard domestic e-invoices / POS invoices reconciled 3-way against CQT Portal.
// - B: state budget (NSNN) tax/fee receipts (333* treasury accounts without 511* sales revenue, or NSNN/KBNN/GNT receipts).
// - C: customs / foreign supplier documents (foreign currency, non-VN seller tax code, import 33312/3333, or customs declaration).
// - D: 01/TNDN / cash vouchers / bank fees / internal vouchers without VAT invoice.
export function classifyPortalDocCategory(portal: PortalRow | null, ludy: LudyInvoice | null): PortalDocCategory {
  if (portal !== null || ludy === null) return 'A';

  const accounts = (ludy.accountCodes ?? []).map((code) => code.trim().toUpperCase()).filter((code) => code.length > 0);
  const currency = ludy.currency.trim().toUpperCase();
  const sellerTaxCode = ludy.sellerTaxCode?.trim() ?? '';
  const series = normalizeSeries(ludy.series);
  const number = ludy.number.trim().toUpperCase();
  const foldedText = foldVietnamese(`${ludy.sellerName ?? ''} ${ludy.description ?? ''}`).trim();
  const vatZero = money(ludy.vatAmount).eq(0);
  const isTt78Series = TT78_SERIES_RE.test(series);
  const hasSalesRevenue = accounts.some((a) => a.startsWith('511'));

  // Category C: Customs / foreign supplier documents.
  const hasImportTaxAccount = accounts.some((a) => a.startsWith('33312') || a.startsWith('3333'));
  const hasNonVnSellerTaxCode = sellerTaxCode.length > 0 && parseTaxCode(sellerTaxCode) === null;
  const hasCustomsRef = CUSTOMS_PREFIX_RE.test(series) || CUSTOMS_PREFIX_RE.test(number);
  const hasCustomsText = (vatZero || !isTt78Series) && includesAnyMarker(foldedText, CUSTOMS_TEXT_MARKERS);
  if (currency !== 'VND' || hasNonVnSellerTaxCode || hasImportTaxAccount || hasCustomsRef || hasCustomsText) {
    return 'C';
  }

  // Category B: State budget (NSNN) tax/fee receipts.
  const hasNonVat333Account = accounts.some((a) => /^333[2456789]/.test(a));
  const hasVatTreasuryPayment = vatZero && !hasSalesRevenue && accounts.some((a) => a.startsWith('3331') && !a.startsWith('33312'));
  const hasNsnnRef = NSNN_PREFIX_RE.test(series) || NSNN_PREFIX_RE.test(number);
  const hasNsnnText = (vatZero || !isTt78Series) && includesAnyMarker(foldedText, NSNN_TEXT_MARKERS);
  if (hasNonVat333Account || hasVatTreasuryPayment || hasNsnnRef || hasNsnnText) {
    return 'B';
  }

  // Category D: 01/TNDN / cash vouchers / bank fees / internal vouchers without VAT invoice.
  const isNoInvoicePurchase = number.length === 0 && vatZero;
  const hasNoInvoiceSymbol = series.length === 0 && number.length === 0;
  const hasInternalVoucherRef = vatZero && !isTt78Series && (INTERNAL_VOUCHER_PREFIX_RE.test(series) || INTERNAL_VOUCHER_PREFIX_RE.test(number));
  const hasInternalText = vatZero && !isTt78Series && includesAnyMarker(foldedText, INTERNAL_TEXT_MARKERS);
  if (isNoInvoicePurchase || hasNoInvoiceSymbol || hasInternalVoucherRef || hasInternalText) {
    return 'D';
  }

  return 'A';
}

export function computeCategoryCounts(items: readonly ReconcileItem[]): PortalCategoryCounts {
  const counts: PortalCategoryCounts = { A: 0, B: 0, C: 0, D: 0 };
  for (const item of items) {
    counts[item.docCategory] += 1;
  }
  return counts;
}

// Deterministic inline compliance warnings on a reconciled item (#8833):
// - seller_mst_checksum: 10-digit enterprise or 13-digit branch seller MST fails VN mod-11 check digit (12-digit CCCD is exempt).
// - vat_8_outside_window: effective 8% VAT rate on an issue date outside Vietnam's reduced-rate windows (REDUCED_RATE_PERIODS).
export function detectReconcileWarnings(
  portal: PortalRow | null,
  ludy: LudyInvoice | null,
  docCategory: PortalDocCategory = 'A',
): PortalReconcileWarningCode[] {
  const warnings: PortalReconcileWarningCode[] = [];
  const sellerTaxCode = portal?.sellerTaxCode ?? ludy?.sellerTaxCode ?? null;
  if (sellerTaxCode && (portal !== null || docCategory === 'A')) {
    const parsed = parseTaxCode(sellerTaxCode);
    if (!parsed || parsed.checksumValid === false) {
      warnings.push('seller_mst_checksum');
    }
  }
  const issueDate = portal?.issueDate ?? ludy?.issueDate ?? null;
  let sub: ReturnType<typeof money> | null = null;
  let vat: ReturnType<typeof money> | null = null;
  if (portal && portal.vatAmount !== null) {
    vat = money(portal.vatAmount);
    if (portal.subtotal !== null) sub = money(portal.subtotal);
    else if (portal.total !== null) sub = money(portal.total).minus(vat);
  } else if (ludy) {
    vat = money(ludy.vatAmount);
    sub = money(ludy.total).minus(vat);
  }
  if (issueDate && sub && vat && sub.gt(0) && vat.gt(0)) {
    const ratio = vat.div(sub);
    if (ratio.gte(EIGHT_PERCENT_MIN) && ratio.lte(EIGHT_PERCENT_MAX) && !reducedRateApplies(issueDate)) {
      warnings.push('vat_8_outside_window');
    }
  }
  return warnings;
}

// Deterministic 3-way VND totals and variances via decimal.js (#8833):
// - portal: non-void CQT portal rows in VND with a non-null total.
// - files: Ludy VND Inbox proposals + booked documents that have a source file (sourceFileId !== null).
// - books: Ludy VND posted documents (kind === 'document').
export function computeThreeWayVndTotals(items: readonly ReconcileItem[]): PortalThreeWayVndTotals {
  let portalTotal = money(0);
  let portalVat = money(0);
  let filesTotal = money(0);
  let filesVat = money(0);
  let booksTotal = money(0);
  let booksVat = money(0);
  let portalCount = 0;
  let filesCount = 0;
  let booksCount = 0;
  let excludedForeignCount = 0;

  for (const item of items) {
    const portalForeign = item.portal !== null && item.portal.currency !== 'VND';
    const ludyForeign = item.ludy !== null && item.ludy.currency !== 'VND';
    if (portalForeign || ludyForeign) {
      excludedForeignCount += 1;
    }
    if (item.portal !== null && !VOID_STATUSES.has(item.portal.status) && item.portal.currency === 'VND' && item.portal.total !== null) {
      portalTotal = portalTotal.plus(money(item.portal.total));
      if (item.portal.vatAmount !== null) portalVat = portalVat.plus(money(item.portal.vatAmount));
      portalCount += 1;
    }
    if (item.ludy !== null && item.ludy.currency === 'VND') {
      const ludyTotalDec = money(item.ludy.total);
      const ludyVatDec = money(item.ludy.vatAmount);
      if (item.ludy.kind === 'proposal' || item.ludy.sourceFileId !== null) {
        filesTotal = filesTotal.plus(ludyTotalDec);
        filesVat = filesVat.plus(ludyVatDec);
        filesCount += 1;
      }
      if (item.ludy.kind === 'document') {
        booksTotal = booksTotal.plus(ludyTotalDec);
        booksVat = booksVat.plus(ludyVatDec);
        booksCount += 1;
      }
    }
  }

  return {
    portalTotalVnd: canonical(portalTotal),
    portalVatVnd: canonical(portalVat),
    filesTotalVnd: canonical(filesTotal),
    filesVatVnd: canonical(filesVat),
    booksTotalVnd: canonical(booksTotal),
    booksVatVnd: canonical(booksVat),
    portalMinusFilesVnd: canonical(portalTotal.minus(filesTotal)),
    portalMinusBooksVnd: canonical(portalTotal.minus(booksTotal)),
    filesMinusBooksVnd: canonical(filesTotal.minus(booksTotal)),
    portalCount,
    filesCount,
    booksCount,
    excludedForeignCount,
  };
}

export function computeChannelCounts(items: readonly ReconcileItem[]): PortalChannelCounts {
  let einvoice = 0;
  let posCashRegister = 0;
  let coded = 0;
  let uncodedReceived = 0;
  let posCoded = 0;
  for (const item of items) {
    if (item.channel === 'pos_cash_register') posCashRegister += 1;
    else einvoice += 1;
    if (item.checkResultKind === 'coded') coded += 1;
    else if (item.checkResultKind === 'uncoded_received') uncodedReceived += 1;
    else if (item.checkResultKind === 'pos_coded') posCoded += 1;
  }
  return {
    all: items.length,
    einvoice,
    posCashRegister,
    coded,
    uncodedReceived,
    posCoded,
  };
}

// "1C26TAA" with template 1 (or none) is template 1, series C26TAA: some sellers write the template into the series.
// A seven-character series starting with a digit is split that way; anything else stays as written.
export function invoiceSymbol(template: string | null, series: string): { template: string | null; series: string } {
  const s = normalizeSeries(series);
  const t = template === null ? null : template.trim().toUpperCase().replace(/\s+/g, '') || null;
  const split = /^([0-9])([CK][0-9]{2}[A-Z]{3})$/.exec(s);
  if (split?.[1] && split[2] && (t === null || t === split[1])) return { template: split[1], series: split[2] };
  return { template: t, series: s };
}

const keyOf = (taxCode: string, series: string, number: string) => `${taxCode}|${series}|${normalizeNumber(number)}`;
const looseKeyOf = (series: string, number: string) => `${series}|${normalizeNumber(number)}`;

const templatesAgree = (a: string | null, b: string | null) => a === null || b === null || a === b;

function currencyTolerance(currency: string): string {
  const units = CURRENCY_MINOR_UNITS[currency.toUpperCase()];
  if (units === undefined) return '0.01';
  return units === 0 ? '1' : new Decimal(10).pow(-units).toFixed();
}

function differences(portal: PortalRow, ludy: LudyInvoice): ReconcileDifference[] {
  const out: ReconcileDifference[] = [];
  if (portal.currency !== ludy.currency || ludy.foreignAmountsMissing) {
    out.push('currency');
    // Do not compare raw numbers across different currencies or compare VND book figures against foreign portal numbers.
    return out;
  }
  const tolerance = currencyTolerance(ludy.currency);
  // Invoices round per line; one minor unit (1 dong for VND, 0.01 for USD) either way is the same amount.
  if (portal.total !== null && !approxEqual(portal.total, ludy.total, tolerance)) out.push('total');
  if (portal.vatAmount !== null && !approxEqual(portal.vatAmount, ludy.vatAmount, tolerance)) out.push('vat');
  return out;
}

const RANK: Record<ReconcileOutcome, number> = {
  missing: 0,
  void_in_ludy: 1,
  amount_mismatch: 2,
  not_on_portal: 3,
  in_inbox: 4,
  unvalued: 5,
  matched: 6,
  declared_late: 7,
  void: 8,
};

const MIN_CALENDAR_DATE = '0001-01-01';
const MAX_CALENDAR_DATE = '9999-12-31';

export function shiftCalendarDate(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  if (!Number.isFinite(ms)) return days < 0 ? MIN_CALENDAR_DATE : MAX_CALENDAR_DATE;
  const minMs = Date.parse(`${MIN_CALENDAR_DATE}T00:00:00Z`);
  const maxMs = Date.parse(`${MAX_CALENDAR_DATE}T00:00:00Z`);
  if (ms <= minMs) return MIN_CALENDAR_DATE;
  if (ms >= maxMs) return MAX_CALENDAR_DATE;
  return new Date(ms).toISOString().slice(0, 10);
}

export interface DateWindow {
  from: string;
  to: string;
}

// Disjoint [date - 31d, date + 31d] windows covering the period and every out-of-period portal row, so one old
// outlier row never widens lookup across years of unrelated invoices (#2157).
export function portalLookupWindows(rows: readonly Pick<PortalRow, 'issueDate'>[], period: DateWindow): DateWindow[] {
  const raw: DateWindow[] = [{ from: shiftCalendarDate(period.from, -31), to: shiftCalendarDate(period.to, 31) }];
  for (const row of rows) {
    if (row.issueDate >= period.from && row.issueDate <= period.to) continue;
    raw.push({ from: shiftCalendarDate(row.issueDate, -31), to: shiftCalendarDate(row.issueDate, 31) });
  }
  raw.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  const merged: DateWindow[] = [];
  for (const win of raw) {
    const prev = merged.at(-1);
    if (prev && win.from <= shiftCalendarDate(prev.to, 1)) {
      if (win.to > prev.to) prev.to = win.to;
    } else {
      merged.push({ from: win.from, to: win.to });
    }
  }
  return merged;
}

// Posted after the period: a document dated up to the end of the period whose entry is dated after it.
function declaredLater(ludy: LudyInvoice | null, period: { from: string; to: string }): boolean {
  return ludy !== null && ludy.postingDate !== null && ludy.issueDate <= period.to && ludy.postingDate > period.to;
}

// Dated before the period and posted in it: the VAT working declares it in this period (declared_late there).
function declaredHere(ludy: LudyInvoice, period: { from: string; to: string }): boolean {
  return ludy.postingDate !== null && ludy.issueDate < period.from && ludy.postingDate >= period.from && ludy.postingDate <= period.to;
}

// rows: every row of the period's done, not removed lists. ludy: the org's purchase documents (not voided) and
// pending purchase proposals; those dated in [from, to] that match nothing are reported as not on the portal, and
// documents dated before it but posted in it that match nothing as declared late.
export function reconcilePortalList(
  rows: readonly PortalRow[],
  ludy: readonly LudyInvoice[],
  period: { from: string; to: string },
  filter?: PortalReconcileFilter,
): Reconciliation {
  // Ludy's side by key. A document is preferred over a proposal for the same invoice (a pending duplicate of a booked
  // invoice is not a second invoice).
  const normalizedLudy = ludy.map((c) => ({ invoice: c, ...invoiceSymbol(c.template, c.series) }));
  const byKey = new Map<string, typeof normalizedLudy>();
  const byLooseKey = new Map<string, typeof normalizedLudy>();
  for (const entry of normalizedLudy) {
    const taxCode = entry.invoice.sellerTaxCode;
    const map = taxCode ? byKey : byLooseKey;
    const key = taxCode ? keyOf(taxCode, entry.series, entry.invoice.number) : looseKeyOf(entry.series, entry.invoice.number);
    map.set(key, [...(map.get(key) ?? []), entry]);
  }
  const used = new Set<LudyInvoice>();
  // Ludy invoices that repeat one already matched to a portal row.
  const duplicates = new Set<LudyInvoice>();

  // The portal's side, one invoice per key and template; later rows of the same invoice count as duplicates. When the
  // same invoice appears with different statuses (two lists exported at different times), the later list's row wins
  // only if it voids the invoice: once replaced or cancelled, an invoice stays so.
  // Rows are the same invoice by the same rule as a match: key, and templates that do not contradict (a row without a
  // template joins the invoice its key names; a template seen later fills one that was missing).
  // Per key, the invoices by template and the one without a template (there is at most one: it is only created first,
  // and the first templated row fills it), so each row finds its invoice in constant time.
  type PortalInvoice = { row: PortalRow; template: string | null; series: string; duplicates: number };
  const groups = new Map<string, { first: PortalInvoice; byTemplate: Map<string, PortalInvoice>; untemplated: PortalInvoice | null }>();
  const invoices: PortalInvoice[] = [];
  for (const row of rows) {
    const symbol = invoiceSymbol(row.template, row.series);
    const key = keyOf(row.sellerTaxCode, symbol.series, row.number);
    const group = groups.get(key);
    let seen: PortalInvoice | null = null;
    if (group) {
      if (symbol.template === null) {
        seen = group.first;
      } else {
        seen = group.byTemplate.get(symbol.template) ?? group.untemplated;
        if (seen && seen === group.untemplated) {
          seen.template = symbol.template;
          group.byTemplate.set(symbol.template, seen);
          group.untemplated = null;
        }
      }
    }
    if (!seen) {
      const created: PortalInvoice = { row, ...symbol, duplicates: 0 };
      invoices.push(created);
      if (!group) {
        groups.set(key, {
          first: created,
          byTemplate: new Map(created.template === null ? [] : [[created.template, created]]),
          untemplated: created.template === null ? created : null,
        });
      } else if (created.template !== null) {
        group.byTemplate.set(created.template, created);
      }
      continue;
    }
    seen.duplicates += 1;
    if (VOID_STATUSES.has(row.status) && !VOID_STATUSES.has(seen.row.status)) seen.row = row;
  }
  // How many portal invoices share a series and number, for the match without a tax code.
  const looseCount = new Map<string, number>();
  for (const p of invoices) looseCount.set(looseKeyOf(p.series, p.row.number), (looseCount.get(looseKeyOf(p.series, p.row.number)) ?? 0) + 1);

  const items: ReconcileItem[] = [];
  for (const p of invoices) {
    const { row } = p;
    const exact = (byKey.get(keyOf(row.sellerTaxCode, p.series, row.number)) ?? []).filter((c) => !used.has(c.invoice) && templatesAgree(c.template, p.template));
    const looseKey = looseKeyOf(p.series, row.number);
    const loose =
      exact.length === 0 && looseCount.get(looseKey) === 1
        ? (byLooseKey.get(looseKey) ?? []).filter((c) => !used.has(c.invoice) && templatesAgree(c.template, p.template))
        : [];
    const candidates = exact.length > 0 ? exact : loose;
    // One Ludy invoice answers the portal row, a recorded document before a proposal. Any other candidate is a second
    // copy of the same invoice in Ludy (a pending proposal of a booked invoice, or the invoice booked twice): it is not
    // used here, so it is reported below as not on the portal and marked as a duplicate.
    const match = candidates.find((c) => c.invoice.kind === 'document') ?? candidates[0];
    const ludy = match?.invoice ?? null;
    if (ludy) used.add(ludy);
    for (const c of candidates) if (c.invoice !== ludy) duplicates.add(c.invoice);
    const voided = VOID_STATUSES.has(row.status);
    const diffs = ludy && !voided ? differences(row, ludy) : [];
    const unvalued = row.vatAmount === null && row.total === null;
    const outcome: ReconcileOutcome = voided
      ? ludy
        ? 'void_in_ludy'
        : 'void'
      : !ludy
        ? 'missing'
        : diffs.length > 0
          ? 'amount_mismatch'
          : ludy.kind === 'proposal'
            ? 'in_inbox'
            : unvalued
              ? 'unvalued'
              : 'matched';
    const classified = classifyPortalChannel({ template: row.template, series: row.series, checkResult: row.checkResult ?? null });
    items.push({
      outcome,
      portal: row,
      ludy,
      differences: diffs,
      withoutTaxCode: ludy !== null && exact.length === 0,
      outsidePeriod: row.issueDate < period.from || row.issueDate > period.to,
      duplicateRows: p.duplicates,
      duplicateInLudy: false,
      declaredInLaterPeriod: declaredLater(ludy, period),
      channel: classified.channel,
      checkResultKind: classified.checkResultKind,
      warnings: detectReconcileWarnings(row, ludy, 'A'),
      docCategory: 'A',
    });
  }

  for (const { invoice } of normalizedLudy) {
    const duplicate = duplicates.has(invoice);
    const outside = invoice.issueDate < period.from || invoice.issueDate > period.to;
    // Declared in this period though dated before it (posted late): reported, so the period agrees with the VAT working.
    const late = !duplicate && declaredHere(invoice, period);
    // A duplicate is reported whatever its date: the portal row it repeats may be outside the period.
    if (used.has(invoice) || (!duplicate && !late && outside)) continue;
    used.add(invoice);
    const ludyClassified = classifyPortalChannel({ template: invoice.template, series: invoice.series, checkResult: null });
    const docCategory: PortalDocCategory = duplicate ? 'A' : classifyPortalDocCategory(null, invoice);
    // Noise suppression (#8834): B/C/D non-invoice documents reconcile 2-way (Files vs Books) and NEVER inflate CQT not_on_portal.
    const outcome: ReconcileOutcome = late
      ? 'declared_late'
      : docCategory === 'A'
        ? 'not_on_portal'
        : invoice.kind === 'proposal'
          ? 'in_inbox'
          : 'matched';
    items.push({
      outcome,
      portal: null,
      ludy: invoice,
      differences: [],
      withoutTaxCode: false,
      outsidePeriod: outside,
      duplicateRows: 0,
      duplicateInLudy: duplicate,
      declaredInLaterPeriod: declaredLater(invoice, period),
      channel: ludyClassified.channel,
      checkResultKind: null,
      warnings: detectReconcileWarnings(null, invoice, docCategory),
      docCategory,
    });
  }

  items.sort((a, b) => {
    const rank = RANK[a.outcome] - RANK[b.outcome];
    if (rank !== 0) return rank;
    const da = a.portal?.issueDate ?? a.ludy?.issueDate ?? '';
    const db = b.portal?.issueDate ?? b.ludy?.issueDate ?? '';
    return da < db ? -1 : da > db ? 1 : 0;
  });

  const channelCounts = computeChannelCounts(items);
  const categoryCounts = computeCategoryCounts(items);
  const hasFilter = Boolean(filter?.channel || filter?.checkResultKind || filter?.docCategory);
  const filteredItems = hasFilter
    ? items.filter(
        (i) =>
          (!filter?.channel || i.channel === filter.channel) &&
          (!filter?.checkResultKind || i.checkResultKind === filter.checkResultKind) &&
          (!filter?.docCategory || i.docCategory === filter.docCategory),
      )
    : items;

  const count = (outcome: ReconcileOutcome) => filteredItems.filter((i) => i.outcome === outcome).length;
  const portalInvoicesCount = hasFilter ? filteredItems.filter((i) => i.portal !== null).length : invoices.length;
  const duplicateRowsCount = hasFilter
    ? filteredItems.reduce((sum, i) => sum + i.duplicateRows, 0)
    : invoices.reduce((sum, p) => sum + p.duplicates, 0);

  return {
    items: filteredItems,
    summary: {
      portalInvoices: portalInvoicesCount,
      matched: filteredItems.filter((i) => i.outcome === 'matched' && i.portal !== null).length,
      unvaluedCount: count('unvalued'),
      inInbox: count('in_inbox'),
      amountMismatch: count('amount_mismatch'),
      missing: count('missing'),
      voidInLudy: count('void_in_ludy'),
      void: count('void'),
      notOnPortal: count('not_on_portal'),
      declaredLate: count('declared_late'),
      duplicateRows: duplicateRowsCount,
    },
    threeWayVnd: computeThreeWayVndTotals(filteredItems),
    channelCounts,
    categoryCounts,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Deterministic 3-way reconciliation: GDT CQT portal <-> Ludy books <-> Bank statement lines (Wave 66d, #7956)
// ---------------------------------------------------------------------------------------------------------------------

export interface ThreeWayBankLine {
  id: string;
  bankAccount: string;
  valueDate: string;
  description: string;
  // Signed decimal string as stored in ludy_finance.bank_line: negative for money out (purchase), positive for money in (sale).
  amount: Money;
  reference: string | null;
  linkedVoucherId: string | null;
  linkedPartyTaxCode: string | null;
}

export interface ThreeWayReconcileOptions {
  direction?: PortalListDirection;
  graceDays?: number;
}

export interface ThreeWayReconciliation {
  items: ThreeWayReconcileItem[];
  summary: ThreeWayReconcileSummary;
}

const THREE_WAY_RANK: Record<ThreeWayOutcome, number> = {
  amount_mismatch: 0,
  missing_in_books: 1,
  missing_in_cqt: 2,
  unpaid_or_unmatched_bank: 3,
  matched_3way: 4,
};

const COMPANY_STOP_WORDS = new Set([
  'cong',
  'ty',
  'tnhh',
  'co',
  'phan',
  'mtv',
  'tm',
  'dv',
  'thuong',
  'mai',
  'dich',
  'vu',
  'sx',
  'xnk',
  'viet',
  'nam',
  'chi',
  'nhanh',
  'doanh',
  'nghiep',
  'tu',
  'nhan',
]);

function isAsciiAlnum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

// Standalone token search without compiling dynamic regular expressions from untrusted text.
function containsStandaloneToken(haystackUpper: string, tokenUpper: string): boolean {
  if (!tokenUpper) return false;
  let from = 0;
  while (from <= haystackUpper.length - tokenUpper.length) {
    const idx = haystackUpper.indexOf(tokenUpper, from);
    if (idx === -1) return false;
    const before = idx > 0 ? haystackUpper[idx - 1] : undefined;
    const after = idx + tokenUpper.length < haystackUpper.length ? haystackUpper[idx + tokenUpper.length] : undefined;
    if (!isAsciiAlnum(before) && !isAsciiAlnum(after)) return true;
    from = idx + 1;
  }
  return false;
}

function containsInvoiceReference(memoUpper: string, series: string, rawNumber: string): boolean {
  const s = normalizeSeries(series);
  const raw = rawNumber.trim().toUpperCase();
  const norm = normalizeNumber(rawNumber).toUpperCase();
  if (s && raw) {
    if (memoUpper.includes(`${s}${raw}`) || memoUpper.includes(`${s}-${raw}`) || memoUpper.includes(`${s} ${raw}`)) return true;
  }
  if (s && norm && norm !== raw) {
    if (memoUpper.includes(`${s}${norm}`) || memoUpper.includes(`${s}-${norm}`) || memoUpper.includes(`${s} ${norm}`)) return true;
  }
  if (raw.length >= 3 && containsStandaloneToken(memoUpper, raw)) return true;
  if (norm.length >= 3 && norm !== raw && containsStandaloneToken(memoUpper, norm)) return true;
  return false;
}

function distinctiveNameWords(name: string | null): string[] {
  if (!name) return [];
  const folded = foldVietnamese(name);
  const words = folded
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !COMPANY_STOP_WORDS.has(w));
  return [...new Set(words)];
}

function itemCounterparty(item: ReconcileItem, direction: PortalListDirection): { taxCode: string | null; name: string | null } {
  if (direction === 'sale') {
    return {
      taxCode: item.portal?.buyerTaxCode ?? item.ludy?.buyerTaxCode ?? null,
      name: item.portal?.buyerName ?? item.ludy?.buyerName ?? null,
    };
  }
  return {
    taxCode: item.portal?.sellerTaxCode ?? item.ludy?.sellerTaxCode ?? null,
    name: item.portal?.sellerName ?? item.ludy?.sellerName ?? null,
  };
}

function itemInvoiceRef(item: ReconcileItem): { series: string; number: string; issueDate: string } {
  if (item.portal) {
    return { series: item.portal.series, number: item.portal.number, issueDate: item.portal.issueDate };
  }
  return {
    series: item.ludy?.series ?? '',
    number: item.ludy?.number ?? '',
    issueDate: item.ludy?.issueDate ?? '',
  };
}

export function reconcilePortalThreeWay(
  rows: readonly PortalRow[],
  ludy: readonly LudyInvoice[],
  bankLines: readonly ThreeWayBankLine[],
  period: { from: string; to: string },
  options: ThreeWayReconcileOptions = {},
): ThreeWayReconciliation {
  const direction: PortalListDirection = options.direction ?? 'purchase';
  const graceDays = options.graceDays ?? 15;
  const twoWay = reconcilePortalList(rows, ludy, period);
  const windowFrom = shiftCalendarDate(period.from, -graceDays);
  const windowTo = shiftCalendarDate(period.to, graceDays);

  // Filter bank lines to the settlement window and matching cash-flow direction:
  // purchases are paid by outgoing bank lines (amount < 0); sales are collected by incoming bank lines (amount > 0).
  const eligibleBank = bankLines
    .flatMap((line) => {
      if (line.valueDate < windowFrom || line.valueDate > windowTo) return [];
      const amt = new Decimal(line.amount);
      if (direction === 'purchase' && !amt.lt(0)) return [];
      if (direction === 'sale' && !amt.gt(0)) return [];
      const absAmount = amt.abs();
      const memoText = `${line.description} ${line.reference ?? ''}`;
      return [
        {
          line,
          absAmount,
          absAmountStr: absAmount.toFixed(),
          memoUpper: foldVietnamese(memoText).toUpperCase(),
        },
      ];
    })
    .sort((a, b) => (a.line.valueDate < b.line.valueDate ? -1 : a.line.valueDate > b.line.valueDate ? 1 : a.line.id < b.line.id ? -1 : a.line.id > b.line.id ? 1 : 0));

  const consumedBank = new Set<string>();
  const matchesByItem = new Map<ReconcileItem, ThreeWayBankMatch[]>();
  const addMatch = (item: ReconcileItem, entry: (typeof eligibleBank)[number], reason: ThreeWayBankMatchReason) => {
    consumedBank.add(entry.line.id);
    const list = matchesByItem.get(item) ?? [];
    list.push({
      bankLineId: entry.line.id,
      bankAccount: entry.line.bankAccount,
      valueDate: entry.line.valueDate,
      amount: entry.absAmountStr,
      description: entry.line.description,
      reference: entry.line.reference,
      linkedVoucherId: entry.line.linkedVoucherId,
      reason,
    });
    matchesByItem.set(item, list);
  };

  // Pass 1: Explicit invoice number reference in bank memo or reference (supports 1-to-many partial settlements).
  for (const item of twoWay.items) {
    const ref = itemInvoiceRef(item);
    const party = itemCounterparty(item, direction);
    for (const entry of eligibleBank) {
      if (consumedBank.has(entry.line.id)) continue;
      if (party.taxCode && entry.line.linkedPartyTaxCode && entry.line.linkedPartyTaxCode !== party.taxCode) continue;
      if (containsInvoiceReference(entry.memoUpper, ref.series, ref.number)) {
        addMatch(item, entry, 'invoice_number');
      }
    }
  }

  // Pass 2: Exact amount + counterparty tax code (via linked cash voucher party or tax code in bank memo).
  for (const item of twoWay.items) {
    if ((matchesByItem.get(item)?.length ?? 0) > 0) continue;
    const expected = item.ludy?.total ?? item.portal?.total ?? null;
    if (expected === null) continue;
    const party = itemCounterparty(item, direction);
    if (!party.taxCode) continue;
    const currency = item.ludy?.currency ?? item.portal?.currency ?? 'VND';
    const tolerance = currencyTolerance(currency);
    const taxUpper = party.taxCode.toUpperCase();
    for (const entry of eligibleBank) {
      if (consumedBank.has(entry.line.id)) continue;
      if (!approxEqual(entry.absAmount, expected, tolerance)) continue;
      const taxMatch = entry.line.linkedPartyTaxCode === party.taxCode || containsStandaloneToken(entry.memoUpper, taxUpper);
      if (taxMatch) {
        addMatch(item, entry, 'tax_code_amount');
        break;
      }
    }
  }

  // Pass 3: Exact amount + distinctive counterparty name token in bank memo.
  for (const item of twoWay.items) {
    if ((matchesByItem.get(item)?.length ?? 0) > 0) continue;
    const expected = item.ludy?.total ?? item.portal?.total ?? null;
    if (expected === null) continue;
    const party = itemCounterparty(item, direction);
    const words = distinctiveNameWords(party.name);
    if (words.length === 0) continue;
    const currency = item.ludy?.currency ?? item.portal?.currency ?? 'VND';
    const tolerance = currencyTolerance(currency);
    for (const entry of eligibleBank) {
      if (consumedBank.has(entry.line.id)) continue;
      if (!approxEqual(entry.absAmount, expected, tolerance)) continue;
      if (words.some((w) => containsStandaloneToken(entry.memoUpper, w.toUpperCase()))) {
        addMatch(item, entry, 'counterparty_amount');
        break;
      }
    }
  }

  const outItems: ThreeWayReconcileItem[] = [];
  let totalCqt = new Decimal(0);
  let totalBooks = new Decimal(0);
  let totalBankMatched = new Decimal(0);

  for (const item of twoWay.items) {
    const bankMatches = matchesByItem.get(item) ?? [];
    // A voided CQT invoice that is neither in Ludy nor paid on bank is clean and omitted from active exceptions.
    if (item.outcome === 'void' && bankMatches.length === 0) continue;

    const currency = item.ludy?.currency ?? item.portal?.currency ?? 'VND';
    const tolerance = currencyTolerance(currency);
    const cqtAmount = item.portal?.total ?? null;
    const booksAmount = item.ludy?.total ?? null;
    const expectedAmount = booksAmount ?? cqtAmount;

    let bankSum = new Decimal(0);
    for (const m of bankMatches) bankSum = bankSum.plus(new Decimal(m.amount));

    const bankRemaining = expectedAmount === null ? null : new Decimal(expectedAmount).minus(bankSum).toFixed();
    const expectedDec = expectedAmount === null ? null : new Decimal(expectedAmount);
    const tolDec = new Decimal(tolerance);

    let settlementStatus: ThreeWaySettlementStatus;
    let bankOverpaid = false;
    if (bankMatches.length === 0) {
      settlementStatus = 'unpaid';
    } else if (expectedDec === null) {
      settlementStatus = 'paid';
    } else if (approxEqual(bankSum, expectedDec, tolerance)) {
      settlementStatus = 'paid';
    } else if (bankSum.gt(expectedDec.plus(tolDec))) {
      settlementStatus = 'paid';
      bankOverpaid = true;
    } else {
      settlementStatus = 'partial';
    }

    let outcome: ThreeWayOutcome;
    if (item.outcome === 'void') {
      // Voided on CQT yet paid on bank statement: flag as amount_mismatch for immediate review.
      outcome = 'amount_mismatch';
    } else if (item.outcome === 'missing') {
      outcome = 'missing_in_books';
    } else if (item.outcome === 'not_on_portal' || item.outcome === 'declared_late') {
      outcome = 'missing_in_cqt';
    } else if (item.outcome === 'amount_mismatch' || item.outcome === 'void_in_ludy' || bankOverpaid) {
      outcome = 'amount_mismatch';
    } else if (item.outcome === 'matched' && settlementStatus === 'paid') {
      outcome = 'matched_3way';
    } else {
      outcome = 'unpaid_or_unmatched_bank';
    }

    if (cqtAmount !== null) totalCqt = totalCqt.plus(new Decimal(cqtAmount));
    if (booksAmount !== null) totalBooks = totalBooks.plus(new Decimal(booksAmount));
    totalBankMatched = totalBankMatched.plus(bankSum);

    outItems.push({
      outcome,
      twoWayOutcome: item.outcome,
      settlementStatus,
      portal: item.portal,
      ludy: item.ludy,
      bankMatches,
      currency,
      cqtAmount,
      booksAmount,
      bankAmount: bankSum.toFixed(),
      bankRemainingAmount: bankRemaining,
      differences: item.differences,
    });
  }

  outItems.sort((a, b) => {
    const rank = THREE_WAY_RANK[a.outcome] - THREE_WAY_RANK[b.outcome];
    if (rank !== 0) return rank;
    const da = a.portal?.issueDate ?? a.ludy?.issueDate ?? '';
    const db = b.portal?.issueDate ?? b.ludy?.issueDate ?? '';
    if (da !== db) return da < db ? -1 : 1;
    const na = a.portal?.number ?? a.ludy?.number ?? '';
    const nb = b.portal?.number ?? b.ludy?.number ?? '';
    return na < nb ? -1 : na > nb ? 1 : 0;
  });

  const count = (o: ThreeWayOutcome) => outItems.filter((i) => i.outcome === o).length;
  return {
    items: outItems,
    summary: {
      totalItems: outItems.length,
      matched3way: count('matched_3way'),
      missingInBooks: count('missing_in_books'),
      missingInCqt: count('missing_in_cqt'),
      amountMismatch: count('amount_mismatch'),
      unpaidOrUnmatchedBank: count('unpaid_or_unmatched_bank'),
      unmatchedBankLines: eligibleBank.length - consumedBank.size,
      totalCqtAmount: totalCqt.toFixed(),
      totalBooksAmount: totalBooks.toFixed(),
      totalBankMatchedAmount: totalBankMatched.toFixed(),
    },
  };
}
