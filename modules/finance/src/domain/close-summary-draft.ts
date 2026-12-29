// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic monthly close executive summary Email and Zalo draft composer (Wave 39-3, Refs #13831).
// Adapted from An Nhan's close-summary-draft pattern (be4a4959) to Ludy:
// - Human copy/review/approval ONLY (status: 'draft', requiresHumanApproval: true, autoSent: false).
// - Strict decimal.js arithmetic and currency formatting (zero JS float math).
// - Respects #13707 empty-org `no_data` semantics.
// - Separates internalWarnings from client-facing Email/Zalo copy and strips control/hidden/link markup.
import { createHash } from 'node:crypto';
import { money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import { formatAmountPlain } from './variance-memo.ts';

export const CLOSE_SUMMARY_DRAFT_SCHEMA_VERSION = 1 as const;
export const CLOSE_SUMMARY_MAX_SUBJECT_LENGTH = 240;

export const CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI =
  'Lưu ý: Bản nháp này cần Giám đốc / kế toán soát xét và phê duyệt trước khi gửi. Hệ thống không tự động gửi tin nhắn hoặc email.';
export const CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_EN =
  'Note: This draft requires owner / accountant review and approval before sending. The system never sends emails or messages automatically.';

export const CLOSE_SUMMARY_DATA_COMPLETENESS = ['complete', 'partial', 'no_data'] as const;
export type CloseSummaryDataCompleteness = (typeof CLOSE_SUMMARY_DATA_COMPLETENESS)[number];

export interface CloseSummaryFinancialInput {
  readonly revenueTotal: string | null;
  readonly cogsOrExpenseTotal: string | null;
  readonly interimProfitLoss: string | null;
  readonly vatPayable: string | null;
  readonly vatCreditCarriedForward: string | null;
  readonly pitPayable: string | null;
  readonly citPayable: string | null;
  readonly fctPayable: string | null;
  readonly totalTaxPayable: string | null;
}

export interface CloseSummaryReviewInput {
  readonly periodLocked: boolean;
  readonly riskBand: 'low_risk' | 'needs_review' | 'high_risk' | 'no_data';
  readonly hardBlockers: number;
  readonly highCount: number;
  readonly mediumCount: number;
  readonly filingStatus: 'not_filed' | 'filed' | 'receipt_stored';
}

export interface CloseSummaryMissingSource {
  readonly code: string;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly messageVi: string;
  readonly messageEn: string;
}

export interface BuildCloseSummaryDraftInput {
  readonly legalEntityId: string;
  readonly period: string;
  readonly currency?: string;
  readonly companyName: string;
  readonly taxCode?: string | null;
  readonly regimeLabel?: string;
  readonly hasData: boolean;
  readonly financials: CloseSummaryFinancialInput;
  readonly review: CloseSummaryReviewInput;
  readonly missingSources?: readonly CloseSummaryMissingSource[];
  readonly highlightsVi?: readonly string[];
  readonly highlightsEn?: readonly string[];
  readonly internalWarningsVi?: readonly string[];
  readonly internalWarningsEn?: readonly string[];
}

export interface CloseSummaryDraftResult {
  readonly schemaVersion: typeof CLOSE_SUMMARY_DRAFT_SCHEMA_VERSION;
  readonly legalEntityId: string;
  readonly period: string;
  readonly currency: string;
  readonly companyName: string;
  readonly taxCode: string | null;
  readonly regimeLabel: string;
  readonly status: 'draft';
  readonly requiresHumanApproval: true;
  readonly autoSent: false;
  readonly dataCompleteness: CloseSummaryDataCompleteness;
  readonly financials: CloseSummaryFinancialInput;
  readonly review: CloseSummaryReviewInput;
  readonly missingSources: readonly CloseSummaryMissingSource[];
  readonly internalWarningsVi: readonly string[];
  readonly internalWarningsEn: readonly string[];
  readonly humanReviewNoticeVi: string;
  readonly humanReviewNoticeEn: string;
  readonly emailSubjectVi: string;
  readonly emailBodyVi: string;
  readonly zaloMessageVi: string;
  readonly emailSubjectEn: string;
  readonly emailBodyEn: string;
  readonly zaloMessageEn: string;
  readonly draftSha256: string;
}

const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((?:https?:\/\/|mailto:|javascript:|data:|vbscript:)[^)]+\)/gi;
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(\s[^>]*)?>/gi;

