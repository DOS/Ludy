// Reconciling the tax portal's purchase list with Ludy's purchases (#465): the match key, template and series
// variants, the fallback without a tax code, amounts as a check, cancelled and replaced invoices, duplicates, period
// scoping; the portal status words; and the worker's second check of the sandbox's answer.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { PORTAL_LIST_SKIP_REASONS as EXTRACT_SKIP_REASONS, type ExtractedPortalList } from '@ludy/extract-contract';
import { PORTAL_LIST_SKIP_REASONS } from '@ludy/kernel-contract';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import {
  buildPortalReconcileWorkbook,
  checkPortalList,
  classifyPortalChannel,
  classifyPortalDocCategory,
  detectReconcileWarnings,
  firstPerOutcome,
  invoiceSymbol,
  portalLookupWindows,
  portalStatus,
  reconcilePortalList,
  reconcilePortalThreeWay,
  shiftCalendarDate,
  vatPeriod,
  type LudyInvoice,
  type OwnTaxCodes,
  type PortalRow,
  type ThreeWayBankLine,
} from '../src/index.ts';

const LIST = '00000000-0000-7000-8000-000000000001';
const SELLER = '0100109107';
const OTHER = '0302712572';
const PERIOD = { from: '2026-09-01', to: '2026-09-30' };

let rowNo = 3;
const portal = (number: string, extra: Partial<PortalRow> = {}): PortalRow => ({
  listId: LIST,
  rowNo: ++rowNo,
  sellerTaxCode: SELLER,
  sellerName: 'Nhà cung cấp',
  buyerTaxCode: null,
  buyerName: null,
  template: '1',
  series: 'C26TAA',
  number,
  issueDate: '2026-09-10',
  currency: 'VND',
  subtotal: '1000000',
  vatAmount: '100000',
  total: '1100000',
  status: 'original',
  statusLabel: 'Hóa đơn mới',
  ...extra,
});

let id = 0;
// A document is posted on its invoice date unless the test says otherwise; a proposal has no posting date.
const ludy = (number: string, extra: Partial<LudyInvoice> = {}): LudyInvoice => {
  const base: LudyInvoice = {
    kind: 'document',
    id: `00000000-0000-7000-8000-${String(++id).padStart(12, '0')}`,
    sellerTaxCode: SELLER,
    sellerName: 'Nhà cung cấp',
    buyerTaxCode: null,
    buyerName: null,
    template: '1',
    series: 'C26TAA',
    number,
    issueDate: '2026-09-10',
    currency: 'VND',
    vatAmount: '100000',
    total: '1100000',
    sourceFileId: null,
    postingDate: null,
    ...extra,
  };
  return 'postingDate' in extra ? base : { ...base, postingDate: base.kind === 'document' ? base.issueDate : null };
};

const outcomes = (rows: PortalRow[], invoices: LudyInvoice[]) =>
  reconcilePortalList(rows, invoices, PERIOD).items.map((i) => [i.portal?.number ?? i.ludy?.number, i.outcome, i.ludy?.kind ?? null]);

describe('reconcilePortalList', () => {
  it('matches on seller tax code, series and number, and sorts what needs work first', () => {
    const result = reconcilePortalList(
      [portal('1'), portal('2'), portal('3')],
      [ludy('1'), ludy('3', { kind: 'proposal' }), ludy('9')],
      PERIOD,
    );
    expect(result.items.map((i) => [i.portal?.number ?? i.ludy?.number, i.outcome])).toEqual([
      ['2', 'missing'],
      ['9', 'not_on_portal'],
      ['3', 'in_inbox'],
      ['1', 'matched'],
    ]);
    expect(result.summary).toEqual({ portalInvoices: 3, matched: 1, unvaluedCount: 0, inInbox: 1, amountMismatch: 0, missing: 1, voidInLudy: 0, void: 0, notOnPortal: 1, declaredLate: 0, duplicateRows: 0 });
  });

  it('does not match another seller, series or template, and normalizes numbers and series', () => {
    expect(outcomes([portal('1')], [ludy('1', { sellerTaxCode: OTHER })])).toEqual([
      ['1', 'missing', null],
      ['1', 'not_on_portal', 'document'],
    ]);
    expect(outcomes([portal('1')], [ludy('1', { series: 'C26TBB' })]).map((o) => o[1])).toEqual(['missing', 'not_on_portal']);
    expect(outcomes([portal('1', { template: '2' })], [ludy('1')]).map((o) => o[1])).toEqual(['missing', 'not_on_portal']);
    // Zero padding, case and spaces, a template written into the series, a missing template.
    expect(outcomes([portal('0000123', { series: 'c26taa ' })], [ludy('123')])).toEqual([['0000123', 'matched', 'document']]);
    expect(outcomes([portal('5', { template: null, series: '1C26TAA' })], [ludy('5')])).toEqual([['5', 'matched', 'document']]);
    expect(outcomes([portal('6')], [ludy('6', { template: null })])).toEqual([['6', 'matched', 'document']]);
  });

  it('matches a Ludy invoice without a seller tax code on series and number only when that is unambiguous', () => {
    const single = reconcilePortalList([portal('7')], [ludy('7', { sellerTaxCode: null })], PERIOD).items;
    expect(single).toEqual([expect.objectContaining({ outcome: 'matched', withoutTaxCode: true })]);
    const twoSellers = outcomes([portal('8'), portal('8', { sellerTaxCode: OTHER })], [ludy('8', { sellerTaxCode: null })]);
    expect(twoSellers.map((o) => o[1])).toEqual(['missing', 'missing', 'not_on_portal']);
  });

  it('checks the total, the VAT and the currency, allowing one dong of rounding, and keeps blank-VAT/blank-total rows apart from matched (#2157)', () => {
    const result = reconcilePortalList(
      [portal('1', { total: '1100001' }), portal('2', { total: '1100002' }), portal('3', { vatAmount: '99000' }), portal('4', { currency: 'USD' }), portal('5', { total: null, vatAmount: null })],
      [ludy('1'), ludy('2'), ludy('3'), ludy('4'), ludy('5', { total: '1' })],
      PERIOD,
    );
    const byNumber = Object.fromEntries(result.items.map((i) => [i.portal?.number, [i.outcome, i.differences]]));
    expect(byNumber).toEqual({
      '1': ['matched', []],
      '2': ['amount_mismatch', ['total']],
      '3': ['amount_mismatch', ['vat']],
      '4': ['amount_mismatch', ['currency']],
      // Without VAT and total on the portal, amounts cannot be verified and must not count as matched (#2157).
      '5': ['unvalued', []],
    });
    expect(result.summary).toMatchObject({ portalInvoices: 5, matched: 1, unvaluedCount: 1, amountMismatch: 3 });
  });

  it('classifies blank VAT and blank total portal rows accurately across outcomes (#2157)', () => {
    const blank = { subtotal: '1000000', vatAmount: null, total: null };
    const result = reconcilePortalList(
      [
        portal('1', blank),
        portal('2', { ...blank, currency: 'USD' }),
        portal('3', blank),
        portal('4', { ...blank, status: 'cancelled' }),
        portal('5', { ...blank, status: 'replaced' }),
        portal('6', blank),
        portal('7', { vatAmount: null, total: '1100000' }),
        portal('8', { vatAmount: '100000', total: null }),
        portal('9', { subtotal: '0', vatAmount: '0', total: '0' }),
      ],
      [
        ludy('1'),
        ludy('2'),
        ludy('4'),
        ludy('6', { kind: 'proposal' }),
        ludy('7'),
        ludy('8', { vatAmount: '90000' }),
        ludy('9', { vatAmount: '0', total: '0' }),
      ],
      PERIOD,
    );
    const byNumber = Object.fromEntries(result.items.map((i) => [i.portal?.number, [i.outcome, i.differences]]));
    expect(byNumber).toEqual({
      '1': ['unvalued', []],
      '2': ['amount_mismatch', ['currency']],
      '3': ['missing', []],
      '4': ['void_in_ludy', []],
      '5': ['void', []],
      '6': ['in_inbox', []],
      '7': ['matched', []],
      '8': ['amount_mismatch', ['vat']],
      '9': ['matched', []],
    });
    expect(result.summary).toMatchObject({
      portalInvoices: 9,
      matched: 2,
      unvaluedCount: 1,
      inInbox: 1,
      amountMismatch: 2,
      missing: 1,
      voidInLudy: 1,
      void: 1,
    });
  });

  it('treats replaced and cancelled invoices as no longer counting, and adjusted ones as still counting', () => {
    const result = reconcilePortalList(
      [
        portal('1', { status: 'cancelled' }),
        portal('2', { status: 'replaced' }),
        portal('3', { status: 'cancelled' }),
        portal('4', { status: 'adjusted' }),
        portal('5', { status: 'replacement' }),
        portal('6', { status: 'unknown' }),
      ],
      [ludy('1'), ludy('2', { kind: 'proposal', total: '5' })],
      PERIOD,
    );
    expect(Object.fromEntries(result.items.map((i) => [i.portal?.number, [i.outcome, i.differences]]))).toEqual({
      '1': ['void_in_ludy', []],
      '2': ['void_in_ludy', []],
      '3': ['void', []],
      '4': ['missing', []],
      '5': ['missing', []],
      '6': ['missing', []],
    });
  });

  it('counts the same invoice on two lists once, keeping a later cancellation', () => {
    const second = '00000000-0000-7000-8000-000000000002';
    const result = reconcilePortalList([portal('1'), portal('1', { listId: second, status: 'cancelled' }), portal('2'), portal('2', { listId: second })], [ludy('1')], PERIOD);
    expect(result.items.map((i) => [i.portal?.number, i.outcome, i.duplicateRows])).toEqual([
      ['2', 'missing', 1],
      ['1', 'void_in_ludy', 1],
    ]);
    expect(result.summary.duplicateRows).toBe(2);
  });

  it('matches the booked document before a pending duplicate of it, and reports the duplicate whatever its date', () => {
    const result = reconcilePortalList([portal('1')], [ludy('1', { kind: 'proposal', issueDate: '2026-08-30' }), ludy('1')], PERIOD);
    expect(result.items.map((i) => [i.portal?.number ?? i.ludy?.number, i.outcome, i.ludy?.kind, i.duplicateInLudy])).toEqual([
      ['1', 'not_on_portal', 'proposal', true],
      ['1', 'matched', 'document', false],
    ]);
    expect(result.items[0]?.outsidePeriod).toBe(true);
    // The same invoice booked twice: one matches, the other is a duplicate.
    const twice = reconcilePortalList([portal('2')], [ludy('2'), ludy('2')], PERIOD).items;
    expect(twice.map((i) => [i.outcome, i.duplicateInLudy])).toEqual([
      ['not_on_portal', true],
      ['matched', false],
    ]);
    expect(reconcilePortalList([portal('3')], [ludy('3')], PERIOD).summary.notOnPortal).toBe(0);
  });

  it('flags portal rows outside the period, and reports only Ludy invoices of the period as not on the portal', () => {
    const result = reconcilePortalList([portal('1', { issueDate: '2026-10-01' })], [ludy('1', { issueDate: '2026-10-01' }), ludy('2', { issueDate: '2026-08-31' })], PERIOD);
    expect(result.items).toEqual([expect.objectContaining({ outcome: 'matched', outsidePeriod: true })]);
  });
});

