// SPDX-License-Identifier: AGPL-3.0-only
// Pure HTKK draft XML suite for 01/CNKD (household business) and 03/TNDN (corporate CIT) (Wave 39-4b, #13900):
// - Every generated XML is clearly labeled BAN NHAP (DRAFT) for human review and manual HTKK/eTax entry.
// - Strict XML escaping via ./xml.ts (zero tag/CDATA/entity injection, illegal XML 1.0 control chars stripped).
// - Strict decimal.js arithmetic (zero JS floats for monetary amounts), 14-digit HTKK_AMOUNT_LIMIT enforced.
// - Honest #13707 no_data state on empty orgs (never fabricates zero-value XML drafts).
// - 05/QTT-TNCN HTKK XML is explicitly OUT OF SCOPE (gated on #2535 accountant sign-off and #2536 XSD clearance).
// - Zero DB, zero network, zero GDT credentials or direct filing (ADR-0036 O3).
import { createHash } from 'node:crypto';
import {
  HTKK_DRAFT_BANNER_VI,
  HTKK_DRAFT_EXCLUDED_FORMS,
  HTKK_DRAFT_SUPPORTED_FORMS,
  normalizeTaxCode,
  type FinanceCitEstimate,
  type HouseholdCnkd,
  type HtkkDraftBlockReason,
  type HtkkDraftForm01TndnMemo,
  type HtkkDraftSupportedForm,
  type HtkkDraftXmlOut,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { HTKK_AMOUNT_LIMIT, HtkkAmountError } from './vat-01gtgt-xml.ts';
import { el, serializeXml, type XmlElement } from './xml.ts';

export { HTKK_DRAFT_BANNER_VI, HTKK_DRAFT_EXCLUDED_FORMS, HTKK_DRAFT_SUPPORTED_FORMS };

export const HTKK_DRAFT_NAMESPACE = 'http://kekhaithue.gdt.gov.vn/TKhaiThue';
export const HTKK_DRAFT_XSI_NAMESPACE = 'http://www.w3.org/2001/XMLSchema-instance';
export const HTKK_DRAFT_XML_CONTENT_TYPE = 'application/xml; charset=utf-8' as const;
export const HTKK_DRAFT_COMMENT_BANNER =
  'BAN NHAP (DRAFT) - KHONG NOP TRUC TIEP LEN CONG THUE / eTax. CAN KE TOAN RA SOAT VA KY SO.';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WHOLE_DONG_RE = /^\d{1,14}$/;
const CIT_PROVISIONAL_MIN_RATIO = '0.80';

const CNKD_FORM_META = {
  formCode: '954',
  formName: 'Tờ khai thuế đối với hộ kinh doanh, cá nhân kinh doanh (Mẫu 01/CNKD) [BẢN NHÁP]',
  formBasis: '(Tham chiếu Thông tư số 40/2021/TT-BTC và Nghị định số 68/2026/NĐ-CP - BẢN NHÁP)',
  xmlVersion: '2.1.2-draft',
} as const;

const CIT03_FORM_META = {
  formCode: '892',
  formName: 'Tờ khai quyết toán thuế thu nhập doanh nghiệp (Mẫu 03/TNDN) [BẢN NHÁP]',
  formBasis: '(Tham chiếu Thông tư số 80/2021/TT-BTC và Luật số 67/2025/QH15 - BẢN NHÁP)',
  xmlVersion: '2.1.2-draft',
} as const;

const EXCLUDED_LIST = HTKK_DRAFT_EXCLUDED_FORMS.map((item) => ({
  form: item.form,
  gatedOn: [...item.gatedOn],
  reason: item.reason,
}));

export class HtkkDraftOutOfScopeError extends Error {
  readonly form: string;
  constructor(form: string) {
    super(
      form === '05/QTT-TNCN'
        ? 'HTKK XML draft for 05/QTT-TNCN is out of scope (gated on #2535 accountant sign-off and #2536 official HTKK XSD clearance).'
        : `HTKK XML draft form is not supported: ${form}`,
    );
    this.name = 'HtkkDraftOutOfScopeError';
    this.form = form;
  }
}

/**
 * Throws HtkkDraftOutOfScopeError for 05/QTT-TNCN (#2535/#2536) or any form outside ['01/CNKD', '03/TNDN'].
 */
export function assertHtkkDraftFormSupported(form: string): asserts form is HtkkDraftSupportedForm {
  if (!(HTKK_DRAFT_SUPPORTED_FORMS as readonly string[]).includes(form)) {
    throw new HtkkDraftOutOfScopeError(form);
  }
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function normalizeToken(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeValidTaxCode(value: string | null | undefined): string | null {
  return normalizeTaxCode(value);
}

function roundWholeDong(value: DecimalValue): DecimalValue {
  return value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

function formatHtkkDong(indicator: string, value: DecimalValue): string {
  const rounded = roundWholeDong(value);
  if (rounded.abs().greaterThan(HTKK_AMOUNT_LIMIT)) {
    throw new HtkkAmountError(indicator, rounded.toFixed(0));
  }
  return rounded.plus(0).toFixed(0);
}

function parseOptionalWholeDong(label: string, raw: string | undefined): DecimalValue {
  if (raw === undefined || raw.trim() === '') return money(0);
  const trimmed = raw.trim();
  if (!WHOLE_DONG_RE.test(trimmed)) {
    throw new Error(`Invalid whole non-negative dong amount for ${label}: ${trimmed}`);
  }
  return money(trimmed);
}

function ddMmYyyy(isoDate: string): string {
  return `${isoDate.slice(8, 10)}/${isoDate.slice(5, 7)}/${isoDate.slice(0, 4)}`;
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^0-9A-Za-z_-]/g, '') || 'unknown';
}

export function buildHtkkDraftFileName(
  formCode: HtkkDraftSupportedForm,
  taxCode: string,
  periodLabel: string,
): string {
  const prefix = formCode === '01/CNKD' ? 'HTKK_01CNKD_BAN_NHAP' : 'HTKK_03TNDN_BAN_NHAP';
  return `${prefix}_${sanitizeFileSegment(taxCode)}_${sanitizeFileSegment(periodLabel)}.xml`;
}

function injectDraftComment(xml: string): string {
  const decl = '<?xml version="1.0" encoding="UTF-8"?>\n';
  const comment = `<!-- ${HTKK_DRAFT_COMMENT_BANNER} -->\n`;
  if (xml.startsWith(decl)) {
    return `${decl}${comment}${xml.slice(decl.length)}`;
  }
  return `${comment}${xml}`;
}

function buildEnvelope(params: {
  formCode: string;
  formName: string;
  formBasis: string;
  xmlVersion: string;
  periodKind: 'M' | 'Q' | 'Y';
  periodKey: string;
  fromDate: string;
  toDate: string;
  fromMonth: string;
  toMonth: string;
  today: string;
  taxCode: string;
  taxpayerName: string;
  taxpayerAddress?: string | null | undefined;
  mainChildren: readonly XmlElement[];
  appendices?: readonly XmlElement[] | undefined;
}): string {
  const general = el('TTinChung', [
    el('TTinDVu', [
      el('maDVu', 'LUDY'),
      el('tenDVu', 'Ludy'),
      el('pbanDVu', '1.0'),
      el('ttinNhaCCapDVu', HTKK_DRAFT_BANNER_VI),
    ]),
    el('TTinTKhaiThue', [
      el('TKhaiThue', [
        el('maTKhai', params.formCode),
        el('tenTKhai', params.formName),
        el('moTaBMau', params.formBasis),
        el('pbanTKhaiXML', params.xmlVersion),
        el('loaiTKhai', 'C'),
        el('soLan', '0'),
        el('KyKKhaiThue', [
          el('kieuKy', params.periodKind),
          el('kyKKhai', params.periodKey),
          el('kyKKhaiTuNgay', ddMmYyyy(params.fromDate)),
          el('kyKKhaiDenNgay', ddMmYyyy(params.toDate)),
          el('kyKKhaiTuThang', params.fromMonth),
          el('kyKKhaiDenThang', params.toMonth),
        ]),
        el('maCQTNoiNop', ''),
        el('tenCQTNoiNop', ''),
        el('ngayLapTKhai', params.today),
        el('GiaHan', [el('maLyDoGiaHan', ''), el('lyDoGiaHan', '')]),
        el('nguoiKy', ''),
        el('ngayKy', params.today),
        el('nganhNgheKD', ''),
      ]),
      el('NNT', [
        el('mst', params.taxCode),
        el('tenNNT', normalizeToken(params.taxpayerName)),
        el('dchiNNT', normalizeToken(params.taxpayerAddress)),
        el('phuongXa', ''),
        el('maHuyenNNT', ''),
        el('tenHuyenNNT', ''),
        el('maTinhNNT', ''),
        el('tenTinhNNT', ''),
        el('dthoaiNNT', ''),
        el('faxNNT', ''),
        el('emailNNT', ''),
      ]),
    ]),
  ]);

  const hsoChildren: XmlElement[] = [
    general,
    el('CTieuTKhaiChinh', [
      el('trangThaiHoSo', 'BAN_NHAP'),
      el('ghiChuBanNhap', HTKK_DRAFT_BANNER_VI),
      ...params.mainChildren,
    ]),
  ];
  if (params.appendices && params.appendices.length > 0) {
    hsoChildren.push(el('PLuc', params.appendices));
  }

  const rawXml = serializeXml(
    el(
      'HSoThueDTu',
      [el('HSoKhaiThue', hsoChildren, [['id', 'ID_1']])],
      [
        ['xmlns', HTKK_DRAFT_NAMESPACE],
        ['xmlns:xsi', HTKK_DRAFT_XSI_NAMESPACE],
      ],
    ),
  );
  return injectDraftComment(rawXml);
}

function emptyDraftResult(params: {
  formCode: HtkkDraftSupportedForm;
  status: 'no_data' | 'blocked';
  periodLabel: string;
  fiscalYear: number;
  taxCode: string | null;
  taxpayerName: string | null;
  blockReason: HtkkDraftBlockReason | null;
  warnings?: string[];
  form01TndnMemo?: HtkkDraftForm01TndnMemo | null;
}): HtkkDraftXmlOut {
  return {
    formCode: params.formCode,
    status: params.status,
    hasData: false,
    draftBanner: HTKK_DRAFT_BANNER_VI,
    humanReviewRequired: true,
    autoSigned: false,
    autoFiled: false,
    periodLabel: params.periodLabel,
    fiscalYear: params.fiscalYear,
    taxCode: params.taxCode,
    taxpayerName: params.taxpayerName,
    fileName: null,
    contentType: HTKK_DRAFT_XML_CONTENT_TYPE,
    xmlContent: null,
    xmlSha256: null,
    byteSize: 0,
    taxPayableAmount: null,
    blockReason: params.blockReason,
    warnings: params.warnings ?? [],
    outOfScopeForms: EXCLUDED_LIST,
    indicators: {},
    form01TndnMemo: params.form01TndnMemo ?? null,
  };
}

// =============================================================================
// 1. 01/CNKD Household Business Draft HTKK XML
// =============================================================================

type CnkdBucket = 'ct28' | 'ct29' | 'ct30' | 'ct31' | 'ct32';

const TRADE_TO_CNKD_BUCKET: Readonly<Record<string, CnkdBucket>> = Object.freeze({
  goods: 'ct28',
  services: 'ct29',
  digital_content: 'ct29',
  catering: 'ct30',
  asset_rental_agents: 'ct31',
  property_rental: 'ct31',
  other: 'ct32',
});

export interface HtkkDraft01CnkdOptions {
  today: string;
  address?: string | null | undefined;
}

/**
 * Generates a clearly marked BAN NHAP HTKK XML draft for 01/CNKD reusing Ludy's HouseholdCnkd worksheet.
 * Strictly preserves #13707 no_data state, #6781 (PIT stays before Decree 398 cut), #6784 (income-method
 * PIT held), and decimal.js precision.
 */
export function buildHtkkDraft01Cnkd(
  sheet: HouseholdCnkd,
  options: HtkkDraft01CnkdOptions,
): HtkkDraftXmlOut {
  if (!ISO_DATE_RE.test(options.today)) {
    throw new Error(`not a date: ${JSON.stringify(options.today)}`);
  }

  const isMonthly = sheet.period.month !== undefined;
  const periodLabel = isMonthly
    ? `${sheet.period.year}-${String(sheet.period.month).padStart(2, '0')}`
    : `${sheet.period.year}-Q${sheet.period.quarter ?? 1}`;
  const taxCode = sheet.household.taxCode ? sheet.household.taxCode.trim() : null;
  const taxpayerName = normalizeToken(sheet.household.name) || null;
  const warnings: string[] = [];

  if (sheet.commentary) warnings.push('unconfirmed_rates_or_form');

  // Honest #13707 no_data state when org/entity has zero revenue, zero withheld tax, and zero YTD activity.
  const hasAnyRevenue = !money(sheet.revenue).isZero() || sheet.lines.some((l) => !money(l.revenue).isZero());
  const hasWithheld = !money(sheet.withheld.total).isZero();
  const hasYtdRevenue = !money(sheet.yearToDate.revenueToDate).isZero();
  if (!hasAnyRevenue && !hasWithheld && !hasYtdRevenue) {
    return emptyDraftResult({
      formCode: '01/CNKD',
      status: 'no_data',
      periodLabel,
      fiscalYear: sheet.period.year,
      taxCode,
      taxpayerName,
      blockReason: null,
      warnings: [...warnings, 'no_activity_in_period'],
    });
  }

  if (sheet.pitHeld === true) {
    return emptyDraftResult({
      formCode: '01/CNKD',
      status: 'blocked',
      periodLabel,
      fiscalYear: sheet.period.year,
      taxCode,
      taxpayerName,
      blockReason: 'pit_held',
      warnings: [...warnings, 'income_method_provisional_pit_held'],
    });
  }

  if (sheet.totals === null) {
    return emptyDraftResult({
      formCode: '01/CNKD',
      status: 'blocked',
      periodLabel,
      fiscalYear: sheet.period.year,
      taxCode,
      taxpayerName,
      blockReason: 'unassigned_revenue',
      warnings,
    });
  }

  if (!sheet.yearToDate.payable) {
    return emptyDraftResult({
      formCode: '01/CNKD',
      status: 'blocked',
      periodLabel,
      fiscalYear: sheet.period.year,
      taxCode,
      taxpayerName,
      blockReason: sheet.yearToDate.deductionNeeded ? 'deduction_trade_required' : 'ytd_incomplete',
      warnings,
    });
  }

  const normalizedTaxCode = normalizeValidTaxCode(taxCode);
  if (!normalizedTaxCode) {
    return emptyDraftResult({
      formCode: '01/CNKD',
      status: 'blocked',
      periodLabel,
      fiscalYear: sheet.period.year,
      taxCode,
      taxpayerName,
      blockReason: 'tax_code_required',
      warnings,
    });
  }

  if (!taxpayerName) {
    return emptyDraftResult({
      formCode: '01/CNKD',
      status: 'blocked',
      periodLabel,
      fiscalYear: sheet.period.year,
      taxCode,
      taxpayerName: null,
      blockReason: 'taxpayer_name_required',
      warnings,
    });
  }

  const buckets: Record<CnkdBucket, { rev: DecimalValue; vat: DecimalValue; pit: DecimalValue }> = {
    ct28: { rev: money(0), vat: money(0), pit: money(0) },
    ct29: { rev: money(0), vat: money(0), pit: money(0) },
    ct30: { rev: money(0), vat: money(0), pit: money(0) },
    ct31: { rev: money(0), vat: money(0), pit: money(0) },
    ct32: { rev: money(0), vat: money(0), pit: money(0) },
  };

  for (const line of sheet.lines) {
    const key: CnkdBucket = TRADE_TO_CNKD_BUCKET[line.trade] ?? 'ct32';
    buckets[key].rev = buckets[key].rev.plus(money(line.revenue));
    buckets[key].vat = buckets[key].vat.plus(money(line.vat));
    buckets[key].pit = buckets[key].pit.plus(money(line.pit));
  }

  try {
    const indicators: Record<string, string> = {
      phuongPhapTinhThue: 'KE_KHAI',
      ct28Revenue: formatHtkkDong('ct28Revenue', buckets.ct28.rev),
      ct28VatMemoBeforeThreshold: formatHtkkDong('ct28VatMemoBeforeThreshold', buckets.ct28.vat),
      ct28PitMemoBeforeThreshold: formatHtkkDong('ct28PitMemoBeforeThreshold', buckets.ct28.pit),
      ct29Revenue: formatHtkkDong('ct29Revenue', buckets.ct29.rev),
      ct29VatMemoBeforeThreshold: formatHtkkDong('ct29VatMemoBeforeThreshold', buckets.ct29.vat),
      ct29PitMemoBeforeThreshold: formatHtkkDong('ct29PitMemoBeforeThreshold', buckets.ct29.pit),
      ct30Revenue: formatHtkkDong('ct30Revenue', buckets.ct30.rev),
      ct30VatMemoBeforeThreshold: formatHtkkDong('ct30VatMemoBeforeThreshold', buckets.ct30.vat),
      ct30PitMemoBeforeThreshold: formatHtkkDong('ct30PitMemoBeforeThreshold', buckets.ct30.pit),
      ct31Revenue: formatHtkkDong('ct31Revenue', buckets.ct31.rev),
      ct31VatMemoBeforeThreshold: formatHtkkDong('ct31VatMemoBeforeThreshold', buckets.ct31.vat),
      ct31PitMemoBeforeThreshold: formatHtkkDong('ct31PitMemoBeforeThreshold', buckets.ct31.pit),
      ct32Revenue: formatHtkkDong('ct32Revenue', buckets.ct32.rev),
      ct32VatMemoBeforeThreshold: formatHtkkDong('ct32VatMemoBeforeThreshold', buckets.ct32.vat),
      ct32PitMemoBeforeThreshold: formatHtkkDong('ct32PitMemoBeforeThreshold', buckets.ct32.pit),
      ct33TotalRevenue: formatHtkkDong('ct33TotalRevenue', money(sheet.totals.revenue)),
      ct33TotalVatMemoBeforeThreshold: formatHtkkDong('ct33TotalVatMemoBeforeThreshold', money(sheet.totals.vat)),
      ct33TotalPitMemoBeforeThreshold: formatHtkkDong('ct33TotalPitMemoBeforeThreshold', money(sheet.totals.pit)),
      ct33TotalTaxMemoBeforeThreshold: formatHtkkDong('ct33TotalTaxMemoBeforeThreshold', money(sheet.totals.tax)),
      ytdRevenue: formatHtkkDong('ytdRevenue', money(sheet.yearToDate.revenueToDate)),
      ytdThreshold: formatHtkkDong('ytdThreshold', money(sheet.yearToDate.threshold?.amount ?? '0')),
      exemptByThreshold: sheet.yearToDate.crossed ? '0' : '1',
      // Period payable figures from yearToDate.payable (after threshold and Decree 174 VAT cut).
      // Preserve #6781: PIT on 01/CNKD stays BEFORE Decree 398 30% cut (claimed on its own form).
      periodVatPayable: formatHtkkDong('periodVatPayable', money(sheet.yearToDate.payable.vat)),
      periodPitBeforeDecree398: formatHtkkDong('periodPitBeforeDecree398', money(sheet.yearToDate.payable.pitBefore)),
      periodTotalTaxPayable: formatHtkkDong(
        'periodTotalTaxPayable',
        money(sheet.yearToDate.payable.vat).plus(money(sheet.yearToDate.payable.pitBefore)),
      ),
      platformWithheldTax: formatHtkkDong('platformWithheldTax', money(sheet.withheld.total)),
      exemptUnder50k: formatHtkkDong('exemptUnder50k', money(sheet.exempt ?? '0')),
      taxDue: formatHtkkDong('taxDue', money(sheet.due ?? '0')),
      taxOverpaid: formatHtkkDong('taxOverpaid', money(sheet.overpaid ?? '0')),
    };

    if (
      !sheet.yearToDate.crossed ||
      !money(sheet.yearToDate.payable.vat).equals(money(sheet.totals.vat)) ||
      !money(sheet.yearToDate.payable.pitBefore).equals(money(sheet.totals.pit))
    ) {
      warnings.push('cnkd_line_tax_is_before_threshold_and_vat_cut');
    }

    if (!money(sheet.platformWithheldRevenue).isZero()) {
      indicators.platformWithheldRevenueMemo = formatHtkkDong(
        'platformWithheldRevenueMemo',
        money(sheet.platformWithheldRevenue),
      );
      warnings.push('platform_withheld_revenue_memo_only');
    }
    if (sheet.yearToDate.pitCut && !money(sheet.yearToDate.payable.pitCut).isZero()) {
      warnings.push('decree_398_pit_cut_filed_separately');
    }

    const tradeLineElements = sheet.lines.map((line) =>
      el('DongNganhNghe', [
        el('maNganh', line.trade),
        el('doanhThu', formatHtkkDong(`line.${line.trade}.revenue`, money(line.revenue))),
        el('tyLeGTGT', line.vatPercent),
        el('thueGTGTTamTinhTruocNguong', formatHtkkDong(`line.${line.trade}.vat`, money(line.vat))),
        el('tyLeTNCN', line.pitPercent),
        el('thueTNCNTamTinhTruocNguong', formatHtkkDong(`line.${line.trade}.pit`, money(line.pit))),
      ]),
    );

    const periodKey = isMonthly
      ? `${String(sheet.period.month).padStart(2, '0')}/${sheet.period.year}`
      : `${sheet.period.quarter ?? 1}/${sheet.period.year}`;
    const fromMonth = isMonthly
      ? ''
      : `${String(((sheet.period.quarter ?? 1) - 1) * 3 + 1).padStart(2, '0')}/${sheet.period.year}`;
    const toMonth = isMonthly
      ? ''
      : `${String((sheet.period.quarter ?? 1) * 3).padStart(2, '0')}/${sheet.period.year}`;

    const xmlContent = buildEnvelope({
      formCode: CNKD_FORM_META.formCode,
      formName: CNKD_FORM_META.formName,
      formBasis: CNKD_FORM_META.formBasis,
      xmlVersion: CNKD_FORM_META.xmlVersion,
      periodKind: isMonthly ? 'M' : 'Q',
      periodKey,
      fromDate: sheet.period.from,
      toDate: sheet.period.to,
      fromMonth,
      toMonth,
      today: options.today,
      taxCode: normalizedTaxCode,
      taxpayerName,
      taxpayerAddress: options.address,
      mainChildren: [
        ...Object.entries(indicators).map(([k, v]) => el(k, v)),
        el('ChiTietNganhNghe', tradeLineElements),
      ],
    });

    return {
      formCode: '01/CNKD',
      status: 'draft',
      hasData: true,
      draftBanner: HTKK_DRAFT_BANNER_VI,
      humanReviewRequired: true,
      autoSigned: false,
      autoFiled: false,
      periodLabel,
      fiscalYear: sheet.period.year,
      taxCode: normalizedTaxCode,
      taxpayerName,
      fileName: buildHtkkDraftFileName('01/CNKD', normalizedTaxCode, periodLabel),
      contentType: HTKK_DRAFT_XML_CONTENT_TYPE,
      xmlContent,
      xmlSha256: sha256Hex(xmlContent),
      byteSize: Buffer.byteLength(xmlContent, 'utf8'),
      taxPayableAmount: indicators.taxDue ?? '0',
      blockReason: null,
      warnings,
      outOfScopeForms: EXCLUDED_LIST,
      indicators,
      form01TndnMemo: null,
    };
  } catch (err) {
    if (err instanceof HtkkAmountError) {
      return emptyDraftResult({
        formCode: '01/CNKD',
        status: 'blocked',
        periodLabel,
        fiscalYear: sheet.period.year,
        taxCode,
        taxpayerName,
        blockReason: 'amount_overflow',
        warnings: [...warnings, `indicator_overflow:${err.code}`],
      });
    }
    throw err;
  }
}

// =============================================================================
// 2. 03/TNDN Corporate CIT Annual Draft HTKK XML
// =============================================================================

export interface HtkkDraft03TndnTaxpayer {
  name: string;
  taxCode: string | null;
  address?: string | null | undefined;
}

export interface HtkkDraft03TndnAdjustments {
  nonDeductibleExpenses?: string | undefined; // [B4]
  otherAdjustmentsIncrease?: string | undefined; // [B7]
  adjustmentsDecrease?: string | undefined; // [B8] / [B12]
  exemptIncome?: string | undefined; // [C2]
  lossCarryForward?: string | undefined; // [C3a]
  scienceTechFund?: string | undefined; // [C6]
  citExemptionReduction?: string | undefined; // [C12]
  incentiveHumanConfirmed?: boolean | undefined;
  provisionalCitPaid?: string | undefined; // [G1]
}

export interface HtkkDraft03TndnOptions {
  today: string;
  adjustments?: HtkkDraft03TndnAdjustments | undefined;
  form01TndnMemo?: HtkkDraftForm01TndnMemo | null | undefined;
  // Paid by 30 Jan (Decree 91/2022 80% provisional test, ctHShortfall).
  provisionalCitPaidByJan30?: string | undefined;
  // Paid by 31 Mar annual filing deadline (ctG1 / taxPayableAmount).
  provisionalCitPaid3334?: string | undefined;
  // Count of post-year-end (Jan-Mar) 3334 debits lacking explicit tax-year attribution.
  unattributedPostYearEnd3334Count?: number | undefined;
}

/**
 * Generates a clearly marked BAN NHAP HTKK XML draft for 03/TNDN reusing Ludy's FinanceCitEstimate worksheet.
 * Strictly preserves #13707 no_data state, requires human confirmation before applying ctC12 exemptions,
 * treats Form 01/TNDN as memo-only (never auto-adjusts ctB4), and uses decimal.js exclusively.
 */
export function buildHtkkDraft03Tndn(
  estimate: FinanceCitEstimate,
  taxpayer: HtkkDraft03TndnTaxpayer,
  options: HtkkDraft03TndnOptions,
): HtkkDraftXmlOut {
  if (!ISO_DATE_RE.test(options.today)) {
    throw new Error(`not a date: ${JSON.stringify(options.today)}`);
  }

  const periodLabel = String(estimate.year);
  const taxCode = taxpayer.taxCode ? taxpayer.taxCode.trim() : null;
  const taxpayerName = normalizeToken(taxpayer.name) || null;
  const memo = options.form01TndnMemo ?? null;
  const warnings: string[] = ['cit_adjustments_require_accountant_review'];
  if (!estimate.calendarYear) warnings.push('non_calendar_fiscal_year');
  if (!estimate.quarterEnded) warnings.push('period_not_ended');

  // Honest #13707 no_data state when the entity has zero ledger entries up to `estimate.to`
  // and no Form 01/TNDN purchases without invoice.
  const hasMemoRows = memo !== null && memo.rowCount > 0;
  if (estimate.empty && !hasMemoRows) {
    return emptyDraftResult({
      formCode: '03/TNDN',
      status: 'no_data',
      periodLabel,
      fiscalYear: estimate.year,
      taxCode,
      taxpayerName,
      blockReason: null,
      warnings: [...warnings, 'no_activity_in_period'],
      form01TndnMemo: memo,
    });
  }

  if (!estimate.calendarYear) {
    return emptyDraftResult({
      formCode: '03/TNDN',
      status: 'blocked',
      periodLabel,
      fiscalYear: estimate.year,
      taxCode,
      taxpayerName,
      blockReason: 'non_calendar_fiscal_year',
      warnings,
      form01TndnMemo: memo,
    });
  }

  if (!estimate.quarter.endsWith('-Q4') || !estimate.quarterEnded) {
    return emptyDraftResult({
      formCode: '03/TNDN',
      status: 'blocked',
      periodLabel,
      fiscalYear: estimate.year,
      taxCode,
      taxpayerName,
      blockReason: 'full_year_required',
      warnings,
      form01TndnMemo: memo,
    });
  }

  const normalizedTaxCode = normalizeValidTaxCode(taxCode);
  if (!normalizedTaxCode) {
    return emptyDraftResult({
      formCode: '03/TNDN',
      status: 'blocked',
      periodLabel,
      fiscalYear: estimate.year,
      taxCode,
      taxpayerName,
      blockReason: 'tax_code_required',
      warnings,
      form01TndnMemo: memo,
    });
  }

  if (!taxpayerName) {
    return emptyDraftResult({
      formCode: '03/TNDN',
      status: 'blocked',
      periodLabel,
      fiscalYear: estimate.year,
      taxCode,
      taxpayerName: null,
      blockReason: 'taxpayer_name_required',
      warnings,
      form01TndnMemo: memo,
    });
  }

  const adj = options.adjustments ?? {};
  const incentiveConfirmed = adj.incentiveHumanConfirmed === true;
  const rawExemption = parseOptionalWholeDong('citExemptionReduction', adj.citExemptionReduction);
  if (rawExemption.gt(0) && !incentiveConfirmed) {
    return emptyDraftResult({
      formCode: '03/TNDN',
      status: 'blocked',
      periodLabel,
      fiscalYear: estimate.year,
      taxCode,
      taxpayerName,
      blockReason: 'incentive_unconfirmed',
      warnings: [...warnings, 'ctC12_requires_human_confirmation'],
      form01TndnMemo: memo,
    });
  }

  try {
    const ctA1 = roundWholeDong(money(estimate.profitYtd));
    const ctB4 = parseOptionalWholeDong('nonDeductibleExpenses', adj.nonDeductibleExpenses);
    const ctB7 = parseOptionalWholeDong('otherAdjustmentsIncrease', adj.otherAdjustmentsIncrease);
    const ctB1 = ctB4.plus(ctB7);
    const ctB12 = parseOptionalWholeDong('adjustmentsDecrease', adj.adjustmentsDecrease);
    const ctB8 = ctB12;
    const ctB13 = ctA1.plus(ctB1).minus(ctB8);

    const ctC1 = ctB13;
    const ctC2 = parseOptionalWholeDong('exemptIncome', adj.exemptIncome);
    const afterExempt = Decimal.max(money(0), ctC1.minus(ctC2));
    const rawLossCarry = parseOptionalWholeDong('lossCarryForward', adj.lossCarryForward);
    const ctC3a = Decimal.min(rawLossCarry, afterExempt);
    const ctC4 = Decimal.max(money(0), afterExempt.minus(ctC3a));

    const rawFund = parseOptionalWholeDong('scienceTechFund', adj.scienceTechFund);
    const maxFund = roundWholeDong(ctC4.times('0.10'));
    const ctC6 = Decimal.min(rawFund, maxFund);
    const ctC7 = Decimal.max(money(0), ctC4.minus(ctC6));

    const ratePercent = money(estimate.rate.percent);
    if (ratePercent.isNegative() || ratePercent.gt(100)) {
      throw new Error(`Invalid CIT rate percent: ${estimate.rate.percent}`);
    }
    const ctC9 = ratePercent.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed();
    const ctC10 = roundWholeDong(ctC7.times(ratePercent).dividedBy(100));

    const ctC12 = Decimal.min(rawExemption, ctC10);
    const ctC16 = Decimal.max(money(0), ctC10.minus(ctC12));
    const ctE = ctC16;

    const ctG1 =
      adj.provisionalCitPaid !== undefined
        ? parseOptionalWholeDong('provisionalCitPaid', adj.provisionalCitPaid)
        : options.provisionalCitPaid3334 !== undefined
          ? Decimal.max(money(0), roundWholeDong(money(options.provisionalCitPaid3334)))
          : Decimal.max(money(0), roundWholeDong(money(estimate.booked.debit)));
    if (adj.provisionalCitPaid === undefined && options.provisionalCitPaid3334 === undefined) {
      warnings.push('provisional_cit_paid_uses_raw_3334_debit');
    }
    if ((options.unattributedPostYearEnd3334Count ?? 0) > 0) {
      warnings.push('post_year_end_3334_unattributed');
    }
    const ctG = ctE.minus(ctG1);
    const taxPayable = Decimal.max(money(0), ctG);

    const ctHBase =
      adj.provisionalCitPaid !== undefined
        ? ctG1
        : options.provisionalCitPaidByJan30 !== undefined
          ? Decimal.max(money(0), roundWholeDong(money(options.provisionalCitPaidByJan30)))
          : ctG1;
    const ctH = roundWholeDong(ctE.times(CIT_PROVISIONAL_MIN_RATIO));
    const ctHShortfall = Decimal.max(money(0), ctH.minus(ctHBase));

    const indicators: Record<string, string> = {
      ctA1: formatHtkkDong('ctA1', ctA1),
      ctB1: formatHtkkDong('ctB1', ctB1),
      ctB4: formatHtkkDong('ctB4', ctB4),
      ctB7: formatHtkkDong('ctB7', ctB7),
      ctB8: formatHtkkDong('ctB8', ctB8),
      ctB12: formatHtkkDong('ctB12', ctB12),
      ctB13: formatHtkkDong('ctB13', ctB13),
      ctC1: formatHtkkDong('ctC1', ctC1),
      ctC2: formatHtkkDong('ctC2', ctC2),
      ctC3a: formatHtkkDong('ctC3a', ctC3a),
      ctC4: formatHtkkDong('ctC4', ctC4),
      ctC6: formatHtkkDong('ctC6', ctC6),
      ctC7: formatHtkkDong('ctC7', ctC7),
      ctC9,
      ctC10: formatHtkkDong('ctC10', ctC10),
      ctC12: formatHtkkDong('ctC12', ctC12),
      ctC16: formatHtkkDong('ctC16', ctC16),
      ctE: formatHtkkDong('ctE', ctE),
      ctG1: formatHtkkDong('ctG1', ctG1),
      ctG: formatHtkkDong('ctG', ctG),
      ctH: formatHtkkDong('ctH', ctH),
      ctHShortfall: formatHtkkDong('ctHShortfall', ctHShortfall),
    };

    if (memo && memo.rowCount > 0) {
      warnings.push('form_01_tndn_attached_as_memo_only');
      if (memo.missingSellerInfoCount > 0) {
        warnings.push('form_01_tndn_missing_seller_info');
      }
      if (memo.truncated) {
        warnings.push('form_01_tndn_truncated_partial_total');
      }
    }
    if (ctHShortfall.gt(0)) {
      warnings.push('decree_91_80pct_provisional_shortfall');
    }

    const appendices: XmlElement[] = [];
    if (memo && memo.rowCount > 0) {
      appendices.push(
        el('PL_01_TNDN_GHI_CHU', [
          el('soDongBangKe', String(memo.rowCount)),
          el('tongGiaTri', formatHtkkDong('form01Tndn.totalAmount', money(memo.totalAmount))),
          el('soDongThieuThongTinNguoiBan', String(memo.missingSellerInfoCount)),
          el('daCatBot', memo.truncated ? '1' : '0'),
        ]),
      );
    }

    const xmlContent = buildEnvelope({
      formCode: CIT03_FORM_META.formCode,
      formName: CIT03_FORM_META.formName,
      formBasis: CIT03_FORM_META.formBasis,
      xmlVersion: CIT03_FORM_META.xmlVersion,
      periodKind: 'Y',
      periodKey: periodLabel,
      fromDate: estimate.from,
      toDate: estimate.to,
      fromMonth: '',
      toMonth: '',
      today: options.today,
      taxCode: normalizedTaxCode,
      taxpayerName,
      taxpayerAddress: taxpayer.address,
      mainChildren: [
        el('nguonThueSuat', estimate.rate.source),
        ...Object.entries(indicators).map(([k, v]) => el(k, v)),
      ],
      appendices,
    });

    return {
      formCode: '03/TNDN',
      status: 'draft',
      hasData: true,
      draftBanner: HTKK_DRAFT_BANNER_VI,
      humanReviewRequired: true,
      autoSigned: false,
      autoFiled: false,
      periodLabel,
      fiscalYear: estimate.year,
      taxCode: normalizedTaxCode,
      taxpayerName,
      fileName: buildHtkkDraftFileName('03/TNDN', normalizedTaxCode, periodLabel),
      contentType: HTKK_DRAFT_XML_CONTENT_TYPE,
      xmlContent,
      xmlSha256: sha256Hex(xmlContent),
      byteSize: Buffer.byteLength(xmlContent, 'utf8'),
      taxPayableAmount: formatHtkkDong('taxPayable', taxPayable),
      blockReason: null,
      warnings,
      outOfScopeForms: EXCLUDED_LIST,
      indicators,
      form01TndnMemo: memo,
    };
  } catch (err) {
    if (err instanceof HtkkAmountError) {
      return emptyDraftResult({
        formCode: '03/TNDN',
        status: 'blocked',
        periodLabel,
        fiscalYear: estimate.year,
        taxCode,
        taxpayerName,
        blockReason: 'amount_overflow',
        warnings: [...warnings, `indicator_overflow:${err.code}`],
        form01TndnMemo: memo,
      });
    }
    throw err;
  }
}
