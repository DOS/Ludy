// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 39-4b (#13900) pure HTKK draft XML suite (01/CNKD & 03/TNDN only;
// 05/QTT-TNCN strictly out of scope per #2535/#2536).
import { describe, expect, it } from 'vitest';
import type { FinanceCitEstimate, HouseholdCnkd } from '@ludy/kernel-contract';
import {
  HTKK_DRAFT_BANNER_VI,
  HTKK_DRAFT_EXCLUDED_FORMS,
  HTKK_DRAFT_SUPPORTED_FORMS,
  HtkkDraftOutOfScopeError,
  assertHtkkDraftFormSupported,
  buildHtkkDraft01Cnkd,
  buildHtkkDraft03Tndn,
  buildHtkkDraftFileName,
} from '../src/domain/htkk-draft-suite.ts';

const baseCnkd = (over: Partial<HouseholdCnkd> = {}): HouseholdCnkd => ({
  method: 'percentage',
  pitHeld: false,
  period: { year: 2026, quarter: 3, from: '2026-07-01', to: '2026-09-30', dueDate: '2026-11-02' },
  household: {
    name: 'Hộ Kinh Doanh <Test & "Co">\'s',
    taxCode: '0123456789',
    representativeName: 'Nguyễn Văn A',
  },
  form: { form: '01/CNKD', version: '2026.1', name: 'Tờ khai 01/CNKD', status: 'commentary' },
  revenue: '120000000',
  lines: [
    { trade: 'goods', revenue: '100000000', vatPercent: '1', pitPercent: '0.5', vat: '1000000', pit: '500000' },
    { trade: 'services', revenue: '20000000', vatPercent: '5', pitPercent: '2', vat: '1000000', pit: '400000' },
  ],
  unassigned: '0',
  totals: { revenue: '120000000', vat: '2000000', pit: '900000', tax: '2900000' },
  vatCut: { answer: 'no', percent: '20', applied: false, lines: [], total: null, ifEligible: null },
  yearToDate: {
    year: 2026,
    revenueToDate: '1200000000',
    revenueBefore: '1080000000',
    threshold: { amount: '1000000000', effectiveFrom: '2026-01-01', status: 'confirmed' },
    crossed: true,
    deductionTrade: 'goods',
    deductionAllocation: [{ trade: 'goods', amount: '1000000000' }],
    deductionMode: 'default',
    deductionNeeded: false,
    deductionShort: false,
    payable: {
      vatBefore: '2000000',
      vatCut: '0',
      vat: '2000000',
      pitBefore: '900000',
      pitCut: '270000',
      pit: '630000',
    },
    pitCut: { percent: '30', ceiling: '10000000000', applied: true, status: 'confirmed' },
  },
  withheld: { total: '300000', settlements: [] },
  platformWithheldRevenue: '30000000',
  exempt: '0',
  due: '2600000',
  overpaid: '0',
  unconfirmed: [{ kind: 'form', key: '01/CNKD 2026.1', effectiveFrom: '2026-01-01' }],
  commentary: true,
  ...over,
});

const baseCitEstimate = (over: Partial<FinanceCitEstimate> = {}): FinanceCitEstimate => ({
  quarter: '2026-Q4',
  legalEntityId: '00000000-0000-4000-8000-000000000001',
  year: 2026,
  from: '2026-01-01',
  to: '2026-12-31',
  quarterEnded: true,
  calendarYear: true,
  empty: false,
  profitYtd: '500000000',
  profitQuarter: '150000000',
  rate: {
    percent: '17',
    basis: 'reduced_17',
    priorYearRevenue: '8000000000',
    revenueSource: 'books',
    scaledMonths: null,
    unscaledRevenue: null,
    priorYearParts: { sales: '8000000000', deductions: '0', financial: '0', other: '0' },
    source: 'Luật 67/2025/QH15 Điều 10 khoản 3',
  },
  estimateYtd: '85000000',
  estimateQuarter: '25500000',
  booked: { debit: '40000000', credit: '60000000', balance: '20000000', priorYearTrueUps: '0' },
  toBook: '25000000',
  notCounted: ['non_deductible', 'incentives', 'loss_carry_forward', 'related_party', 'excluded_income'],
  inputs: {
    thisYear: {
      foundedOn: null,
      filedRevenue: null,
      expectedRevenue: null,
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    },
    priorYear: {
      foundedOn: null,
      filedRevenue: null,
      expectedRevenue: null,
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    },
  },
  ...over,
});