describe('late invoices (#478, #560)', () => {
  // A September invoice approved after September was locked, posted on 1 October.
  const late = { issueDate: '2026-09-20', postingDate: '2026-10-01' };
  const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };

  it('matches a late invoice in its own period and says it is declared in the later period of its posting date', () => {
    const result = reconcilePortalList([portal('1', { issueDate: '2026-09-20' })], [ludy('1', late)], PERIOD);
    expect(result.items).toEqual([expect.objectContaining({ outcome: 'matched', declaredInLaterPeriod: true, ludy: expect.objectContaining({ postingDate: '2026-10-01' }) })]);
    // Not on the list either: still Ludy's invoice of the period, and still declared later.
    expect(reconcilePortalList([], [ludy('2', late)], PERIOD).items).toEqual([expect.objectContaining({ outcome: 'not_on_portal', declaredInLaterPeriod: true })]);
    // An invoice posted on its own date is declared in its own period.
    expect(reconcilePortalList([portal('3')], [ludy('3')], PERIOD).items).toEqual([expect.objectContaining({ outcome: 'matched', declaredInLaterPeriod: false })]);
  });

  it('reports a late invoice in the period it was posted in as declared late there, not as missing from the portal', () => {
    const result = reconcilePortalList([portal('5', { issueDate: '2026-10-05' })], [ludy('4', late), ludy('5', { issueDate: '2026-10-05' })], OCTOBER);
    expect(result.items.map((i) => [i.ludy?.number, i.outcome, i.outsidePeriod, i.declaredInLaterPeriod])).toEqual([
      ['5', 'matched', false, false],
      ['4', 'declared_late', true, false],
    ]);
    expect(result.summary).toMatchObject({ matched: 1, notOnPortal: 0, declaredLate: 1 });
    // A proposal has no posting date and an invoice of an earlier period posted then is none of this period's.
    expect(reconcilePortalList([], [ludy('6', { issueDate: '2026-09-20', kind: 'proposal' }), ludy('7', { issueDate: '2026-09-20' })], OCTOBER).items).toEqual([]);
    // Posted after this period too: declared in neither this period nor its own.
    expect(reconcilePortalList([], [ludy('8', { issueDate: '2026-09-20', postingDate: '2026-11-02' })], OCTOBER).items).toEqual([]);
  });

  it('matches a late invoice to a row of the period it was posted in when that list happens to hold it', () => {
    const result = reconcilePortalList([portal('9', { issueDate: '2026-09-20' })], [ludy('9', late)], OCTOBER);
    expect(result.items).toEqual([expect.objectContaining({ outcome: 'matched', outsidePeriod: true, declaredInLaterPeriod: false })]);
  });
});

describe('portal duplicates and templates', () => {
  it('counts a row without a template as the same invoice as one with it, so neither looks missing', () => {
    const second = '00000000-0000-7000-8000-000000000003';
    const result = reconcilePortalList([portal('1', { template: '1' }), portal('1', { listId: second, template: null })], [ludy('1')], PERIOD);
    expect(result.items.map((i) => [i.portal?.number, i.outcome, i.duplicateRows])).toEqual([['1', 'matched', 1]]);
    expect(result.summary).toMatchObject({ portalInvoices: 1, missing: 0, duplicateRows: 1 });
    // The template-less row first: the later row's template fills it, and a third with another template stays apart.
    const apart = reconcilePortalList([portal('2', { template: null }), portal('2', { template: '1' }), portal('2', { template: '2' })], [ludy('2', { template: '1' })], PERIOD);
    expect(apart.items.map((i) => [i.portal?.template, i.outcome])).toEqual([
      ['2', 'missing'],
      [null, 'matched'],
    ]);
  });
});

describe('reconciliation size', () => {
  it('groups many rows under one key with distinct templates in linear time', () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => portal('1', { template: `T${i}` }));
    const started = performance.now();
    const result = reconcilePortalList(rows, [ludy('1', { template: 'T7' })], PERIOD);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result.summary).toMatchObject({ portalInvoices: 50_000, matched: 1, missing: 49_999, duplicateRows: 0 });
  });
  it('keeps bounded lookup windows around out-of-period rows instead of spanning years (#2157)', () => {
    expect(portalLookupWindows([portal('1')], PERIOD)).toEqual([{ from: '2026-08-01', to: '2026-10-31' }]);
    expect(
      portalLookupWindows(
        [portal('1'), portal('2', { issueDate: '2020-01-05' }), portal('3', { issueDate: '2026-08-30' })],
        PERIOD,
      ),
    ).toEqual([
      { from: '2019-12-05', to: '2020-02-05' },
      { from: '2026-07-30', to: '2026-10-31' },
    ]);
    expect(shiftCalendarDate('0001-01-05', -31)).toBe('0001-01-01');
    expect(shiftCalendarDate('9999-12-20', 31)).toBe('9999-12-31');
  });
});

describe('invoiceSymbol', () => {
  it('splits a template written into the series, and leaves anything else as written', () => {
    expect(invoiceSymbol(null, '1C26TAA')).toEqual({ template: '1', series: 'C26TAA' });
    expect(invoiceSymbol('1', '1c26taa')).toEqual({ template: '1', series: 'C26TAA' });
    expect(invoiceSymbol('2', '1C26TAA')).toEqual({ template: '2', series: '1C26TAA' });
    expect(invoiceSymbol(' 01GTKT0/001 ', 'AA/26E')).toEqual({ template: '01GTKT0/001', series: 'AA/26E' });
  });
});

describe('portalStatus', () => {
  it('reads the portal status words with or without diacritics, and its numbers', () => {
    expect(portalStatus('Hóa đơn mới')).toBe('original');
    expect(portalStatus('Hóa đơn thay thế')).toBe('replacement');
    expect(portalStatus('Hóa đơn điều chỉnh')).toBe('adjustment');
    expect(portalStatus('Hóa đơn đã bị thay thế')).toBe('replaced');
    expect(portalStatus('Hóa đơn đã bị điều chỉnh')).toBe('adjusted');
    expect(portalStatus('Hóa đơn đã bị hủy')).toBe('cancelled');
    expect(portalStatus('HOA DON DA BI HUY')).toBe('cancelled');
    expect(portalStatus('Đã hủy')).toBe('cancelled');
    expect(portalStatus('6')).toBe('cancelled');
    expect(portalStatus('4')).toBe('replaced');
    expect(portalStatus('1')).toBe('original');
    expect(portalStatus('Đang xử lý')).toBe('unknown');
    expect(portalStatus(null)).toBe('unknown');
  });
});

describe('firstPerOutcome', () => {
  it('keeps the first items of each outcome, in order', () => {
    const items = ['missing', 'missing', 'matched', 'missing', 'matched', 'void'].map((outcome, i) => ({ outcome, i }));
    expect(firstPerOutcome(items, 2).map((x) => x.i)).toEqual([0, 1, 2, 4, 5]);
    expect(firstPerOutcome(items, 10)).toEqual(items);
  });
});