function sanitizeProse(raw: string, maxLen = 400): string {
  return raw
    .replace(/\p{Cc}/gu, ' ')
    .replace(INVISIBLE_RE, '')
    .replace(MARKDOWN_LINK_RE, '$1')
    .replace(HTML_TAG_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normOrNull(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return canonical(money(trimmed));
}

function isPositiveStr(raw: string | null): boolean {
  if (raw === null) return false;
  const d = money(raw);
  return d.isPositive() && !d.isZero();
}

function riskBandLabelVi(band: CloseSummaryReviewInput['riskBand']): string {
  switch (band) {
    case 'low_risk':
      return 'Rủi ro thấp';
    case 'needs_review':
      return 'Cần rà soát';
    case 'high_risk':
      return 'Rủi ro cao';
    case 'no_data':
      return 'Chưa có dữ liệu';
  }
}

function riskBandLabelEn(band: CloseSummaryReviewInput['riskBand']): string {
  switch (band) {
    case 'low_risk':
      return 'Low risk';
    case 'needs_review':
      return 'Needs review';
    case 'high_risk':
      return 'High risk';
    case 'no_data':
      return 'No data yet';
  }
}

function filingLabelVi(status: CloseSummaryReviewInput['filingStatus']): string {
  switch (status) {
    case 'receipt_stored':
      return 'Đã lưu biên nhận nộp thuế';
    case 'filed':
      return 'Đã đánh dấu nộp tờ khai';
    case 'not_filed':
      return 'Chưa nộp cơ quan thuế';
  }
}

function filingLabelEn(status: CloseSummaryReviewInput['filingStatus']): string {
  switch (status) {
    case 'receipt_stored':
      return 'Filing receipt archived';
    case 'filed':
      return 'Marked as filed';
    case 'not_filed':
      return 'Not yet filed';
  }
}

function formatPeriodLabelVi(period: string): string {
  const [y, m] = period.split('-');
  return y && m ? `tháng ${Number(m)}/${y}` : period;
}

export function buildCloseSummaryDraft(input: BuildCloseSummaryDraftInput): CloseSummaryDraftResult {
  const currency = (input.currency ?? 'VND').trim().toUpperCase() || 'VND';
  const companyName = sanitizeProse(input.companyName, 160) || 'Doanh nghiệp';
  const taxCode = input.taxCode ? sanitizeProse(input.taxCode, 32) || null : null;
  const regimeLabel = sanitizeProse(input.regimeLabel ?? 'TT133', 64) || 'TT133';
  const periodLabelVi = formatPeriodLabelVi(input.period);

  const financials: CloseSummaryFinancialInput = input.hasData
    ? {
        revenueTotal: normOrNull(input.financials.revenueTotal),
        cogsOrExpenseTotal: normOrNull(input.financials.cogsOrExpenseTotal),
        interimProfitLoss: normOrNull(input.financials.interimProfitLoss),
        vatPayable: normOrNull(input.financials.vatPayable),
        vatCreditCarriedForward: normOrNull(input.financials.vatCreditCarriedForward),
        pitPayable: normOrNull(input.financials.pitPayable),
        citPayable: normOrNull(input.financials.citPayable),
        fctPayable: normOrNull(input.financials.fctPayable),
        totalTaxPayable: normOrNull(input.financials.totalTaxPayable),
      }
    : {
        revenueTotal: null,
        cogsOrExpenseTotal: null,
        interimProfitLoss: null,
        vatPayable: null,
        vatCreditCarriedForward: null,
        pitPayable: null,
        citPayable: null,
        fctPayable: null,
        totalTaxPayable: null,
      };

  const missingSources = (input.missingSources ?? []).map((ms) => ({
    code: sanitizeProse(ms.code, 64),
    labelVi: sanitizeProse(ms.labelVi, 120),
    labelEn: sanitizeProse(ms.labelEn, 120),
    messageVi: sanitizeProse(ms.messageVi, 240),
    messageEn: sanitizeProse(ms.messageEn, 240),
  }));

  const dataCompleteness: CloseSummaryDataCompleteness = !input.hasData
    ? 'no_data'
    : missingSources.length > 0
      ? 'partial'
      : 'complete';

  const safeHighlightsVi = (input.highlightsVi ?? []).map((h) => sanitizeProse(h, 240)).filter(Boolean);
  const safeHighlightsEn = (input.highlightsEn ?? []).map((h) => sanitizeProse(h, 240)).filter(Boolean);
  const internalWarningsVi = (input.internalWarningsVi ?? []).map((w) => sanitizeProse(w, 280)).filter(Boolean);
  const internalWarningsEn = (input.internalWarningsEn ?? []).map((w) => sanitizeProse(w, 280)).filter(Boolean);

  const fmtVi = (raw: string) => formatAmountPlain(raw, currency, 'vi');
  const fmtEn = (raw: string) => formatAmountPlain(raw, currency, 'en');

  const emailSubjectVi = sanitizeProse(
    `Tóm tắt đóng sổ kế toán ${periodLabelVi} - ${companyName}`,
    CLOSE_SUMMARY_MAX_SUBJECT_LENGTH,
  );
  const emailSubjectEn = sanitizeProse(
    `Monthly close summary (${input.period}) - ${companyName}`,
    CLOSE_SUMMARY_MAX_SUBJECT_LENGTH,
  );

  if (!input.hasData) {
    const emptyBodyVi = [
      `Kính gửi Anh/Chị Giám đốc ${companyName}${taxCode ? ` (MST: ${taxCode})` : ''},`,
      '',
      `Kỳ kế toán ${periodLabelVi} hiện chưa có dữ liệu sổ cái, hóa đơn hoặc sao kê ngân hàng để lập báo cáo đóng sổ.`,
      '',
      CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI,
    ].join('\n');
    const emptyZaloVi = [
      `TÓM TẮT ĐÓNG SỔ ${periodLabelVi.toUpperCase()} - ${companyName}`,
      taxCode ? `MST: ${taxCode} | Chưa có dữ liệu` : 'Chưa có dữ liệu',
      '',
      'Kỳ này chưa phát sinh dữ liệu kế toán trên hệ thống.',
      '',
      CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI,
    ].join('\n');
    const emptyBodyEn = [
      `Dear ${companyName} leadership${taxCode ? ` (Tax ID: ${taxCode})` : ''},`,
      '',
      `No ledger entries, invoices, or bank statements have been recorded for ${input.period} yet.`,
      '',
      CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_EN,
    ].join('\n');
    const emptyZaloEn = [
      `MONTHLY CLOSE SUMMARY ${input.period} - ${companyName}`,
      taxCode ? `Tax ID: ${taxCode} | No data yet` : 'No data yet',
      '',
      'No accounting data exists for this period yet.',
      '',
      CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_EN,
    ].join('\n');

    const payloadWithoutHash = {
      schemaVersion: CLOSE_SUMMARY_DRAFT_SCHEMA_VERSION,
      legalEntityId: input.legalEntityId.toLowerCase(),
      period: input.period,
      currency,
      companyName,
      taxCode,
      dataCompleteness,
      financials,
      review: input.review,
    };
    const draftSha256 = createHash('sha256')
      .update(JSON.stringify(payloadWithoutHash))
      .digest('hex');

    return {
      schemaVersion: CLOSE_SUMMARY_DRAFT_SCHEMA_VERSION,
      legalEntityId: input.legalEntityId,
      period: input.period,
      currency,
      companyName,
      taxCode,
      regimeLabel,
      status: 'draft',
      requiresHumanApproval: true,
      autoSent: false,
      dataCompleteness,
      financials,
      review: input.review,
      missingSources,
      internalWarningsVi,
      internalWarningsEn,
      humanReviewNoticeVi: CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI,
      humanReviewNoticeEn: CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_EN,
      emailSubjectVi,
      emailBodyVi: emptyBodyVi,
      zaloMessageVi: emptyZaloVi,
      emailSubjectEn,
      emailBodyEn: emptyBodyEn,
      zaloMessageEn: emptyZaloEn,
      draftSha256,
    };
  }

  const pnlVi: string[] = [];
  const pnlEn: string[] = [];
  if (financials.revenueTotal !== null) {
    pnlVi.push(`- Doanh thu thuần: ${fmtVi(financials.revenueTotal)}`);
    pnlEn.push(`- Net revenue: ${fmtEn(financials.revenueTotal)}`);
  }
  if (financials.cogsOrExpenseTotal !== null) {
    pnlVi.push(`- Giá vốn & chi phí: ${fmtVi(financials.cogsOrExpenseTotal)}`);
    pnlEn.push(`- COGS & expenses: ${fmtEn(financials.cogsOrExpenseTotal)}`);
  }
  if (financials.interimProfitLoss !== null) {
    pnlVi.push(`- Lợi nhuận tạm tính: ${fmtVi(financials.interimProfitLoss)}`);
    pnlEn.push(`- Estimated profit/loss: ${fmtEn(financials.interimProfitLoss)}`);
  }
  if (pnlVi.length === 0) {
    pnlVi.push('- Chưa có số liệu doanh thu và chi phí trong kỳ.');
    pnlEn.push('- No revenue or expense figures recorded in this period.');
  }

  const taxVi: string[] = [];
  const taxEn: string[] = [];
  if (financials.vatPayable !== null) {
    taxVi.push(`- Thuế GTGT phải nộp: ${fmtVi(financials.vatPayable)}`);
    taxEn.push(`- VAT payable: ${fmtEn(financials.vatPayable)}`);
  }
  if (isPositiveStr(financials.vatCreditCarriedForward)) {
    taxVi.push(`- Thuế GTGT khấu trừ chuyển kỳ sau: ${fmtVi(financials.vatCreditCarriedForward!)}`);
    taxEn.push(`- Input VAT carried forward: ${fmtEn(financials.vatCreditCarriedForward!)}`);
  }
  if (financials.pitPayable !== null) {
    taxVi.push(`- Thuế TNCN (3335): ${fmtVi(financials.pitPayable)}`);
    taxEn.push(`- PIT payable (3335): ${fmtEn(financials.pitPayable)}`);
  }
  if (financials.citPayable !== null) {
    taxVi.push(`- Thuế TNDN tạm tính (3334): ${fmtVi(financials.citPayable)}`);
    taxEn.push(`- Provisional CIT (3334): ${fmtEn(financials.citPayable)}`);
  }
  if (isPositiveStr(financials.fctPayable)) {
    taxVi.push(`- Thuế nhà thầu (FCT): ${fmtVi(financials.fctPayable!)}`);
    taxEn.push(`- Foreign contractor tax (FCT): ${fmtEn(financials.fctPayable!)}`);
  }
  if (financials.totalTaxPayable !== null) {
    taxVi.push(`- Tổng thuế dự kiến phải nộp: ${fmtVi(financials.totalTaxPayable)}`);
    taxEn.push(`- Total estimated tax payable: ${fmtEn(financials.totalTaxPayable)}`);
  }
  if (taxVi.length === 0) {
    taxVi.push('- Chưa có dữ liệu nghĩa vụ thuế dự kiến.');
    taxEn.push('- No tax liability figures recorded for this period.');
  }

  const missingVi =
    missingSources.length > 0
      ? ['', `Nguồn dữ liệu còn thiếu (${missingSources.length}):`, ...missingSources.map((m) => `- ${m.labelVi}: ${m.messageVi}`)]
      : [];
  const missingEn =
    missingSources.length > 0
      ? ['', `Missing sources (${missingSources.length}):`, ...missingSources.map((m) => `- ${m.labelEn}: ${m.messageEn}`)]
      : [];

  const hiVi =
    safeHighlightsVi.length > 0
      ? ['', 'Lưu ý nổi bật:', ...safeHighlightsVi.map((h, i) => `${i + 1}. ${h}`)]
      : [];
  const hiEn =
    safeHighlightsEn.length > 0
      ? ['', 'Key highlights:', ...safeHighlightsEn.map((h, i) => `${i + 1}. ${h}`)]
      : [];

  const emailBodyVi = [
    `Kính gửi Anh/Chị Giám đốc ${companyName}${taxCode ? ` (MST: ${taxCode})` : ''},`,
    '',
    `Bộ phận kế toán gửi bản tóm tắt kết quả đóng sổ kế toán ${periodLabelVi} (${regimeLabel}):`,
    '',
    '1. Kết quả kinh doanh tạm tính:',
    ...pnlVi,
    '',
    '2. Nghĩa vụ thuế dự kiến:',
    ...taxVi,
    '',
    '3. Tiến độ soát xét hồ sơ:',
    `- Trạng thái khóa sổ: ${input.review.periodLocked ? 'Đã khóa sổ' : 'Chưa khóa sổ'}`,
    `- Mức rủi ro đối chiếu: ${riskBandLabelVi(input.review.riskBand)} (${input.review.hardBlockers} cảnh báo chặn, ${input.review.highCount} cao, ${input.review.mediumCount} trung bình)`,
    `- Tình trạng kê khai: ${filingLabelVi(input.review.filingStatus)}`,
    ...missingVi,
    ...hiVi,
    '',
    CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI,
    '',
    'Trân trọng,',
    'Bộ phận Kế toán',
  ].join('\n');

  const zaloMessageVi = [
    `TÓM TẮT ĐÓNG SỔ ${periodLabelVi.toUpperCase()} - ${companyName}`,
    `${taxCode ? `MST: ${taxCode} | ` : ''}${input.review.periodLocked ? 'Đã khóa sổ' : 'Chưa khóa sổ'} | ${riskBandLabelVi(input.review.riskBand)}`,
    '',
    '1. Kinh doanh tạm tính:',
    ...pnlVi,
    '',
    '2. Thuế dự kiến:',
    ...taxVi,
    ...missingVi,
    ...hiVi,
    '',
    CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI,
  ].join('\n');

  const emailBodyEn = [
    `Dear ${companyName} leadership${taxCode ? ` (Tax ID: ${taxCode})` : ''},`,
    '',
    `Here is the monthly close summary draft for ${input.period} (${regimeLabel}):`,
    '',
    '1. Estimated operating results:',
    ...pnlEn,
    '',
    '2. Estimated tax obligations:',
    ...taxEn,
    '',
    '3. Close & review status:',
    `- Period lock: ${input.review.periodLocked ? 'Locked' : 'Unlocked'}`,
    `- Cross-audit risk: ${riskBandLabelEn(input.review.riskBand)} (${input.review.hardBlockers} blockers, ${input.review.highCount} high, ${input.review.mediumCount} medium)`,
    `- Filing status: ${filingLabelEn(input.review.filingStatus)}`,
    ...missingEn,
    ...hiEn,
    '',
    CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_EN,
    '',
    'Best regards,',
    'Accounting team',
  ].join('\n');

  const zaloMessageEn = [
    `MONTHLY CLOSE SUMMARY ${input.period} - ${companyName}`,
    `${taxCode ? `Tax ID: ${taxCode} | ` : ''}${input.review.periodLocked ? 'Locked' : 'Unlocked'} | ${riskBandLabelEn(input.review.riskBand)}`,
    '',
    '1. Operating results:',
    ...pnlEn,
    '',
    '2. Estimated taxes:',
    ...taxEn,
    ...missingEn,
    ...hiEn,
    '',
    CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_EN,
  ].join('\n');

  const payloadWithoutHash = {
    schemaVersion: CLOSE_SUMMARY_DRAFT_SCHEMA_VERSION,
    legalEntityId: input.legalEntityId.toLowerCase(),
    period: input.period,
    currency,
    companyName,
    taxCode,
    dataCompleteness,
    financials,
    review: input.review,
    missingSources,
    internalWarningsVi,
    internalWarningsEn,
    emailSubjectVi,
    emailBodyVi,
    zaloMessageVi,
    emailSubjectEn,
    emailBodyEn,
    zaloMessageEn,
  };
  const draftSha256 = createHash('sha256')
    .update(JSON.stringify(payloadWithoutHash))
    .digest('hex');

  return {
    schemaVersion: CLOSE_SUMMARY_DRAFT_SCHEMA_VERSION,
    legalEntityId: input.legalEntityId,
    period: input.period,
    currency,
    companyName,
    taxCode,
    regimeLabel,
    status: 'draft',
    requiresHumanApproval: true,
    autoSent: false,
    dataCompleteness,
    financials,
    review: input.review,
    missingSources,
    internalWarningsVi,
    internalWarningsEn,
    humanReviewNoticeVi: CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_VI,
    humanReviewNoticeEn: CLOSE_SUMMARY_HUMAN_REVIEW_NOTICE_EN,
    emailSubjectVi,
    emailBodyVi,
    zaloMessageVi,
    emailSubjectEn,
    emailBodyEn,
    zaloMessageEn,
    draftSha256,
  };
}