describe('HTKK draft suite scope guard (#13900, #2535, #2536)', () => {
  it('supports only 01/CNKD and 03/TNDN and excludes 05/QTT-TNCN', () => {
    expect(HTKK_DRAFT_SUPPORTED_FORMS).toEqual(['01/CNKD', '03/TNDN']);
    expect(() => assertHtkkDraftFormSupported('01/CNKD')).not.toThrow();
    expect(() => assertHtkkDraftFormSupported('03/TNDN')).not.toThrow();
    expect(() => assertHtkkDraftFormSupported('05/QTT-TNCN')).toThrow(HtkkDraftOutOfScopeError);
    expect(() => assertHtkkDraftFormSupported('05/QTT-TNCN')).toThrow(/#2535/);
    expect(() => assertHtkkDraftFormSupported('05/QTT-TNCN')).toThrow(/#2536/);
    expect(HTKK_DRAFT_EXCLUDED_FORMS.some((f) => f.form === '05/QTT-TNCN')).toBe(true);
  });

  it('sanitizes draft XML filenames strictly', () => {
    expect(buildHtkkDraftFileName('01/CNKD', '0123456789-001', '2026-Q3')).toBe(
      'HTKK_01CNKD_BAN_NHAP_0123456789-001_2026-Q3.xml',
    );
    expect(buildHtkkDraftFileName('03/TNDN', '../0123456789', '2026')).toBe(
      'HTKK_03TNDN_BAN_NHAP_0123456789_2026.xml',
    );
  });
});

describe('buildHtkkDraft01Cnkd', () => {
  it('emits clearly labeled BAN NHAP XML with strict escaping and decimal.js precision', () => {
    const out = buildHtkkDraft01Cnkd(baseCnkd(), {
      today: '2026-10-15',
      address: '123 Lê Lợi <script>&"\'\u0000',
    });

    expect(out.status).toBe('draft');
    expect(out.hasData).toBe(true);
    expect(out.humanReviewRequired).toBe(true);
    expect(out.autoSigned).toBe(false);
    expect(out.autoFiled).toBe(false);
    expect(out.draftBanner).toBe(HTKK_DRAFT_BANNER_VI);
    expect(out.xmlSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out.xmlContent).toContain('<!-- BAN NHAP (DRAFT)');
    expect(out.xmlContent).toContain('<trangThaiHoSo>BAN_NHAP</trangThaiHoSo>');
    expect(out.xmlContent).toContain('<maTKhai>954</maTKhai>');
    // Strict XML escaping and control character stripping
    expect(out.xmlContent).toContain('&lt;Test &amp; &quot;Co&quot;&gt;&apos;s');
    expect(out.xmlContent).toContain('&lt;script&gt;&amp;&quot;&apos;');
    expect(out.xmlContent).not.toContain('<script>');
    expect(out.xmlContent).not.toContain('\u0000');
    // Bucket mapping & #6781 PIT before Decree 398 cut (payable vs memo gross)
    expect(out.indicators.ct28Revenue).toBe('100000000');
    expect(out.indicators.ct29Revenue).toBe('20000000');
    expect(out.indicators.ct33TotalRevenue).toBe('120000000');
    expect(out.indicators.periodVatPayable).toBe('2000000');
    expect(out.indicators.periodPitBeforeDecree398).toBe('900000');
    expect(out.indicators.periodTotalTaxPayable).toBe('2900000');
    expect(out.indicators.ct33TotalTaxMemoBeforeThreshold).toBe('2900000');
    expect(out.indicators.taxDue).toBe('2600000');
    expect(out.warnings).toContain('decree_398_pit_cut_filed_separately');
    expect(out.warnings).toContain('platform_withheld_revenue_memo_only');
    expect(out.warnings).toContain('unconfirmed_rates_or_form');
  });

  it('distinguishes gross line memos from period payable when under threshold or with VAT cut', () => {
    const under = buildHtkkDraft01Cnkd(
      baseCnkd({
        yearToDate: {
          ...baseCnkd().yearToDate,
          revenueToDate: '500000000',
          revenueBefore: '380000000',
          crossed: false,
          payable: { vatBefore: '0', vatCut: '0', vat: '0', pitBefore: '0', pitCut: '0', pit: '0' },
          pitCut: null,
        },
        withheld: { total: '0', settlements: [] },
        due: '0',
      }),
      { today: '2026-10-15' },
    );
    expect(under.status).toBe('draft');
    expect(under.indicators.exemptByThreshold).toBe('1');
    expect(under.indicators.periodVatPayable).toBe('0');
    expect(under.indicators.periodPitBeforeDecree398).toBe('0');
    expect(under.indicators.periodTotalTaxPayable).toBe('0');
    expect(under.indicators.ct33TotalTaxMemoBeforeThreshold).toBe('2900000');
    expect(under.warnings).toContain('cnkd_line_tax_is_before_threshold_and_vat_cut');

    const vatCut = buildHtkkDraft01Cnkd(
      baseCnkd({
        yearToDate: {
          ...baseCnkd().yearToDate,
          payable: { vatBefore: '2000000', vatCut: '400000', vat: '1600000', pitBefore: '900000', pitCut: '0', pit: '900000' },
          pitCut: null,
        },
        withheld: { total: '0', settlements: [] },
        due: '2500000',
      }),
      { today: '2026-10-15' },
    );
    expect(vatCut.indicators.periodVatPayable).toBe('1600000');
    expect(vatCut.indicators.periodTotalTaxPayable).toBe('2500000');
    expect(vatCut.warnings).toContain('cnkd_line_tax_is_before_threshold_and_vat_cut');
  });

  it('returns honest no_data state on empty household period (#13707)', () => {
    const empty = baseCnkd({
      revenue: '0',
      lines: [{ trade: 'goods', revenue: '0', vatPercent: '1', pitPercent: '0.5', vat: '0', pit: '0' }],
      totals: { revenue: '0', vat: '0', pit: '0', tax: '0' },
      household: { name: 'Hộ Trống', taxCode: null, representativeName: null },
      withheld: { total: '0', settlements: [] },
      platformWithheldRevenue: '0',
      yearToDate: {
        year: 2026,
        revenueToDate: '0',
        revenueBefore: '0',
        threshold: { amount: '1000000000', effectiveFrom: '2026-01-01', status: 'confirmed' },
        crossed: false,
        deductionTrade: null,
        deductionAllocation: [],
        deductionMode: null,
        deductionNeeded: false,
        deductionShort: false,
        payable: { vatBefore: '0', vatCut: '0', vat: '0', pitBefore: '0', pitCut: '0', pit: '0' },
        pitCut: null,
      },
    });
    const out = buildHtkkDraft01Cnkd(empty, { today: '2026-10-15' });
    expect(out.status).toBe('no_data');
    expect(out.hasData).toBe(false);
    expect(out.xmlContent).toBeNull();
    expect(out.xmlSha256).toBeNull();
  });

  it('blocks when income-method PIT is held or revenue is unassigned', () => {
    const held = buildHtkkDraft01Cnkd(baseCnkd({ pitHeld: true }), { today: '2026-10-15' });
    expect(held.status).toBe('blocked');
    expect(held.blockReason).toBe('pit_held');
    expect(held.xmlContent).toBeNull();

    const unassigned = buildHtkkDraft01Cnkd(baseCnkd({ totals: null }), { today: '2026-10-15' });
    expect(unassigned.status).toBe('blocked');
    expect(unassigned.blockReason).toBe('unassigned_revenue');
    expect(unassigned.xmlContent).toBeNull();

    const missingTaxCode = buildHtkkDraft01Cnkd(
      baseCnkd({ household: { name: 'Hộ Thiếu MST', taxCode: 'bad-mst', representativeName: null } }),
      { today: '2026-10-15' },
    );
    expect(missingTaxCode.status).toBe('blocked');
    expect(missingTaxCode.blockReason).toBe('tax_code_required');
  });
});

describe('buildHtkkDraft03Tndn', () => {
  it('computes 03/TNDN indicators with decimal.js, attaches 01/TNDN memo only, and marks BAN NHAP', () => {
    const out = buildHtkkDraft03Tndn(
      baseCitEstimate(),
      { name: 'Công ty TNHH <An & Phát>', taxCode: '0312345678', address: 'Quận 1, TP.HCM' },
      {
        today: '2027-01-10',
        adjustments: {
          nonDeductibleExpenses: '10000000',
          otherAdjustmentsIncrease: '5000000',
          adjustmentsDecrease: '2000000',
          lossCarryForward: '13000000',
          scienceTechFund: '999999999', // capped to 10% of ctC4 (500,000,000 -> 50,000,000)
        },
        form01TndnMemo: { rowCount: 3, totalAmount: '7500000', missingSellerInfoCount: 1, truncated: false },
      },
    );

    expect(out.status).toBe('draft');
    expect(out.hasData).toBe(true);
    expect(out.xmlContent).toContain('<!-- BAN NHAP (DRAFT)');
    expect(out.xmlContent).toContain('<trangThaiHoSo>BAN_NHAP</trangThaiHoSo>');
    expect(out.xmlContent).toContain('<maTKhai>892</maTKhai>');
    expect(out.xmlContent).toContain('Công ty TNHH &lt;An &amp; Phát&gt;');
    expect(out.xmlContent).toContain('<PL_01_TNDN_GHI_CHU>');
    // Arithmetic: A1=500M, B1=15M, B8=2M => B13=C1=513M, C3a=13M => C4=500M, C6 capped at 50M => C7=450M
    expect(out.indicators.ctA1).toBe('500000000');
    expect(out.indicators.ctB1).toBe('15000000');
    expect(out.indicators.ctB13).toBe('513000000');
    expect(out.indicators.ctC4).toBe('500000000');
    expect(out.indicators.ctC6).toBe('50000000');
    expect(out.indicators.ctC7).toBe('450000000');
    expect(out.indicators.ctC9).toBe('17');
    expect(out.indicators.ctC10).toBe('76500000');
    expect(out.indicators.ctE).toBe('76500000');
    expect(out.indicators.ctG1).toBe('40000000');
    expect(out.indicators.ctG).toBe('36500000');
    expect(out.indicators.ctH).toBe('61200000');
    expect(out.indicators.ctHShortfall).toBe('21200000');
    expect(out.taxPayableAmount).toBe('36500000');
    expect(out.warnings).toContain('form_01_tndn_attached_as_memo_only');
    expect(out.warnings).toContain('form_01_tndn_missing_seller_info');
    expect(out.warnings).toContain('decree_91_80pct_provisional_shortfall');
  });

  it('returns honest no_data state on empty company books (#13707)', () => {
    const out = buildHtkkDraft03Tndn(
      baseCitEstimate({ empty: true, profitYtd: '0', estimateYtd: '0' }),
      { name: 'Công ty Mới', taxCode: null },
      { today: '2026-12-31' },
    );
    expect(out.status).toBe('no_data');
    expect(out.hasData).toBe(false);
    expect(out.xmlContent).toBeNull();
  });

  it('blocks ctC12 incentive exemption without explicit human confirmation', () => {
    const out = buildHtkkDraft03Tndn(
      baseCitEstimate(),
      { name: 'Công ty A', taxCode: '0312345678' },
      {
        today: '2027-01-10',
        adjustments: { citExemptionReduction: '5000000', incentiveHumanConfirmed: false },
      },
    );
    expect(out.status).toBe('blocked');
    expect(out.blockReason).toBe('incentive_unconfirmed');
    expect(out.xmlContent).toBeNull();
  });

  it('blocks when an indicator exceeds the 14-digit HTKK amount limit', () => {
    const out = buildHtkkDraft03Tndn(
      baseCitEstimate({ profitYtd: '999999999999999' }),
      { name: 'Công ty Lớn', taxCode: '0312345678' },
      { today: '2027-01-10' },
    );
    expect(out.status).toBe('blocked');
    expect(out.blockReason).toBe('amount_overflow');
    expect(out.xmlContent).toBeNull();
  });

  it('requires completed Q4 calendar year for 03/TNDN annual draft XML', () => {
    const q3 = buildHtkkDraft03Tndn(
      baseCitEstimate({ quarter: '2026-Q3', to: '2026-09-30', quarterEnded: true }),
      { name: 'Công ty A', taxCode: '0312345678' },
      { today: '2026-10-15' },
    );
    expect(q3.status).toBe('blocked');
    expect(q3.blockReason).toBe('full_year_required');
    expect(q3.xmlContent).toBeNull();

    const nonCalendar = buildHtkkDraft03Tndn(
      baseCitEstimate({ calendarYear: false }),
      { name: 'Công ty B', taxCode: '0312345678' },
      { today: '2027-01-10' },
    );
    expect(nonCalendar.status).toBe('blocked');
    expect(nonCalendar.blockReason).toBe('non_calendar_fiscal_year');
    expect(nonCalendar.xmlContent).toBeNull();
  });

  it('uses separate Jan 30 (ctH) and Mar 31 (ctG1) cutoffs and warns on unattributed post-year-end debits', () => {
    const out = buildHtkkDraft03Tndn(
      baseCitEstimate(),
      { name: 'Công ty C', taxCode: '0312345678' },
      {
        today: '2027-03-31',
        provisionalCitPaidByJan30: '50000000',
        provisionalCitPaid3334: '70000000',
        unattributedPostYearEnd3334Count: 1,
        form01TndnMemo: { rowCount: 500, totalAmount: '90000000', missingSellerInfoCount: 0, truncated: true },
      },
    );
    expect(out.status).toBe('draft');
    expect(out.indicators.ctG1).toBe('70000000');
    expect(out.indicators.ctG).toBe('15000000');
    // ctH = 80% of 85,000,000 = 68,000,000; shortfall against Jan 30 paid (50,000,000) = 18,000,000
    expect(out.indicators.ctH).toBe('68000000');
    expect(out.indicators.ctHShortfall).toBe('18000000');
    expect(out.warnings).toContain('form_01_tndn_truncated_partial_total');
    expect(out.warnings).toContain('post_year_end_3334_unattributed');
    expect(out.warnings).not.toContain('provisional_cit_paid_uses_raw_3334_debit');
  });
});