describe('checkPortalList', () => {
  const list = (rows: Array<Partial<ExtractedPortalList['rows'][number]>>, extra: Partial<ExtractedPortalList> = {}): ExtractedPortalList => ({
    sheetName: 'Sheet1',
    headerRow: 3,
    columns: [],
    listFrom: '2026-09-01',
    listTo: '2026-09-30',
    buyerTaxCode: null,
    skipped: [],
    skippedCount: 0,
    rows: rows.map((r, i) => ({
      rowNo: i + 4,
      sellerTaxCode: SELLER,
      sellerName: 'A',
      buyerTaxCode: OTHER,
      template: '1',
      series: 'C26TAA',
      number: String(i + 1),
      issueDate: '2026-09-10',
      currency: 'VND',
      subtotal: '100.50',
      vatAmount: null,
      total: '110',
      statusLabel: 'Hóa đơn đã bị hủy',
      checkResult: null,
      ...r,
    })),
    ...extra,
  });

  it('refuses a list whose every invoice row was skipped, and shares the skip reasons with the sandbox contract', () => {
    expect(checkPortalList(list([], { skipped: [{ rowNo: 7, reason: 'bad_date' }], skippedCount: 3 }), OTHER)).toEqual({
      ok: false,
      error: expect.stringContaining('3 dòng lỗi, ví dụ dòng 7'),
    });
    expect([...PORTAL_LIST_SKIP_REASONS]).toEqual([...EXTRACT_SKIP_REASONS]);
  });

  it('normalizes amounts and reads the status into the stored rows', () => {
    const checked = checkPortalList(list([{}]), OTHER);
    expect(checked).toEqual({
      ok: true,
      rows: [expect.objectContaining({ subtotal: '100.5', vatAmount: null, total: '110', status: 'cancelled' })],
      listFrom: '2026-09-01',
      listTo: '2026-09-30',
      ownSales: 0,
      otherBuyers: 0,
    });
  });

  it('refuses impossible dates and a row number given twice with the reason, before anything reaches the database', () => {
    expect(checkPortalList(list([{ issueDate: '2026-02-30' }]), OTHER)).toEqual({ ok: false, error: 'Dòng 4: ngày lập hóa đơn không hợp lệ (2026-02-30)' });
    expect(checkPortalList(list([{ issueDate: '0000-01-01' }]), OTHER)).toEqual({ ok: false, error: 'Dòng 4: ngày lập hóa đơn không hợp lệ (0000-01-01)' });
    expect(checkPortalList(list([{}], { listTo: '0000-12-31' }), OTHER)).toEqual({ ok: false, error: expect.stringContaining('ngày không hợp lệ (0000-12-31)') });
    expect(checkPortalList(list([{}], { listFrom: '2026-09-31' }), OTHER)).toEqual({ ok: false, error: expect.stringContaining('ngày không hợp lệ (2026-09-31)') });
    expect(checkPortalList(list([{}], { listFrom: '2026-10-01', listTo: '2026-09-30' }), OTHER)).toEqual({ ok: false, error: expect.stringContaining('từ 2026-10-01 đến 2026-09-30') });
    expect(checkPortalList(list([{ rowNo: 9 }, { rowNo: 9 }]), OTHER)).toEqual({ ok: false, error: expect.stringContaining('dòng 9 hai lần') });
    expect(checkPortalList(list([{}], { listFrom: null, listTo: null }), OTHER)).toMatchObject({ ok: true, listFrom: null, listTo: null });
  });

  it("counts the rows it drops as the org's own sales or another buyer's", () => {
    const checked = checkPortalList(list([{ sellerTaxCode: OTHER }, { buyerTaxCode: '0101234564' }, { buyerTaxCode: '0101234564' }, {}]), OTHER);
    expect(checked).toMatchObject({ ok: true, ownSales: 1, otherBuyers: 2 });
    expect(checked.ok && checked.rows.map((r) => r.number)).toEqual(['4']);
  });

  it("refuses another company's list, by its rows' buyer or the line above the header", () => {
    expect(checkPortalList(list([{ buyerTaxCode: '0101234564' }, { buyerTaxCode: '0101234564' }]), OTHER)).toEqual({
      ok: false,
      error: expect.stringContaining('mã số thuế 0101234564, không phải của công ty này'),
    });
    // Rows of another buyer in a list of the org's purchases are dropped; a row without a buyer is kept.
    const mixed = checkPortalList(list([{ buyerTaxCode: '0101234564' }, {}, { buyerTaxCode: null }]), OTHER);
    expect(mixed.ok && mixed.rows.map((r) => r.number)).toEqual(['2', '3']);
  });

  it("refuses an empty list and the sales list, and drops the org's own sales from a mixed one", () => {
    expect(checkPortalList(list([{}], { buyerTaxCode: SELLER }), OTHER)).toEqual({ ok: false, error: expect.stringContaining(`mã số thuế ${SELLER}, không phải của công ty này (${OTHER})`) });
    expect(checkPortalList(list([]), OTHER)).toEqual({ ok: false, error: expect.stringContaining('không có hóa đơn nào') });
    expect(checkPortalList(list([{ sellerTaxCode: OTHER }]), OTHER)).toEqual({ ok: false, error: expect.stringContaining('bán ra') });
    const mixed = checkPortalList(list([{ sellerTaxCode: OTHER }, {}]), OTHER);
    expect(mixed.ok && mixed.rows.map((r) => r.sellerTaxCode)).toEqual([SELLER]);
    // Without the org's tax code a list cannot be told apart from another company's: refused.
    expect(checkPortalList(list([{}]), null)).toEqual({ ok: false, error: expect.stringContaining('mã số thuế của công ty trong Cài đặt') });
  });
});

// The sales list (#2141): the org (OTHER here) is the seller, the customer is on the row.
describe('sales list', () => {
  const sale = (number: string, extra: Partial<PortalRow> = {}): PortalRow => portal(number, { sellerTaxCode: OTHER, sellerName: 'Công ty', buyerTaxCode: SELLER, ...extra });
  const sold = (number: string, extra: Partial<LudyInvoice> = {}): LudyInvoice =>
    ludy(number, { sellerTaxCode: null, sellerName: '', buyerTaxCode: SELLER, buyerName: 'Khách hàng', ...extra });

  it('flags a sale the books lack and a sale booked with another VAT or total', () => {
    const result = reconcilePortalList(
      [sale('1'), sale('2'), sale('3', { vatAmount: '150000' }), sale('4', { total: '1200000' })],
      [sold('1'), sold('3'), sold('4'), sold('9')],
      PERIOD,
    );
    const byNumber = Object.fromEntries(result.items.map((i) => [i.portal?.number ?? i.ludy?.number, [i.outcome, i.differences]]));
    expect(byNumber).toEqual({
      '1': ['matched', []],
      '2': ['missing', []],
      '3': ['amount_mismatch', ['vat']],
      '4': ['amount_mismatch', ['total']],
      '9': ['not_on_portal', []],
    });
    expect(result.summary).toMatchObject({ portalInvoices: 4, matched: 1, missing: 1, amountMismatch: 2, notOnPortal: 1 });
  });

  it('flags nothing new when the same sale is on two lists of the period', () => {
    const once = reconcilePortalList([sale('1'), sale('2')], [sold('1')], PERIOD);
    const twice = reconcilePortalList([sale('1'), sale('2'), sale('2', { rowNo: 90 }), sale('1', { rowNo: 91 })], [sold('1')], PERIOD);
    expect(twice.items.map((i) => [i.portal?.number, i.outcome])).toEqual(once.items.map((i) => [i.portal?.number, i.outcome]));
    expect(twice.summary).toMatchObject({ missing: 1, matched: 1, duplicateRows: 2 });
  });

  it("never merges two branches' sales of the same series and number: both are flagged", () => {
    const result = reconcilePortalList(
      [sale('1', { sellerTaxCode: `${OTHER}-001` }), sale('1', { sellerTaxCode: `${OTHER}-002` }), sale('2', { sellerTaxCode: `${OTHER}-001` })],
      [sold('1'), sold('2')],
      PERIOD,
    );
    expect(result.summary).toMatchObject({ portalInvoices: 3, matched: 1, missing: 2, notOnPortal: 1 });
    expect(result.items.filter((i) => i.outcome === 'missing').map((i) => i.portal?.sellerTaxCode)).toEqual([`${OTHER}-001`, `${OTHER}-002`]);
  });

  it('keeps a cancelled sale that is still booked apart, and a cancelled one that is not booked', () => {
    const result = reconcilePortalList([sale('1', { status: 'cancelled' }), sale('2', { status: 'replaced' })], [sold('1')], PERIOD);
    expect(result.items.map((i) => [i.portal?.number, i.outcome])).toEqual([
      ['1', 'void_in_ludy'],
      ['2', 'void'],
    ]);
  });

  it('carries portal buyerName on a missing sale without a buyer tax code', () => {
    const result = reconcilePortalList([sale('10', { buyerTaxCode: null, buyerName: 'Nguyễn Văn An' })], [], PERIOD);
    expect(result.items).toEqual([
      expect.objectContaining({
        outcome: 'missing',
        portal: expect.objectContaining({ number: '10', buyerTaxCode: null, buyerName: 'Nguyễn Văn An' }),
      }),
    ]);
  });
});

describe('checkPortalList for a sales list', () => {
  const row = (extra: Partial<ExtractedPortalList['rows'][number]> = {}): ExtractedPortalList['rows'][number] => ({
    rowNo: 4,
    sellerTaxCode: OTHER,
    sellerName: 'Công ty',
    buyerTaxCode: SELLER,
    buyerName: 'CÔNG TY NGƯỜI MUA',
    template: '1',
    series: 'C26TAA',
    number: '1',
    issueDate: '2026-09-10',
    currency: 'VND',
    subtotal: '1000000',
    vatAmount: '100000',
    total: '1100000',
    statusLabel: 'Hóa đơn mới',
    checkResult: null,
    ...extra,
  });
  const list = (rows: ExtractedPortalList['rows'], extra: Partial<ExtractedPortalList> = {}): ExtractedPortalList => ({
    sheetName: 'Sheet1',
    headerRow: 3,
    columns: [],
    listFrom: '2026-09-01',
    listTo: '2026-09-30',
    buyerTaxCode: null,
    skipped: [],
    skippedCount: 0,
    rows,
    ...extra,
  });

  it('keeps the org as the seller with the customer on the row, and counts what it leaves out', () => {
    const checked = checkPortalList(
      list([
        row(),
        row({ rowNo: 5, buyerTaxCode: null, buyerName: '  Nguyễn Văn An  ' }),
        row({ rowNo: 6, buyerTaxCode: null, buyerName: '   ' }),
        row({ rowNo: 7, sellerTaxCode: SELLER, buyerTaxCode: OTHER }),
        row({ rowNo: 8, sellerTaxCode: SELLER, buyerTaxCode: '0100109107' }),
      ]),
      OTHER,
      'sale',
    );
    expect(checked).toMatchObject({ ok: true, ownSales: 1, otherBuyers: 1 });
    expect(checked.ok && checked.rows.map((r) => [r.rowNo, r.sellerTaxCode, r.buyerTaxCode, r.buyerName])).toEqual([
      [4, OTHER, SELLER, 'CÔNG TY NGƯỜI MUA'],
      [5, OTHER, null, 'Nguyễn Văn An'],
      [6, OTHER, null, null],
    ]);
    // A purchase list leaves buyerName and buyerTaxCode null on the row (the org itself is the buyer).
    const purchase = checkPortalList(list([row({ sellerTaxCode: SELLER, buyerTaxCode: OTHER, buyerName: 'Org' })]), OTHER, 'purchase');
    expect(purchase.ok && purchase.rows[0]).toMatchObject({ buyerTaxCode: null, buyerName: null });
  });

  it("accepts an invoice of the org's branch and refuses the other direction and another company's list", () => {
    const branch = checkPortalList(list([row({ sellerTaxCode: `${OTHER}-001` })]), OTHER, 'sale');
    expect(branch.ok && branch.rows[0]?.sellerTaxCode).toBe(`${OTHER}-001`);
    expect(checkPortalList(list([row({ sellerTaxCode: SELLER, buyerTaxCode: OTHER })]), OTHER, 'sale')).toEqual({ ok: false, error: expect.stringContaining('hóa đơn mua vào') });
    expect(checkPortalList(list([row({ sellerTaxCode: SELLER, buyerTaxCode: '0100109107' })]), OTHER, 'sale')).toEqual({ ok: false, error: expect.stringContaining(`mã số thuế ${SELLER}`) });
    expect(checkPortalList(list([]), OTHER, 'sale')).toEqual({ ok: false, error: expect.stringContaining('bán ra') });
    // A purchase list stays as it was, and a sales list is no longer told apart by the line above the header.
    expect(checkPortalList(list([row()], { buyerTaxCode: SELLER }), OTHER, 'sale')).toMatchObject({ ok: true });
    expect(checkPortalList(list([row()]), OTHER)).toEqual({ ok: false, error: expect.stringContaining('bán ra') });
  });

  it("checks both sales and purchase lists against the legal entity's own tax code (#2158)", () => {
    const BRANCH = `${OTHER}-001`;
    const SIBLING = `${OTHER}-002`;
    // A branch entity (13-digit sub-tax-code) matches only itself: default/parent and sibling entities are refused.
    expect(checkPortalList(list([row({ sellerTaxCode: BRANCH })]), BRANCH, 'sale')).toMatchObject({ ok: true, rows: [expect.objectContaining({ sellerTaxCode: BRANCH })] });
    expect(checkPortalList(list([row({ sellerTaxCode: OTHER })]), BRANCH, 'sale')).toEqual({ ok: false, error: expect.stringContaining(`mã số thuế ${OTHER}`) });
    expect(checkPortalList(list([row({ sellerTaxCode: SIBLING })]), BRANCH, 'sale')).toEqual({ ok: false, error: expect.stringContaining(`mã số thuế ${SIBLING}`) });
    expect(checkPortalList(list([row({ sellerTaxCode: SELLER, buyerTaxCode: BRANCH })]), BRANCH, 'sale')).toEqual({ ok: false, error: expect.stringContaining('hóa đơn mua vào') });

    const purchaseRow = (extra: Partial<ExtractedPortalList['rows'][number]> = {}) => row({ sellerTaxCode: SELLER, buyerTaxCode: BRANCH, ...extra });
    expect(checkPortalList(list([purchaseRow()], { buyerTaxCode: BRANCH }), BRANCH, 'purchase')).toMatchObject({ ok: true });
    expect(checkPortalList(list([purchaseRow({ buyerTaxCode: OTHER })]), BRANCH, 'purchase')).toEqual({ ok: false, error: expect.stringContaining(`mã số thuế ${OTHER}`) });
    expect(checkPortalList(list([purchaseRow()], { buyerTaxCode: OTHER }), BRANCH, 'purchase')).toEqual({ ok: false, error: expect.stringContaining(`mã số thuế ${OTHER}`) });
    expect(checkPortalList(list([purchaseRow({ buyerTaxCode: SIBLING })]), BRANCH, 'purchase')).toEqual({ ok: false, error: expect.stringContaining(`mã số thuế ${SIBLING}`) });
    expect(checkPortalList(list([row({ sellerTaxCode: BRANCH })]), BRANCH, 'purchase')).toEqual({ ok: false, error: expect.stringContaining('bán ra') });
    // Inter-entity purchase: head office sells to the branch.
    expect(checkPortalList(list([purchaseRow({ sellerTaxCode: OTHER, buyerTaxCode: BRANCH })]), BRANCH, 'purchase')).toMatchObject({ ok: true });

    // A parent 10-digit enterprise code accepts its branch sub-code on purchases as well as sales, while refusing another 10-digit entity.
    expect(checkPortalList(list([purchaseRow({ buyerTaxCode: BRANCH })], { buyerTaxCode: BRANCH }), OTHER, 'purchase')).toMatchObject({ ok: true });
    expect(checkPortalList(list([row({ sellerTaxCode: BRANCH })]), OTHER, 'purchase')).toEqual({ ok: false, error: expect.stringContaining('bán ra') });
    expect(checkPortalList(list([purchaseRow({ buyerTaxCode: '0109998887' })]), OTHER, 'purchase')).toEqual({ ok: false, error: expect.stringContaining('0109998887') });
    expect(checkPortalList(list([row({ sellerTaxCode: '0109998887' })]), OTHER, 'sale')).toEqual({ ok: false, error: expect.stringContaining('0109998887') });

    // A bare entity without a tax code (null) is refused for both directions.
    expect(checkPortalList(list([row()]), null, 'sale')).toEqual({ ok: false, error: expect.stringContaining('mã số thuế của công ty trong Cài đặt') });
  });

  it('decides sales and purchases by the reading entity with OwnTaxCodes and separates branch entities from head office (#2568)', () => {
    const HEAD = OTHER;
    const BRANCH = `${OTHER}-001`;
    const UNLISTED_BRANCH = `${OTHER}-002`;
    const SUB = '0109998887';

    // Single-entity org: 10-digit head office owns itself and any branch sub-code without its own entity row.
    const single: OwnTaxCodes = { tenant: HEAD, entities: [{ id: 'head', taxCode: HEAD }] };
    const singleChecked = checkPortalList(
      list([
        row({ rowNo: 4, sellerTaxCode: HEAD }),
        row({ rowNo: 5, sellerTaxCode: ' 0302712572001 ' }),
        row({ rowNo: 6, sellerTaxCode: SELLER, buyerTaxCode: HEAD }),
        row({ rowNo: 7, sellerTaxCode: SELLER, buyerTaxCode: BRANCH }),
        row({ rowNo: 8, sellerTaxCode: SELLER, buyerTaxCode: '0100109107' }),
      ]),
      { entityId: 'head', own: single },
      'sale',
    );
    expect(singleChecked).toMatchObject({ ok: true, ownSales: 2, otherBuyers: 1 });
    expect(singleChecked.ok && singleChecked.rows.map((r) => r.sellerTaxCode)).toEqual([HEAD, BRANCH]);

    // Multi-entity org: head office, a branch with its own entity row, a separate 10-digit company, and a bare entity.
    const own: OwnTaxCodes = {
      tenant: HEAD,
      entities: [
        { id: 'head', taxCode: HEAD },
        { id: 'branch', taxCode: BRANCH },
        { id: 'sub', taxCode: SUB },
        { id: 'bare', taxCode: null },
      ],
    };

    // 1. Non-default 10-digit entity accepts its own sales (and sub-branches), counts head/branch sales apart, and counts
    // inter-entity purchases (head -> sub) in ownSales.
    const subChecked = checkPortalList(
      list([
        row({ rowNo: 4, sellerTaxCode: SUB }),
        row({ rowNo: 5, sellerTaxCode: `${SUB}-001` }),
        row({ rowNo: 6, sellerTaxCode: HEAD, buyerTaxCode: SELLER }),
        row({ rowNo: 7, sellerTaxCode: HEAD, buyerTaxCode: null }),
        row({ rowNo: 8, sellerTaxCode: BRANCH, buyerTaxCode: SELLER }),
        row({ rowNo: 9, sellerTaxCode: HEAD, buyerTaxCode: SUB }),
        row({ rowNo: 10, sellerTaxCode: SELLER, buyerTaxCode: SUB }),
      ]),
      { entityId: 'sub', own },
      'sale',
    );
    expect(subChecked).toMatchObject({ ok: true, ownSales: 2, otherBuyers: 3 });
    expect(subChecked.ok && subChecked.rows.map((r) => r.sellerTaxCode)).toEqual([SUB, `${SUB}-001`]);
    expect(checkPortalList(list([row({ sellerTaxCode: HEAD })]), { entityId: 'sub', own }, 'sale')).toEqual({
      ok: false,
      error: expect.stringContaining(`mã số thuế ${HEAD}, không phải của công ty này (${SUB})`),
    });

    // 2. Non-default branch entity accepts only its own sales and counts head office and sibling branch sales apart.
    const branchChecked = checkPortalList(
      list([
        row({ rowNo: 4, sellerTaxCode: BRANCH }),
        row({ rowNo: 5, sellerTaxCode: HEAD, buyerTaxCode: SELLER }),
        row({ rowNo: 6, sellerTaxCode: UNLISTED_BRANCH, buyerTaxCode: SELLER }),
        row({ rowNo: 7, sellerTaxCode: SUB, buyerTaxCode: SELLER }),
        row({ rowNo: 8, sellerTaxCode: HEAD, buyerTaxCode: BRANCH }),
      ]),
      { entityId: 'branch', own },
      'sale',
    );
    expect(branchChecked).toMatchObject({ ok: true, ownSales: 1, otherBuyers: 3 });
    expect(branchChecked.ok && branchChecked.rows.map((r) => r.sellerTaxCode)).toEqual([BRANCH]);
    expect(checkPortalList(list([row({ sellerTaxCode: HEAD })]), { entityId: 'branch', own }, 'sale')).toEqual({
      ok: false,
      error: expect.stringContaining(`mã số thuế ${HEAD}, không phải của công ty này (${BRANCH})`),
    });
    expect(checkPortalList(list([row({ sellerTaxCode: UNLISTED_BRANCH })]), { entityId: 'branch', own }, 'sale')).toEqual({
      ok: false,
      error: expect.stringContaining(`mã số thuế ${UNLISTED_BRANCH}, không phải của công ty này (${BRANCH})`),
    });

    // 3. Head office keeps its own sales and branches without entity rows, while counting a branch that has its own
    // entity row apart (never mixing head office with that branch).
    const headChecked = checkPortalList(
      list([
        row({ rowNo: 4, sellerTaxCode: HEAD }),
        row({ rowNo: 5, sellerTaxCode: UNLISTED_BRANCH }),
        row({ rowNo: 6, sellerTaxCode: BRANCH, buyerTaxCode: SELLER }),
        row({ rowNo: 7, sellerTaxCode: BRANCH, buyerTaxCode: null }),
        row({ rowNo: 8, sellerTaxCode: SUB, buyerTaxCode: SELLER }),
        row({ rowNo: 9, sellerTaxCode: SUB, buyerTaxCode: BRANCH }),
        row({ rowNo: 10, sellerTaxCode: SELLER, buyerTaxCode: BRANCH }),
        row({ rowNo: 11, sellerTaxCode: BRANCH, buyerTaxCode: HEAD }),
        row({ rowNo: 12, sellerTaxCode: SUB, buyerTaxCode: HEAD }),
      ]),
      { entityId: 'head', own },
      'sale',
    );
    expect(headChecked).toMatchObject({ ok: true, ownSales: 2, otherBuyers: 5 });
    expect(headChecked.ok && headChecked.rows.map((r) => r.sellerTaxCode)).toEqual([HEAD, UNLISTED_BRANCH]);
    expect(checkPortalList(list([row({ sellerTaxCode: BRANCH })]), { entityId: 'head', own }, 'sale')).toEqual({
      ok: false,
      error: expect.stringContaining(`mã số thuế ${BRANCH}, không phải của công ty này (${HEAD})`),
    });

    // 4. Purchase lists also respect readSeller and entity separation (inter-entity purchase kept, another entity's sale
    // with null buyer dropped, branch entity's preamble and purchases kept apart from head office).
    const purchaseRow = (extra: Partial<ExtractedPortalList['rows'][number]> = {}) => row({ sellerTaxCode: SELLER, buyerTaxCode: HEAD, ...extra });
    const headPurchases = checkPortalList(
      list([
        purchaseRow({ rowNo: 4 }),
        purchaseRow({ rowNo: 5, buyerTaxCode: UNLISTED_BRANCH }),
        purchaseRow({ rowNo: 6, sellerTaxCode: BRANCH, buyerTaxCode: HEAD }),
        purchaseRow({ rowNo: 7, sellerTaxCode: SUB, buyerTaxCode: null }),
        purchaseRow({ rowNo: 8, sellerTaxCode: SELLER, buyerTaxCode: BRANCH }),
        purchaseRow({ rowNo: 9, sellerTaxCode: HEAD, buyerTaxCode: SELLER }),
      ]),
      { entityId: 'head', own },
      'purchase',
    );
    expect(headPurchases).toMatchObject({ ok: true, ownSales: 1, otherBuyers: 2 });
    expect(headPurchases.ok && headPurchases.rows.map((r) => r.rowNo)).toEqual([4, 5, 6]);
    expect(checkPortalList(list([purchaseRow({ sellerTaxCode: SUB, buyerTaxCode: null })]), { entityId: 'head', own }, 'purchase')).toEqual({
      ok: false,
      error: expect.stringContaining(`mã số thuế ${SUB}, không phải của công ty này (${HEAD})`),
    });
    expect(checkPortalList(list([purchaseRow({ buyerTaxCode: BRANCH })], { buyerTaxCode: BRANCH }), { entityId: 'head', own }, 'purchase')).toEqual({
      ok: false,
      error: expect.stringContaining(`mã số thuế ${BRANCH}, không phải của công ty này (${HEAD})`),
    });

    // 5. Scoped OwnTaxCodes (head entity omitted from entities), bare entity, and org without tenant tax code.
    const scoped: OwnTaxCodes = { tenant: HEAD, entities: [{ id: 'sub', taxCode: SUB }] };
    expect(
      checkPortalList(
        list([row({ rowNo: 4, sellerTaxCode: SUB }), row({ rowNo: 5, sellerTaxCode: HEAD }), row({ rowNo: 6, sellerTaxCode: HEAD, buyerTaxCode: SUB })]),
        { entityId: 'sub', own: scoped },
        'sale',
      ),
    ).toMatchObject({ ok: true, ownSales: 1, otherBuyers: 1, rows: [expect.objectContaining({ sellerTaxCode: SUB })] });
    expect(checkPortalList(list([row({ sellerTaxCode: HEAD })]), { entityId: 'bare', own }, 'sale')).toEqual({
      ok: false,
      error: expect.stringContaining('mã số thuế của công ty trong Cài đặt'),
    });
    expect(
      checkPortalList(list([row({ sellerTaxCode: SUB })]), { entityId: 'sub', own: { tenant: null, entities: [{ id: 'sub', taxCode: SUB }] } }, 'sale'),
    ).toMatchObject({ ok: true, rows: [expect.objectContaining({ sellerTaxCode: SUB })] });

    // 6. Pre-parsed OwnTaxCodes normalizes unformatted/whitespace entity and preamble codes identically.
    const unformattedOwn: OwnTaxCodes = {
      tenant: ` ${HEAD} `,
      entities: [
        { id: 'head', taxCode: ` ${HEAD} ` },
        { id: 'branch', taxCode: `${HEAD}001` },
      ],
    };
    const normalizedHeadPurchases = checkPortalList(
      list([
        purchaseRow({ rowNo: 4, buyerTaxCode: ` ${HEAD} ` }),
        purchaseRow({ rowNo: 5, buyerTaxCode: `${HEAD}002` }),
        purchaseRow({ rowNo: 6, sellerTaxCode: `${HEAD}001`, buyerTaxCode: HEAD }),
        purchaseRow({ rowNo: 7, sellerTaxCode: `${HEAD}001`, buyerTaxCode: null }),
        purchaseRow({ rowNo: 8, sellerTaxCode: SELLER, buyerTaxCode: `${HEAD}001` }),
      ]),
      { entityId: 'head', own: unformattedOwn },
      'purchase',
    );
    expect(normalizedHeadPurchases).toMatchObject({ ok: true, ownSales: 0, otherBuyers: 2 });
    expect(normalizedHeadPurchases.ok && normalizedHeadPurchases.rows.map((r) => r.rowNo)).toEqual([4, 5, 6]);
    expect(
      checkPortalList(list([purchaseRow({ buyerTaxCode: BRANCH })], { buyerTaxCode: `${HEAD}001` }), { entityId: 'head', own: unformattedOwn }, 'purchase'),
    ).toEqual({
      ok: false,
      error: expect.stringContaining(`mã số thuế ${BRANCH}, không phải của công ty này (${HEAD})`),
    });
  });

  it('reconciles foreign-currency invoices on original foreign amounts and flags currency or missing foreign amounts cleanly (#963)', () => {
    const usdMatched = reconcilePortalList(
      [portal('201', { currency: 'USD', subtotal: '100.00', vatAmount: '10.00', total: '110.00' })],
      [ludy('201', { currency: 'USD', vatAmount: '10', total: '110' })],
      PERIOD,
    );
    expect(usdMatched.items).toMatchObject([{ outcome: 'matched', differences: [] }]);

    // Minor-unit tolerance for USD is 0.01: 0.01 matches, 0.05 differs.
    const usdTolerance = reconcilePortalList(
      [portal('202', { currency: 'USD', vatAmount: '10.00', total: '110.00' })],
      [ludy('202', { currency: 'USD', vatAmount: '10.01', total: '110.01' })],
      PERIOD,
    );
    expect(usdTolerance.items[0]?.outcome).toBe('matched');

    const usdMismatch = reconcilePortalList(
      [portal('203', { currency: 'USD', vatAmount: '10.00', total: '110.00' })],
      [ludy('203', { currency: 'USD', vatAmount: '10.00', total: '110.50' })],
      PERIOD,
    );
    expect(usdMismatch.items[0]).toMatchObject({ outcome: 'amount_mismatch', differences: ['total'] });

    // Currency mismatch or legacy VND-only foreign record flags ['currency'] rather than spurious total/vat mismatches.
    const currencyMismatch = reconcilePortalList(
      [portal('204', { currency: 'USD', vatAmount: '10.00', total: '110.00' })],
      [ludy('204', { currency: 'VND', vatAmount: '250000', total: '2750000' })],
      PERIOD,
    );
    expect(currencyMismatch.items[0]).toMatchObject({ outcome: 'amount_mismatch', differences: ['currency'] });

    const missingForeign = reconcilePortalList(
      [portal('205', { currency: 'USD', vatAmount: '10.00', total: '110.00' })],
      [ludy('205', { currency: 'USD', vatAmount: '250000', total: '2750000', foreignAmountsMissing: true })],
      PERIOD,
    );
    expect(missingForeign.items[0]).toMatchObject({ outcome: 'amount_mismatch', differences: ['currency'] });
  });
});

describe('reconcilePortalThreeWay', () => {
  let bankId = 0;
  const bankLine = (extra: Partial<ThreeWayBankLine> = {}): ThreeWayBankLine => ({
    id: `00000000-0000-7000-8000-${String(++bankId + 5000).padStart(12, '0')}`,
    bankAccount: '1121',
    valueDate: '2026-09-12',
    description: 'Thanh toan hoa don',
    amount: '-1100000',
    reference: null,
    linkedVoucherId: null,
    linkedPartyTaxCode: null,
    ...extra,
  });

  it('classifies all 5 deterministic outcomes with exact decimal.js amounts and summary counters', () => {
    const result = reconcilePortalThreeWay(
      [
        // 1) Matched across CQT, books, and bank
        portal('1001', { total: '1100000' }),
        // 2) Missing in books, paid on bank
        portal('1002', { total: '2200000' }),
        // 3) Amount mismatch between CQT and books
        portal('1003', { total: '3300000' }),
        // 4) Matched CQT & books, unpaid on bank
        portal('1004', { total: '4400000' }),
      ],
      [
        ludy('1001', { total: '1100000' }),
        ludy('1003', { total: '3500000' }),
        ludy('1004', { total: '4400000' }),
        // 5) Missing in CQT, present in books and paid on bank
        ludy('1005', { total: '5500000' }),
      ],
      [
        bankLine({ description: 'TT HD C26TAA 1001', amount: '-1100000' }),
        bankLine({ description: 'Thanh toan HD 1002', amount: '-2200000' }),
        bankLine({ description: 'TT hoa don 1005', amount: '-5500000' }),
        // Unrelated bank line stays counted in unmatchedBankLines
        bankLine({ description: 'Phi dich vu ngan hang', amount: '-55000' }),
      ],
      PERIOD,
    );

    expect(result.items.map((i) => [i.portal?.number ?? i.ludy?.number, i.outcome, i.settlementStatus])).toEqual([
      ['1003', 'amount_mismatch', 'unpaid'],
      ['1002', 'missing_in_books', 'paid'],
      ['1005', 'missing_in_cqt', 'paid'],
      ['1004', 'unpaid_or_unmatched_bank', 'unpaid'],
      ['1001', 'matched_3way', 'paid'],
    ]);

    expect(result.summary).toEqual({
      totalItems: 5,
      matched3way: 1,
      missingInBooks: 1,
      missingInCqt: 1,
      amountMismatch: 1,
      unpaidOrUnmatchedBank: 1,
      unmatchedBankLines: 1,
      totalCqtAmount: '11000000',
      totalBooksAmount: '14500000',
      totalBankMatchedAmount: '8800000',
    });
  });

  it('tracks partial settlements and sums split transfers cleanly with decimal.js', () => {
    const partial = reconcilePortalThreeWay(
      [portal('2001', { total: '1000000.50', vatAmount: '100000.05', currency: 'USD' })],
      [ludy('2001', { total: '1000000.50', vatAmount: '100000.05', currency: 'USD' })],
      [bankLine({ description: 'Pay inv 2001 part 1', amount: '-400000.20' })],
      PERIOD,
    );
    expect(partial.items[0]).toMatchObject({
      outcome: 'unpaid_or_unmatched_bank',
      settlementStatus: 'partial',
      bankAmount: '400000.2',
      bankRemainingAmount: '600000.3',
    });

    const settledInTwo = reconcilePortalThreeWay(
      [portal('2002', { total: '1000000.50', vatAmount: '100000.05', currency: 'USD' })],
      [ludy('2002', { total: '1000000.50', vatAmount: '100000.05', currency: 'USD' })],
      [
        bankLine({ description: 'Pay inv 2002 part 1', amount: '-400000.20' }),
        bankLine({ description: 'Pay inv 2002 part 2', amount: '-600000.30' }),
      ],
      PERIOD,
    );
    expect(settledInTwo.items[0]).toMatchObject({
      outcome: 'matched_3way',
      settlementStatus: 'paid',
      bankAmount: '1000000.5',
      bankRemainingAmount: '0',
    });
    expect(settledInTwo.items[0]?.bankMatches).toHaveLength(2);
  });

  it('matches sale invoices against incoming bank lines and respects graceDays', () => {
    const buyer = '0302712572';
    const result = reconcilePortalThreeWay(
      [
        portal('3001', { sellerTaxCode: SELLER, buyerTaxCode: buyer, buyerName: 'Khach Hang Alpha', total: '2500000' }),
        portal('3002', { sellerTaxCode: SELLER, buyerTaxCode: buyer, buyerName: 'Khach Hang Alpha', total: '1800000' }),
      ],
      [
        ludy('3001', { sellerTaxCode: null, sellerName: '', buyerTaxCode: buyer, buyerName: 'Khach Hang Alpha', total: '2500000' }),
        ludy('3002', { sellerTaxCode: null, sellerName: '', buyerTaxCode: buyer, buyerName: 'Khach Hang Alpha', total: '1800000' }),
      ],
      [
        // Incoming receipt within +10 days grace window matches by tax code + exact amount
        bankLine({ valueDate: '2026-10-10', description: `Thu tien ${buyer}`, amount: '2500000', linkedPartyTaxCode: buyer }),
        // Outgoing line is ignored on sale direction
        bankLine({ valueDate: '2026-09-15', description: 'Chi tien 3002', amount: '-1800000' }),
        // Incoming receipt outside 15-day grace window is ignored
        bankLine({ valueDate: '2026-10-20', description: 'Thu tien HD 3002', amount: '1800000' }),
      ],
      PERIOD,
      { direction: 'sale', graceDays: 15 },
    );

    expect(result.items.map((i) => [i.portal?.number, i.outcome, i.settlementStatus])).toEqual([
      ['3002', 'unpaid_or_unmatched_bank', 'unpaid'],
      ['3001', 'matched_3way', 'paid'],
    ]);
    expect(result.items[1]?.bankMatches[0]?.reason).toBe('tax_code_amount');
  });

  it('flags a voided CQT invoice that was still paid on bank, and omits unpaid void rows', () => {
    const result = reconcilePortalThreeWay(
      [
        portal('4001', { status: 'cancelled', statusLabel: 'Hóa đơn đã bị hủy', total: '1500000' }),
        portal('4002', { status: 'cancelled', statusLabel: 'Hóa đơn đã bị hủy', total: '900000' }),
      ],
      [],
      [bankLine({ description: 'Thanh toan HD 4001', amount: '-1500000' })],
      PERIOD,
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      outcome: 'amount_mismatch',
      twoWayOutcome: 'void',
      settlementStatus: 'paid',
      bankAmount: '1500000',
    });
  });
});

describe('CQT-1: 3-way VND totals, POS channel classification, inline warnings & streaming xlsx (#8833)', () => {
  const MST_PREFIX = '990000001';
  const VALID_MST = `${MST_PREFIX}${enterpriseCheckDigit(MST_PREFIX)}`;
  const INVALID_MST = `${MST_PREFIX}${(enterpriseCheckDigit(MST_PREFIX)! + 1) % 10}`;
  const FILE_A = '00000000-0000-7000-8000-0000000000f1';

  it('classifies POS cash-register channel from check_result or TT78 4th series letter M', () => {
    expect(classifyPortalChannel({ template: '1', series: 'C26TAA', checkResult: 'Đã cấp mã hóa đơn' })).toEqual({
      channel: 'einvoice',
      checkResultKind: 'coded',
    });
    expect(classifyPortalChannel({ template: '1', series: 'K26TAA', checkResult: 'Cục Thuế đã nhận không mã' })).toEqual({
      channel: 'einvoice',
      checkResultKind: 'uncoded_received',
    });
    expect(classifyPortalChannel({ template: '1', series: 'K26TAA', checkResult: null })).toEqual({
      channel: 'einvoice',
      checkResultKind: 'uncoded_received',
    });
    expect(
      classifyPortalChannel({
        template: '1',
        series: 'C26TAA',
        checkResult: 'Cục Thuế đã nhận hóa đơn có mã khởi tạo từ máy tính tiền',
      }),
    ).toEqual({
      channel: 'pos_cash_register',
      checkResultKind: 'pos_coded',
    });
    expect(classifyPortalChannel({ template: '1', series: 'C26MAA', checkResult: null })).toEqual({
      channel: 'pos_cash_register',
      checkResultKind: 'pos_coded',
    });
    expect(classifyPortalChannel({ template: null, series: '1C26MAA', checkResult: null })).toEqual({
      channel: 'pos_cash_register',
      checkResultKind: 'pos_coded',
    });
  });

  it('computes deterministic 3-way VND totals and variances via decimal.js while excluding void portal and foreign rows', () => {
    const result = reconcilePortalList(
      [
        // 1: Matched with source file -> in portal, files, books (1,100,000)
        portal('5001', { sellerTaxCode: VALID_MST, subtotal: '1000000', vatAmount: '100000', total: '1100000' }),
        // 2: Matched without source file (manual entry) -> in portal, books, NOT files (2,200,000)
        portal('5002', { sellerTaxCode: VALID_MST, subtotal: '2000000', vatAmount: '200000', total: '2200000' }),
        // 3: In Inbox (proposal) -> in portal, files, NOT books (3,300,000)
        portal('5003', { sellerTaxCode: VALID_MST, subtotal: '3000000', vatAmount: '300000', total: '3300000' }),
        // 4: Missing from Ludy -> in portal only (550,000.50)
        portal('5004', { sellerTaxCode: VALID_MST, subtotal: '500000.5', vatAmount: '50000', total: '550000.5' }),
        // 5: Cancelled on portal -> excluded from portal VND total
        portal('5005', { sellerTaxCode: VALID_MST, status: 'cancelled', subtotal: '900000', vatAmount: '90000', total: '990000' }),
        // 6: USD foreign invoice -> excluded from VND totals
        portal('5006', { sellerTaxCode: VALID_MST, currency: 'USD', subtotal: '100', vatAmount: '10', total: '110' }),
      ],
      [
        ludy('5001', { sellerTaxCode: VALID_MST, vatAmount: '100000', total: '1100000', sourceFileId: FILE_A }),
        ludy('5002', { sellerTaxCode: VALID_MST, vatAmount: '200000', total: '2200000', sourceFileId: null }),
        ludy('5003', { kind: 'proposal', sellerTaxCode: VALID_MST, vatAmount: '300000', total: '3300000', sourceFileId: FILE_A }),
        ludy('5006', { sellerTaxCode: VALID_MST, currency: 'USD', vatAmount: '10', total: '110', sourceFileId: FILE_A }),
      ],
      PERIOD,
    );

    // Portal VND: 1,100,000 + 2,200,000 + 3,300,000 + 550,000.5 = 7,150,000.5
    // Files VND: 1,100,000 + 3,300,000 = 4,400,000
    // Books VND: 1,100,000 + 2,200,000 = 3,300,000
    expect(result.threeWayVnd).toEqual({
      portalTotalVnd: '7150000.5',
      portalVatVnd: '650000',
      filesTotalVnd: '4400000',
      filesVatVnd: '400000',
      booksTotalVnd: '3300000',
      booksVatVnd: '300000',
      portalMinusFilesVnd: '2750000.5',
      portalMinusBooksVnd: '3850000.5',
      filesMinusBooksVnd: '1100000',
      portalCount: 4,
      filesCount: 2,
      booksCount: 2,
      excludedForeignCount: 1,
    });
  });

  it('filters by channel and checkResultKind after matching without creating false not_on_portal rows', () => {
    const rows = [
      portal('6001', { sellerTaxCode: VALID_MST, series: 'C26TAA', checkResult: 'Đã cấp mã hóa đơn', total: '1100000' }),
      portal('6002', { sellerTaxCode: VALID_MST, series: 'K26TAA', checkResult: 'Cục Thuế đã nhận không mã', total: '2200000' }),
      portal('6003', { sellerTaxCode: VALID_MST, series: 'C26MAA', checkResult: 'Cục Thuế đã nhận hóa đơn có mã khởi tạo từ máy tính tiền', total: '550000' }),
    ];
    const invoices = [
      ludy('6001', { sellerTaxCode: VALID_MST, series: 'C26TAA', total: '1100000', sourceFileId: FILE_A }),
      ludy('6002', { sellerTaxCode: VALID_MST, series: 'K26TAA', total: '2200000', sourceFileId: FILE_A }),
      ludy('6003', { sellerTaxCode: VALID_MST, series: 'C26MAA', total: '550000', sourceFileId: FILE_A }),
    ];

    const posOnly = reconcilePortalList(rows, invoices, PERIOD, { channel: 'pos_cash_register' });
    expect(posOnly.items).toHaveLength(1);
    expect(posOnly.items[0]).toMatchObject({ outcome: 'matched', channel: 'pos_cash_register', checkResultKind: 'pos_coded' });
    expect(posOnly.summary).toMatchObject({ portalInvoices: 1, matched: 1, notOnPortal: 0 });
    expect(posOnly.threeWayVnd.portalTotalVnd).toBe('550000');
    expect(posOnly.channelCounts).toEqual({ all: 3, einvoice: 2, posCashRegister: 1, coded: 1, uncodedReceived: 1, posCoded: 1 });

    const uncodedOnly = reconcilePortalList(rows, invoices, PERIOD, { checkResultKind: 'uncoded_received' });
    expect(uncodedOnly.items).toHaveLength(1);
    expect(uncodedOnly.items[0]?.portal?.number).toBe('6002');
    expect(uncodedOnly.threeWayVnd.portalTotalVnd).toBe('2200000');
  });

  it('flags inline seller MST checksum failures and 8% VAT outside reduced-rate windows', () => {
    expect(detectReconcileWarnings(portal('7001', { sellerTaxCode: VALID_MST, issueDate: '2026-09-10', subtotal: '1000000', vatAmount: '80000', total: '1080000' }), null)).toEqual([]);
    expect(detectReconcileWarnings(portal('7002', { sellerTaxCode: `${VALID_MST}-001`, issueDate: '2026-09-10' }), null)).toEqual([]);
    // 12-digit CCCD has no enterprise mod-11 check digit
    expect(detectReconcileWarnings(portal('7003', { sellerTaxCode: '001090012345', issueDate: '2026-09-10' }), null)).toEqual([]);
    // Invalid 10-digit MST + 8% VAT in 2023-03-15 (gap between Decree 15/2022 and Decree 44/2023)
    expect(
      detectReconcileWarnings(
        portal('7004', { sellerTaxCode: INVALID_MST, issueDate: '2023-03-15', subtotal: '1000000', vatAmount: '80000', total: '1080000' }),
        null,
      ),
    ).toEqual(['seller_mst_checksum', 'vat_8_outside_window']);
    // 8% VAT in 2027-02-10 (after 2026-12-31 expiry of Decree 174/2025)
    expect(
      detectReconcileWarnings(
        portal('7005', { sellerTaxCode: VALID_MST, issueDate: '2027-02-10', subtotal: '1000000', vatAmount: '80000', total: '1080000' }),
        null,
      ),
    ).toEqual(['vat_8_outside_window']);
    // 10% VAT in 2027-02-10 is normal -> no warning
    expect(
      detectReconcileWarnings(
        portal('7006', { sellerTaxCode: VALID_MST, issueDate: '2027-02-10', subtotal: '1000000', vatAmount: '100000', total: '1100000' }),
        null,
      ),
    ).toEqual([]);
  });

  it('builds a valid streaming .xlsx workbook with 3-way VND summary and detail sheets', async () => {
    const rec = reconcilePortalList(
      [
        portal('8001', { sellerTaxCode: VALID_MST, sellerName: '=HYPERLINK("http://evil")', series: 'C26MAA', total: '1100000', vatAmount: '100000' }),
      ],
      [],
      PERIOD,
    );
    const bytes = await buildPortalReconcileWorkbook({
      period: vatPeriod('2026-09'),
      direction: 'purchase',
      reconciliation: rec,
      orgName: 'Cong ty TNHH Mau',
    });
    // ZIP/xlsx magic bytes PK\x03\x04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const s1 = wb.getWorksheet('Tổng hợp 3 chiều VND');
    const s2 = wb.getWorksheet('Chi tiết đối chiếu');
    expect(s1).toBeDefined();
    expect(s2).toBeDefined();
    expect(s2?.rowCount).toBe(2); // header + 1 data row
    // Formula-trigger seller name stays inert text with '@' number format
    const sellerCell = s2?.getRow(2).getCell(8);
    expect(sellerCell?.value).toBe('=HYPERLINK("http://evil")');
    expect(sellerCell?.numFmt).toBe('@');
  });
});

describe('CQT-2: A/B/C/D document categorization & non-invoice not_on_portal noise suppression (#8834)', () => {
  const MST_PREFIX = '990000002';
  const VALID_MST = `${MST_PREFIX}${enterpriseCheckDigit(MST_PREFIX)}`;
  const FILE_B = '00000000-0000-7000-8000-0000000000f2';

  it('deterministically classifies A/B/C/D period rows without misclassifying domestic sales output VAT 33311', () => {
    // Category A: any portal row (even USD domestic e-invoice) and domestic VN e-invoices / sales with 511 + 33311
    expect(classifyPortalDocCategory(portal('9001', { currency: 'USD' }), null)).toBe('A');
    expect(
      classifyPortalDocCategory(
        null,
        ludy('9002', { sellerTaxCode: VALID_MST, series: 'C26TAA', currency: 'VND', vatAmount: '100000', accountCodes: ['642', '1331', '331'] }),
      ),
    ).toBe('A');
    expect(
      classifyPortalDocCategory(
        null,
        ludy('9003', {
          sellerTaxCode: null,
          sellerName: '',
          buyerTaxCode: VALID_MST,
          buyerName: 'Khach Hang VN',
          series: 'C26TAA',
          currency: 'VND',
          vatAmount: '100000',
          accountCodes: ['131', '5111', '33311'],
        }),
      ),
    ).toBe('A');

    // Category B: State budget (NSNN) tax/fee receipts (333* treasury accounts or NSNN/GNT/KBNN receipts)
    expect(
      classifyPortalDocCategory(
        null,
        ludy('9010', { sellerTaxCode: null, sellerName: 'Kho bạc Nhà nước', series: 'GNT', vatAmount: '0', accountCodes: ['3334', '1121'] }),
      ),
    ).toBe('B');
    expect(
      classifyPortalDocCategory(
        null,
        ludy('9011', { sellerTaxCode: null, sellerName: 'Nộp thuế GTGT', series: 'NSNN-01', vatAmount: '0', accountCodes: ['33311', '1121'] }),
      ),
    ).toBe('B');
    expect(
      classifyPortalDocCategory(
        null,
        ludy('9012', { sellerTaxCode: null, sellerName: 'Chi cục Thuế', series: 'BLT', vatAmount: '0', description: 'Lệ phí môn bài 2026' }),
      ),
    ).toBe('B');

    // Category C: Customs / foreign supplier documents (foreign currency, non-VN MST, 33312/3333, or customs ref)
    expect(
      classifyPortalDocCategory(
        null,
        ludy('9020', { sellerTaxCode: null, sellerName: 'AWS Singapore', series: 'INV', currency: 'USD', vatAmount: '0', total: '250.00' }),
      ),
    ).toBe('C');
    expect(
      classifyPortalDocCategory(
        null,
        ludy('9021', { sellerTaxCode: 'US-94-3358912', sellerName: 'Acme Corp', series: 'INV', currency: 'VND', vatAmount: '0', total: '5000000' }),
      ),
    ).toBe('C');
    expect(
      classifyPortalDocCategory(
        null,
        ludy('9022', { sellerTaxCode: null, sellerName: 'Cục Hải quan', series: 'TKHQ', currency: 'VND', vatAmount: '0', accountCodes: ['33312', '3333', '1121'] }),
      ),
    ).toBe('C');

    // Category D: 01/TNDN / cash vouchers / bank fees / internal vouchers without VAT invoice
    expect(
      classifyPortalDocCategory(
        null,
        ludy('', { sellerTaxCode: null, sellerName: 'Hộ nông dân A', series: '', vatAmount: '0', total: '1500000' }),
      ),
    ).toBe('D');
    expect(
      classifyPortalDocCategory(
        null,
        ludy('001', { sellerTaxCode: null, sellerName: 'Ngân hàng VCB', series: 'PC', vatAmount: '0', total: '55000', description: 'Phí chuyển khoản ngân hàng' }),
      ),
    ).toBe('D');
  });

  it('excludes B/C/D documents from CQT not_on_portal discrepancies and reconciles them 2-way (Files vs Books)', () => {
    const result = reconcilePortalList(
      [portal('9101', { sellerTaxCode: VALID_MST, series: 'C26TAA', total: '1100000', vatAmount: '100000' })],
      [
        // A matched
        ludy('9101', { sellerTaxCode: VALID_MST, series: 'C26TAA', total: '1100000', vatAmount: '100000', sourceFileId: FILE_B }),
        // A truly missing from CQT -> MUST stay not_on_portal
        ludy('9102', { sellerTaxCode: VALID_MST, series: 'C26TAA', total: '2200000', vatAmount: '200000', sourceFileId: FILE_B }),
        // B booked NSNN receipt (has file) -> reconciled 2-way as matched, NOT not_on_portal
        ludy('9103', { sellerTaxCode: null, sellerName: 'Kho bạc Nhà nước', series: 'GNT', total: '3000000', vatAmount: '0', sourceFileId: FILE_B, accountCodes: ['3334', '1121'] }),
        // B pending NSNN proposal -> reconciled 2-way as in_inbox, NOT not_on_portal
        ludy('9104', { kind: 'proposal', sellerTaxCode: null, sellerName: 'Kho bạc Nhà nước', series: 'GNT', total: '500000', vatAmount: '0', sourceFileId: FILE_B, accountCodes: ['3338', '1121'] }),
        // C foreign supplier with non-VN MST -> reconciled 2-way as matched, no VN MST checksum warning
        ludy('9105', { sellerTaxCode: 'US-94-3358912', sellerName: 'Foreign SaaS', series: 'INV', currency: 'USD', total: '100', vatAmount: '0', sourceFileId: FILE_B }),
        // D 01/TNDN without invoice number + bank fee -> reconciled 2-way as matched, NOT not_on_portal
        ludy('', { sellerTaxCode: null, sellerName: 'Bảng kê 01/TNDN', series: '', total: '800000', vatAmount: '0', sourceFileId: null }),
        ludy('009', { sellerTaxCode: null, sellerName: 'VCB', series: 'BN', total: '22000', vatAmount: '0', sourceFileId: FILE_B, description: 'Phí dịch vụ ngân hàng' }),
      ],
      PERIOD,
    );

    expect(result.summary.notOnPortal).toBe(1);
    expect(result.categoryCounts).toEqual({ A: 2, B: 2, C: 1, D: 2 });
    const notOnPortalItems = result.items.filter((i) => i.outcome === 'not_on_portal');
    expect(notOnPortalItems).toHaveLength(1);
    expect(notOnPortalItems[0]).toMatchObject({ docCategory: 'A', ludy: { number: '9102' } });

    const foreignItem = result.items.find((i) => i.ludy?.number === '9105');
    expect(foreignItem).toMatchObject({ docCategory: 'C', outcome: 'matched', warnings: [] });

    // Filter by docCategory='B' keeps pre-filter categoryCounts and computes exact 2-way Files vs Books VND totals
    const bOnly = reconcilePortalList(
      [portal('9101', { sellerTaxCode: VALID_MST, series: 'C26TAA', total: '1100000', vatAmount: '100000' })],
      [
        ludy('9101', { sellerTaxCode: VALID_MST, series: 'C26TAA', total: '1100000', vatAmount: '100000', sourceFileId: FILE_B }),
        ludy('9103', { sellerTaxCode: null, sellerName: 'Kho bạc Nhà nước', series: 'GNT', total: '3000000', vatAmount: '0', sourceFileId: FILE_B, accountCodes: ['3334', '1121'] }),
        ludy('9104', { kind: 'proposal', sellerTaxCode: null, sellerName: 'Kho bạc Nhà nước', series: 'GNT', total: '500000', vatAmount: '0', sourceFileId: FILE_B, accountCodes: ['3338', '1121'] }),
      ],
      PERIOD,
      { docCategory: 'B' },
    );
    expect(bOnly.items).toHaveLength(2);
    expect(bOnly.summary).toMatchObject({ portalInvoices: 0, matched: 0, inInbox: 1, notOnPortal: 0 });
    expect(bOnly.categoryCounts).toEqual({ A: 1, B: 2, C: 0, D: 0 });
    expect(bOnly.threeWayVnd).toMatchObject({
      portalTotalVnd: '0',
      filesTotalVnd: '3500000',
      booksTotalVnd: '3000000',
      filesMinusBooksVnd: '500000',
    });
  });

  it('includes docCategory column and category summary in streaming .xlsx export', async () => {
    const rec = reconcilePortalList(
      [portal('9201', { sellerTaxCode: VALID_MST, total: '1100000', vatAmount: '100000' })],
      [
        ludy('9201', { sellerTaxCode: VALID_MST, total: '1100000', vatAmount: '100000', sourceFileId: FILE_B }),
        ludy('9202', { sellerTaxCode: null, sellerName: 'Kho bạc Nhà nước', series: 'GNT', total: '2000000', vatAmount: '0', accountCodes: ['3334', '1121'] }),
      ],
      PERIOD,
    );
    const bytes = await buildPortalReconcileWorkbook({
      period: vatPeriod('2026-09'),
      direction: 'purchase',
      reconciliation: rec,
      filter: { docCategory: 'B' },
      orgName: 'Cong ty TNHH Mau',
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const s1 = wb.getWorksheet('Tổng hợp 3 chiều VND');
    const s2 = wb.getWorksheet('Chi tiết đối chiếu');
    expect(s1).toBeDefined();
    expect(s2).toBeDefined();
    // Sheet 2 header col 16 is docCategory
    expect(s2?.getRow(1).getCell(16).value).toBe('Nhóm chứng từ (A/B/C/D)');
    const categoriesWritten = [s2?.getRow(2).getCell(16).value, s2?.getRow(3).getCell(16).value];
    expect(categoriesWritten).toContain('Nhóm A - HĐĐT / Máy tính tiền (3 chiều CQT)');
    expect(categoriesWritten).toContain('Nhóm B - Chứng từ nộp NSNN / thuế, phí');
  });
});
