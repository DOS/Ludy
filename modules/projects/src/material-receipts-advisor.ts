// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 3 (#12616): Read-only caller-RLS source query, deterministic
// Material Waste & Over-Budget Consumption Audit Engine (decimal.js money/quantity math across
// BOQ overrun/near-budget/archived/unallocated lines, site-log photo evidence, duplicate
// delivery receipts, unit-price spikes/zero-total lines, and stale submitted receipts), and
// atomic human-approved proposal command (create_verification_task | create_audit_note) for
// @Vy (gm) Material Receipts Advisor.
// Strict manager-only RBAC (assertCanManage + caller RLS), PII scrubbing before LLM handoff,
// zero mutations to receipt status/money/quantities, and zero project_expense creation.
import { sql } from 'kysely';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_MATERIAL_RECEIPT_ADVISOR_BOQ_LINES_SCAN_MAX,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_FINDINGS_MAX,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_HIGHLIGHTS_MAX,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_NEAR_BUDGET_PCT,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_PRICE_SPIKE_PCT,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_PROPOSALS_MAX,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_RECEIPTS_SCAN_MAX,
  PROJECT_MATERIAL_RECEIPT_ADVISOR_STALE_DAYS,
  vietnamToday,
  zProjectMaterialReceiptAdvisorInput,
  zProjectMaterialReceiptApplyProposalInput,
  type ProjectMaterialReceiptAdvisorFinding,
  type ProjectMaterialReceiptAdvisorFlagCode,
  type ProjectMaterialReceiptAdvisorPriority,
  type ProjectMaterialReceiptAdvisorProposal,
  type ProjectMaterialReceiptAdvisorProposalKind,
  type ProjectMaterialReceiptAdvisorSeverity,
  type ProjectMaterialReceiptAdvisorStats,
  type ProjectMaterialReceiptApplyProposalResult,
  type ProjectMaterialReceiptCurrencyContract,
  type ProjectMaterialReceiptStatusContract,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { toDateString } from './expenses.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  loadProject,
  userOf,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const ZERO = new Decimal(0);
const TWO = new Decimal(2);
const HUNDRED = new Decimal(100);
const NEAR_BUDGET_PCT_DEC = new Decimal(PROJECT_MATERIAL_RECEIPT_ADVISOR_NEAR_BUDGET_PCT);
const PRICE_SPIKE_PCT_DEC = new Decimal(PROJECT_MATERIAL_RECEIPT_ADVISOR_PRICE_SPIKE_PCT);
const CRITICAL_PRICE_SPIKE_PCT_DEC = new Decimal(50);

export const PROJECT_MATERIAL_RECEIPT_AUDIT_NOTE_TAG = 'material-receipt-audit';

const RECEIPT_BOUND_FLAGS = new Set<ProjectMaterialReceiptAdvisorFlagCode>([
  'MISSING_SITE_LOG',
  'DRAFT_SITE_LOG',
  'SITE_LOG_NO_PHOTOS',
  'DUPLICATE_RECEIPT_NUMBER',
  'POTENTIAL_DUPLICATE_DELIVERY',
  'UNIT_PRICE_SPIKE',
  'ZERO_TOTAL_RECEIPT',
  'STALE_SUBMITTED_RECEIPT',
  'INCOMPLETE_RECEIPT_REFERENCE',
  'BOQ_UNALLOCATED',
]);

const BOQ_BOUND_FLAGS = new Set<ProjectMaterialReceiptAdvisorFlagCode>([
  'BOQ_OVER_BUDGET',
  'BOQ_NEAR_BUDGET',
  'BOQ_LINE_ARCHIVED',
]);

const STEALTH_RE = /(?![\t\n\r])\p{Cc}|\p{Cf}|[\u{E0000}-\u{E007F}]/gu;
const EM_EN_DASH_RE = /[\u2013\u2014]/g;
const EMAIL_RE =
  /(?:mailto:\s*)?(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?![\p{L}\p{N}-])/giu;
const OBFUSCATED_EMAIL_RE =
  /\b[a-z0-9._%+-]+\s*(?:\[\s*at\s*\]|\(\s*at\s*\))\s*[a-z0-9.-]+\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\))\s*[a-z]{2,}\b/gi;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>'")]+/gi;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TAX_CODE_CONTEXT_RE =
  /(?<![\p{L}\p{N}])(?:MST|mã\s+số\s+thuế|ma\s+so\s+thue|tax\s+code|taxCode|tax_code|TIN)\s*(?:[:#.-]\s*|\s+)\d{10}(?:-\d{3})?(?![\p{L}\p{N}-])/giu;
const TAX_CODE_BRANCH_RE = /(?<![\p{L}\p{N}-])\d{10}-\d{3}(?![\p{L}\p{N}-])/gu;
const BANK_CONTEXT_RE =
  /(?<![\p{L}\p{N}])(?:STK|số\s+tài\s+khoản|so\s+tai\s+khoan|tài\s+khoản\s+ngân\s+hàng|tai\s+khoan\s+ngan\s+hang|TKNH|bank\s+account(?:\s+(?:no\.?|number))?|account\s+(?:no\.?|number)|acct\.?|IBAN)\s*(?:[:#.-]\s*|\s+)\d(?:[ -]?\d){7,19}(?![\p{L}\p{N}-])/giu;
const VN_PHONE_RE =
  /(?<![\p{L}\p{N}.+-])(?:\(\+84\)|\+84|84|0)[ .-]?(?:(?:3|5|7|8|9)\d(?:[ .-]?\d){7}|2\d(?:[ .-]?\d){7,9})(?![\p{L}\p{N}-]|\.\d)/gu;
const INTL_PHONE_RE =
  /(?<![\p{L}\p{N}])(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d(?:[\s.-]?\d){6,13}|\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]?\d{3,4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b)(?![\p{L}\p{N}])/gu;
const STANDALONE_LEADING_ZERO_TAX_RE = /(?<![\p{L}\p{N}.-])0\d{9}(?![\p{L}\p{N}-]|\.\d)/gu;
const PERSON_LABEL_RE =
  /(?<![\p{L}\p{N}])(?:[Nn]gười\s+[Nn]hận|[Nn]guoi\s+[Nn]han|[Nn]gười\s+[Ll]iên\s+[Hh]ệ|[Nn]guoi\s+[Ll]ien\s+[Hh]e|[Ll]iên\s+[Hh]ệ|[Ll]ien\s+[Hh]e|[Cc]hỉ\s+[Hh]uy\s+[Tt]rưởng|[Cc]hi\s+[Hh]uy\s+[Tt]ruong|[Gg]iám\s+[Ss]át|[Gg]iam\s+[Ss]at|[Cc]ontact|[Aa]uthor|[Ss]upervisor|[Ff]oreman|[Aa]ssignee)\s*[:-]\s*[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
const HONORIFIC_PERSON_RE =
  /(?<![\p{L}\p{N}])(?:Mr\.?|Mrs\.?|Ms\.?|Dr\.?|Anh|Chị|Chi(?!\s+Ph[íi](?![\p{L}]))|Ông|Ong|Bà|Ba|anh|chị|chi(?!\s+ph[íi](?![\p{L}]))|ông|ong|bà|ba)\s+[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
const VN_FULL_NAME_RE =
  /(?<![\p{L}\p{N}])(?:Nguyễn|Nguyen|Trần|Tran|Lê|Le|Phạm|Pham|Hoàng|Hoang|Huỳnh|Huynh|Phan|Vũ|Vu|Võ|Vo|Đặng|Dang|Bùi|Bui|Đỗ|Do|Hồ|Ho|Ngô|Ngo|Dương|Duong|Lý|Ly)\s+[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,2}(?![\p{L}\p{N}])/gu;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

export function stripMaterialReceiptAdvisorPii(
  raw: string | null | undefined,
  maxLen: number,
  extraRedactTokens?: readonly string[],
): string {
  if (!raw) return '';
  let text = raw
    .normalize('NFC')
    .replaceAll('\u0000', '')
    .replace(STEALTH_RE, '')
    .replace(EM_EN_DASH_RE, '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';

  text = text
    .replace(EMAIL_RE, '[redacted-email]')
    .replace(OBFUSCATED_EMAIL_RE, '[redacted-email]')
    .replace(URL_RE, '[redacted-url]')
    .replace(UUID_RE, '[redacted-id]')
    .replace(TAX_CODE_CONTEXT_RE, '[redacted-tax]')
    .replace(TAX_CODE_BRANCH_RE, '[redacted-tax]')
    .replace(BANK_CONTEXT_RE, '[redacted-bank]')
    .replace(VN_PHONE_RE, '[redacted-phone]')
    .replace(INTL_PHONE_RE, '[redacted-phone]')
    .replace(STANDALONE_LEADING_ZERO_TAX_RE, '[redacted-tax]')
    .replace(PERSON_LABEL_RE, '[redacted-name]')
    .replace(HONORIFIC_PERSON_RE, '[redacted-name]')
    .replace(VN_FULL_NAME_RE, '[redacted-name]');

  if (extraRedactTokens && extraRedactTokens.length > 0) {
    const sorted = [...new Set(extraRedactTokens.map((t) => t.trim()).filter((t) => t.length >= 3))]
      .sort((a, b) => b.length - a.length);
    for (const token of sorted) {
      const flags = !/[\s@./:]/.test(token) ? 'gu' : 'giu';
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(token)}(?![\\p{L}\\p{N}])`, flags);
      text = text.replace(re, '[redacted-name]');
    }
  }

  text = text.replace(/\s+/g, ' ').trim();
  return sliceUtf16Safe(text, maxLen);
}

function normalizeMatchKey(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function formatMoney2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

function formatQuantity4(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return rounded.toFixed(4);
}

function computeMedianDecimal(
  values: readonly InstanceType<typeof Decimal>[],
): InstanceType<typeof Decimal> | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }
  return sorted[mid - 1]!.plus(sorted[mid]!).div(TWO).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function diffIsoDays(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split('-').map(Number);
  const [ty, tm, td] = toIso.split('-').map(Number);
  if (!fy || !fm || !fd || !ty || !tm || !td) return 0;
  const fromDate = new Date(0);
  fromDate.setUTCFullYear(fy, fm - 1, fd);
  const toDate = new Date(0);
  toDate.setUTCFullYear(ty, tm - 1, td);
  return Math.max(0, Math.floor((toDate.getTime() - fromDate.getTime()) / 86_400_000));
}

function toVietnamDateIso(ts: Date | string): string {
  const dt = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(dt.getTime())) return vietnamToday(new Date());
  return vietnamToday(dt);
}

export interface ProjectMaterialReceiptAdvisorBoqLineSource {
  id: string;
  code: string;
  name: string;
  status: string;
  revisedAmount: string;
  approvedSpend: string;
  pendingSpend: string;
  projectedSpend: string;
  projectedUtilizationPercent: string;
  currency: ProjectMaterialReceiptCurrencyContract;
}

export interface ProjectMaterialReceiptAdvisorReceiptSource {
  id: string;
  receiptLabel: string;
  receiptNumber: string;
  materialName: string;
  unit: string;
  quantity: string;
  unitCost: string;
  totalAmount: string;
  currency: ProjectMaterialReceiptCurrencyContract;
  supplierName: string;
  deliveryDate: string;
  status: ProjectMaterialReceiptStatusContract;
  budgetLineId: string | null;
  budgetLineCode: string | null;
  budgetLineStatus: string | null;
  siteLogId: string | null;
  siteLogStatus: 'draft' | 'published' | null;
  siteLogDate: string | null;
  siteLogTitle: string | null;
  siteLogPhotoCount: number;
  notes: string;
  daysWaiting: number;
  baselineUnitCost: string | null;
  priceDeviationPercent: string | null;
}

export interface ProjectMaterialReceiptAdvisorSource {
  projectId: string;
  projectName: string;
  displayProjectName: string;
  receiptId: string | null;
  budgetLineId: string | null;
  asOfDate: string;
  locale: 'vi' | 'en';
  boqLines: ProjectMaterialReceiptAdvisorBoqLineSource[];
  receipts: ProjectMaterialReceiptAdvisorReceiptSource[];
  stats: ProjectMaterialReceiptAdvisorStats;
  verifiedFlagCodes: ProjectMaterialReceiptAdvisorFlagCode[];
  deterministicSummary: string;
  deterministicHighlights: string[];
  deterministicFindings: ProjectMaterialReceiptAdvisorFinding[];
  deterministicClarificationChecklist: string;
  deterministicProposals: ProjectMaterialReceiptAdvisorProposal[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  notesEnabled: boolean;
}

interface RawBoqLineRow {
  id: string;
  code: string;
  name: string;
  status: string;
  revised_amount: string;
  currency: string;
}

interface RawBoqSpendTotalsRow {
  budget_line_id: string;
  status: string;
  total_sum: string;
}

interface RawReceiptAdvisorRow {
  id: string;
  budget_line_id: string | null;
  budget_line_code: string | null;
  budget_line_status: string | null;
  site_log_id: string | null;
  site_log_status: 'draft' | 'published' | null;
  site_log_date: string | null;
  site_log_title: string | null;
  site_log_photo_count: number;
  receipt_number: string;
  material_name: string;
  unit: string;
  quantity: string;
  unit_cost: string;
  total_amount: string;
  currency: string;
  supplier_name: string;
  delivery_date: string;
  status: ProjectMaterialReceiptStatusContract;
  notes: string;
  created_by: string;
  updated_at: string;
}

interface RawProjectReceiptIndexRow {
  id: string;
  budget_line_id: string | null;
  receipt_number: string;
  material_name: string;
  unit: string;
  unit_cost: string;
  total_amount: string;
  supplier_name: string;
  delivery_date: string;
  status: ProjectMaterialReceiptStatusContract;
}

function severityRank(severity: ProjectMaterialReceiptAdvisorSeverity): number {
  if (severity === 'critical') return 0;
  if (severity === 'warn') return 1;
  return 2;
}

function buildDeterministicSummary(args: {
  locale: 'vi' | 'en';
  stats: ProjectMaterialReceiptAdvisorStats;
}): string {
  const { locale, stats } = args;
  if (stats.scannedReceiptCount === 0 && stats.scannedBoqLineCount === 0) {
    return locale === 'en'
      ? 'No material delivery receipts or BOQ lines found in this scope to audit.'
      : 'Chưa có phiếu nhập vật tư hoặc hạng mục BOQ nào trong phạm vi này để đối chiếu.';
  }
  if (
    stats.scannedReceiptCount === 0 &&
    stats.criticalCount === 0 &&
    stats.warnCount === 0 &&
    stats.infoCount === 0
  ) {
    return locale === 'en'
      ? `No material delivery receipts found in this scope (${stats.scannedBoqLineCount} BOQ line(s) scanned).`
      : `Chưa có phiếu nhập vật tư nào trong phạm vi này (đã quét ${stats.scannedBoqLineCount} hạng mục BOQ).`;
  }
  if (
    stats.pendingReceiptCount === 0 &&
    stats.criticalCount === 0 &&
    stats.warnCount === 0 &&
    stats.infoCount === 0
  ) {
    return locale === 'en'
      ? `Audited ${stats.scannedReceiptCount} material receipt(s) (${stats.totalApprovedSpend} ${stats.currency} approved). No pending receipts or consumption risk flags found.`
      : `Đã đối chiếu ${stats.scannedReceiptCount} phiếu nhập vật tư (${stats.totalApprovedSpend} ${stats.currency} đã duyệt). Không có phiếu chờ duyệt hoặc cảnh báo rủi ro hao hụt.`;
  }
  return sliceUtf16Safe(
    locale === 'en'
      ? `Audited ${stats.scannedReceiptCount} material receipt(s) (${stats.pendingReceiptCount} pending totaling ${stats.totalPendingSpend} ${stats.currency}) across ${stats.scannedBoqLineCount} BOQ line(s). Found ${stats.criticalCount} critical, ${stats.warnCount} warning, and ${stats.infoCount} informational finding(s). Human review is required before approving any receipt.`
      : `Đã đối chiếu ${stats.scannedReceiptCount} phiếu nhập vật tư (${stats.pendingReceiptCount} phiếu chờ duyệt tổng ${stats.totalPendingSpend} ${stats.currency}) trên ${stats.scannedBoqLineCount} hạng mục BOQ. Ghi nhận ${stats.criticalCount} rủi ro nghiêm trọng, ${stats.warnCount} cảnh báo và ${stats.infoCount} lưu ý. Quản lý cần rà soát trực tiếp trước khi phê duyệt.`,
    600,
  );
}

function buildDeterministicHighlights(args: {
  locale: 'vi' | 'en';
  stats: ProjectMaterialReceiptAdvisorStats;
  receiptsTruncated?: boolean;
  boqTruncated?: boolean;
  historyTruncated?: boolean;
}): string[] {
  const {
    locale,
    stats,
    receiptsTruncated = false,
    boqTruncated = false,
    historyTruncated = false,
  } = args;
  const out: string[] = [];
  if (locale === 'en') {
    if (stats.scannedReceiptCount === 0) {
      return ['0 material delivery receipts in the selected audit scope.'];
    }
    out.push(
      `Approved spend ${stats.totalApprovedSpend} ${stats.currency}, pending spend ${stats.totalPendingSpend} ${stats.currency} across ${stats.scannedReceiptCount} receipt(s).`,
    );
    if (receiptsTruncated || boqTruncated) {
      out.push(
        `Bounded scan applied (${stats.scannedReceiptCount} receipt(s), ${stats.scannedBoqLineCount} BOQ line(s)); filter by a specific receipt or BOQ line for focused audit.`,
      );
    }
    if (historyTruncated) {
      out.push(
        'Duplicate and unit-price median baselines used the newest 2000 non-rejected receipts; BOQ spend totals remain exact across the full project.',
      );
    }
    if (stats.boqRiskCount > 0) {
      out.push(
        `${stats.boqRiskCount} BOQ consumption risk(s) detected (over-budget, near-budget >= ${PROJECT_MATERIAL_RECEIPT_ADVISOR_NEAR_BUDGET_PCT}%, archived line, or unallocated receipts).`,
      );
    }
    if (stats.missingEvidenceReceiptCount > 0) {
      out.push(
        `${stats.missingEvidenceReceiptCount} pending receipt(s) have missing, draft, or photo-less Daily Site Log evidence.`,
      );
    }
    if (stats.duplicateRiskCount > 0) {
      out.push(`${stats.duplicateRiskCount} potential duplicate delivery receipt flag(s) detected.`);
    }
    if (stats.priceAnomalyCount > 0) {
      out.push(
        `${stats.priceAnomalyCount} unit-price spike (>= ${PROJECT_MATERIAL_RECEIPT_ADVISOR_PRICE_SPIKE_PCT}%) or zero-total pricing anomaly detected.`,
      );
    }
    if (stats.staleReceiptCount > 0) {
      out.push(
        `${stats.staleReceiptCount} submitted receipt(s) waiting more than ${PROJECT_MATERIAL_RECEIPT_ADVISOR_STALE_DAYS} days for decision.`,
      );
    }
  } else {
    if (stats.scannedReceiptCount === 0) {
      return ['Chưa có phiếu nhập vật tư nào trong phạm vi đối chiếu đã chọn.'];
    }
    out.push(
      `Vật tư đã duyệt ${stats.totalApprovedSpend} ${stats.currency}, đang chờ duyệt ${stats.totalPendingSpend} ${stats.currency} trên ${stats.scannedReceiptCount} phiếu.`,
    );
    if (receiptsTruncated || boqTruncated) {
      out.push(
        `Phạm vi đối chiếu giới hạn ${stats.scannedReceiptCount} phiếu và ${stats.scannedBoqLineCount} hạng mục BOQ; chọn riêng từng phiếu hoặc hạng mục để rà soát sâu.`,
      );
    }
    if (historyTruncated) {
      out.push(
        'Cơ sở kiểm tra trùng phiếu và đơn giá trung vị dùng 2000 phiếu gần nhất; tổng tiêu thụ BOQ vẫn tính đầy đủ toàn dự án.',
      );
    }
    if (stats.boqRiskCount > 0) {
      out.push(
        `Phát hiện ${stats.boqRiskCount} rủi ro dự toán BOQ (vượt ngân sách, chạm ngưỡng >= ${PROJECT_MATERIAL_RECEIPT_ADVISOR_NEAR_BUDGET_PCT}%, hạng mục lưu trữ hoặc phiếu chưa gắn BOQ).`,
      );
    }
    if (stats.missingEvidenceReceiptCount > 0) {
      out.push(
        `Có ${stats.missingEvidenceReceiptCount} phiếu chờ duyệt thiếu nhật ký công trường, nhật ký chưa phát hành hoặc chưa có ảnh giao hàng.`,
      );
    }
    if (stats.duplicateRiskCount > 0) {
      out.push(`Phát hiện ${stats.duplicateRiskCount} dấu hiệu trùng số phiếu hoặc trùng đợt giao hàng.`);
    }
    if (stats.priceAnomalyCount > 0) {
      out.push(
        `Phát hiện ${stats.priceAnomalyCount} bất thường đơn giá (tăng >= ${PROJECT_MATERIAL_RECEIPT_ADVISOR_PRICE_SPIKE_PCT}% so với lịch sử đã duyệt hoặc thành tiền bằng 0).`,
      );
    }
    if (stats.staleReceiptCount > 0) {
      out.push(
        `Có ${stats.staleReceiptCount} phiếu đã trình duyệt chờ xử lý quá ${PROJECT_MATERIAL_RECEIPT_ADVISOR_STALE_DAYS} ngày.`,
      );
    }
  }
  return out.slice(0, PROJECT_MATERIAL_RECEIPT_ADVISOR_HIGHLIGHTS_MAX);
}

function buildDeterministicClarificationChecklist(args: {
  locale: 'vi' | 'en';
  projectName: string;
  asOfDate: string;
  findings: readonly ProjectMaterialReceiptAdvisorFinding[];
}): string {
  const { locale, projectName, asOfDate, findings } = args;
  if (findings.length === 0) {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Material receipt audit checklist for ${projectName} (${asOfDate}): No waste, duplicate, or BOQ overrun anomalies detected in the audited scope. Confirm physical delivery count and supplier invoice before approving.`
        : `Danh sách kiểm tra vật tư công trường dự án ${projectName} (${asOfDate}): Chưa phát hiện bất thường hao hụt, trùng phiếu hay vượt BOQ trong phạm vi đối chiếu. Quản lý xác nhận lại số lượng thực nhập và hóa đơn trước khi phê duyệt.`,
      1600,
    );
  }
  const items = findings.slice(0, 8).map((f, idx) => {
    const ref = f.receiptLabel ?? f.budgetLineCode ?? 'BOQ';
    return `${idx + 1}. [${ref}] ${f.title}`;
  });
  const header =
    locale === 'en'
      ? `Pre-approval material verification checklist for ${projectName} (${asOfDate}): Please resolve the following items before manager approval:`
      : `Danh sách xác minh vật tư công trường dự án ${projectName} (${asOfDate}): Vui lòng kiểm tra và làm rõ các mục sau trước khi quản lý phê duyệt:`;
  return sliceUtf16Safe(`${header} ${items.join(' ')}`, 1600);
}

function buildDeterministicProposals(args: {
  locale: 'vi' | 'en';
  findings: readonly ProjectMaterialReceiptAdvisorFinding[];
  notesEnabled: boolean;
}): ProjectMaterialReceiptAdvisorProposal[] {
  const { locale, findings, notesEnabled } = args;
  if (findings.length === 0) return [];

  const groups = new Map<
    string,
    {
      receiptId: string | null;
      receiptLabel: string | null;
      budgetLineId: string | null;
      budgetLineCode: string | null;
      findings: ProjectMaterialReceiptAdvisorFinding[];
    }
  >();

  for (const f of findings) {
    const key =
      f.receiptId !== null ? `receipt:${f.receiptId}` : `boq:${f.budgetLineId ?? 'none'}`;
    if (key === 'boq:none') continue;
    const bucket = groups.get(key) ?? {
      receiptId: f.receiptId,
      receiptLabel: f.receiptLabel,
      budgetLineId: f.budgetLineId,
      budgetLineCode: f.budgetLineCode,
      findings: [],
    };
    bucket.findings.push(f);
    groups.set(key, bucket);
  }

  const orderedGroups = [...groups.values()].sort((a, b) => {
    const aMin = Math.min(...a.findings.map((f) => severityRank(f.severity)));
    const bMin = Math.min(...b.findings.map((f) => severityRank(f.severity)));
    if (aMin !== bMin) return aMin - bMin;
    const aRef = a.receiptLabel ?? a.budgetLineCode ?? '';
    const bRef = b.receiptLabel ?? b.budgetLineCode ?? '';
    return aRef.localeCompare(bRef);
  });

  const proposals: ProjectMaterialReceiptAdvisorProposal[] = [];

  for (const group of orderedGroups) {
    if (proposals.length >= PROJECT_MATERIAL_RECEIPT_ADVISOR_PROPOSALS_MAX) break;
    const flagCodes = [...new Set(group.findings.map((f) => f.flagCode))].slice(0, 6);
    const hasCritical = group.findings.some((f) => f.severity === 'critical');
    const hasWarn = group.findings.some((f) => f.severity === 'warn');
    const priority: ProjectMaterialReceiptAdvisorPriority = hasCritical
      ? 'high'
      : hasWarn
        ? 'medium'
        : 'low';

    const isBoqOnly = group.receiptId === null;
    const onlyMetadataFlags = flagCodes.every(
      (fc) => fc === 'INCOMPLETE_RECEIPT_REFERENCE' || fc === 'BOQ_UNALLOCATED',
    );
    const kind: ProjectMaterialReceiptAdvisorProposalKind =
      notesEnabled && (isBoqOnly || onlyMetadataFlags)
        ? 'create_audit_note'
        : 'create_verification_task';

    const refLabel = group.receiptLabel ?? group.budgetLineCode ?? 'BOQ';
    const summaryList = group.findings
      .slice(0, 4)
      .map((f) => f.title)
      .join('; ');
    const detailList = group.findings
      .slice(0, 4)
      .map((f) => f.detail)
      .join(' ');

    const title = sliceUtf16Safe(
      locale === 'en'
        ? kind === 'create_verification_task'
          ? `[Verify ${refLabel}] Check ${group.findings.length} material receipt finding(s)`
          : `[Audit Note ${refLabel}] Document ${group.findings.length} BOQ/material variance item(s)`
        : kind === 'create_verification_task'
          ? `[Xác minh ${refLabel}] Kiểm tra ${group.findings.length} cảnh báo phiếu nhập vật tư`
          : `[Ghi chú đối soát ${refLabel}] Ghi nhận ${group.findings.length} mục kiểm tra BOQ và vật tư`,
      200,
    );

    const description = sliceUtf16Safe(
      locale === 'en'
        ? `Pre-approval material verification for ${refLabel}: ${detailList} Manager approval is still required in Material Receipts after verification.`
        : `Hồ sơ cần kiểm tra trước khi duyệt vật tư ${refLabel}: ${detailList} Sau khi xác minh, quản lý tự thực hiện phê duyệt tại màn hình Vật tư.`,
      800,
    );

    const rationale = sliceUtf16Safe(
      locale === 'en'
        ? `Flagged during material audit: ${summaryList}`
        : `Phát hiện khi rà soát vật tư công trường: ${summaryList}`,
      260,
    );

    proposals.push({
      id: `proposal-${proposals.length + 1}`,
      kind,
      priority,
      receiptId: group.receiptId,
      receiptLabel: group.receiptLabel,
      budgetLineId: group.budgetLineId,
      budgetLineCode: group.budgetLineCode,
      title,
      description,
      rationale,
      flagCodes,
      tainted: true,
      humanApprovalRequired: true,
    });
  }

  return proposals;
}

export const projectMaterialReceiptAdvisorSource = defineQuery({
  name: 'projects.material_receipt.advisor_source',
  input: zProjectMaterialReceiptAdvisorInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMaterialReceiptAdvisorSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const asOfDate = vietnamToday(new Date());
    const projectCurrency: ProjectMaterialReceiptCurrencyContract =
      project.budget_currency === 'USD' ? 'USD' : 'VND';

    const scopedReceiptId: string | null = input.receiptId ?? null;
    let scopedBudgetLineId: string | null = input.budgetLineId ?? null;
    let receiptCheckBudgetLineId: string | null = null;

    if (scopedReceiptId !== null) {
      const receiptCheck = await ctx.trx
        .selectFrom('ludy_projects.project_material_receipt')
        .select(['id', 'budget_line_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', scopedReceiptId)
        .executeTakeFirst();
      if (!receiptCheck) {
        throw new DomainError(
          'PROJECT_MATERIAL_RECEIPT_NOT_FOUND',
          404,
          'Không tìm thấy phiếu nhập vật tư này trong dự án',
        );
      }
      receiptCheckBudgetLineId = receiptCheck.budget_line_id;
    }

    if (scopedBudgetLineId !== null) {
      const boqCheck = await ctx.trx
        .selectFrom('ludy_projects.project_budget_line')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', scopedBudgetLineId)
        .executeTakeFirst();
      if (!boqCheck) {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_NOT_FOUND',
          404,
          'Không tìm thấy hạng mục dự toán BOQ này trong dự án',
        );
      }
    }

    if (
      scopedReceiptId !== null &&
      scopedBudgetLineId !== null &&
      receiptCheckBudgetLineId !== scopedBudgetLineId
    ) {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH',
        422,
        'Phiếu nhập vật tư không thuộc hạng mục BOQ đã chỉ định',
      );
    }
    if (scopedReceiptId !== null && scopedBudgetLineId === null && receiptCheckBudgetLineId !== null) {
      scopedBudgetLineId = receiptCheckBudgetLineId;
    }

    const receiptFilterSql =
      scopedReceiptId !== null
        ? sql`r.id = ${scopedReceiptId}::uuid`
        : scopedBudgetLineId !== null
          ? sql`r.budget_line_id = ${scopedBudgetLineId}::uuid`
          : sql`TRUE`;

    const boqFilterSql =
      scopedBudgetLineId !== null
        ? sql`bl.id = ${scopedBudgetLineId}::uuid`
        : scopedReceiptId !== null
          ? sql`FALSE`
          : sql`TRUE`;

    const [
      { rows: rawBoqLinesFetched },
      { rows: boqSpendTotalsRows },
      { rows: scopedSpendTotalsRows },
      { rows: activeBoqCountRows },
      { rows: rawReceiptsFetched },
      { rows: projectReceiptIndexRowsFetched },
      aiAccess,
      aiMeta,
    ] = await Promise.all([
      // Fetch all active BOQ lines and any archived lines referenced by non-rejected receipts (bounded at 500)
      // so overruns on line #51+ are never silently missed; output/prompt slicing happens after risk scoring.
      sql<RawBoqLineRow>`
        SELECT
          bl.id::text AS id,
          bl.code,
          bl.name,
          bl.status,
          bl.revised_amount::text AS revised_amount,
          bl.currency
        FROM ludy_projects.project_budget_line bl
        WHERE bl.org_id = ${ctx.orgId}::uuid
          AND bl.project_id = ${project.id}::uuid
          AND ${boqFilterSql}
          AND (
            bl.status <> 'archived'
            OR EXISTS (
              SELECT 1
              FROM ludy_projects.project_material_receipt mr
              WHERE mr.org_id = ${ctx.orgId}::uuid
                AND mr.project_id = ${project.id}::uuid
                AND mr.budget_line_id = bl.id
                AND mr.status <> 'rejected'
            )
          )
        ORDER BY bl.sort_order ASC, bl.code ASC, bl.id ASC
        LIMIT 500`.execute(ctx.trx),
      // Exact uncapped SQL totals per BOQ line across all non-rejected receipts (matches summary)
      sql<RawBoqSpendTotalsRow>`
        SELECT
          r.budget_line_id::text AS budget_line_id,
          r.status::text AS status,
          COALESCE(pg_catalog.sum(r.total_amount), 0)::text AS total_sum
        FROM ludy_projects.project_material_receipt r
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.project_id = ${project.id}::uuid
          AND r.budget_line_id IS NOT NULL
          AND r.status <> 'rejected'
        GROUP BY r.budget_line_id, r.status`.execute(ctx.trx),
      // Exact uncapped SQL spend totals for the requested audit scope (never skewed by 100-row scan cap)
      sql<{ status: string; is_unallocated: boolean; total_sum: string }>`
        SELECT
          r.status::text AS status,
          (r.budget_line_id IS NULL) AS is_unallocated,
          COALESCE(pg_catalog.sum(r.total_amount), 0)::text AS total_sum
        FROM ludy_projects.project_material_receipt r
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.project_id = ${project.id}::uuid
          AND ${receiptFilterSql}
          AND r.status <> 'rejected'
        GROUP BY r.status, (r.budget_line_id IS NULL)`.execute(ctx.trx),
      sql<{ active_count: number }>`
        SELECT pg_catalog.count(*)::int AS active_count
        FROM ludy_projects.project_budget_line bl
        WHERE bl.org_id = ${ctx.orgId}::uuid
          AND bl.project_id = ${project.id}::uuid
          AND bl.status <> 'archived'`.execute(ctx.trx),
      sql<RawReceiptAdvisorRow>`
        SELECT
          r.id::text AS id,
          r.budget_line_id::text AS budget_line_id,
          bl.code AS budget_line_code,
          bl.status::text AS budget_line_status,
          r.site_log_id::text AS site_log_id,
          sl.status::text AS site_log_status,
          sl.log_date::text AS site_log_date,
          sl.title AS site_log_title,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_site_log_photo slp
              WHERE slp.org_id = ${ctx.orgId}::uuid
                AND slp.project_id = ${project.id}::uuid
                AND slp.site_log_id = r.site_log_id
            ),
            0
          )::int AS site_log_photo_count,
          r.receipt_number,
          r.material_name,
          r.unit,
          r.quantity::text AS quantity,
          r.unit_cost::text AS unit_cost,
          r.total_amount::text AS total_amount,
          r.currency::text AS currency,
          r.supplier_name,
          r.delivery_date::text AS delivery_date,
          r.status::text AS status,
          r.notes,
          r.created_by::text AS created_by,
          r.updated_at::text AS updated_at
        FROM ludy_projects.project_material_receipt r
        LEFT JOIN ludy_projects.project_budget_line bl
          ON bl.org_id = ${ctx.orgId}::uuid
         AND bl.project_id = ${project.id}::uuid
         AND bl.id = r.budget_line_id
        LEFT JOIN ludy_projects.project_site_log sl
          ON sl.org_id = ${ctx.orgId}::uuid
         AND sl.project_id = ${project.id}::uuid
         AND sl.id = r.site_log_id
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.project_id = ${project.id}::uuid
          AND ${receiptFilterSql}
        ORDER BY
          CASE WHEN r.status IN ('draft', 'submitted') THEN 0 ELSE 1 END ASC,
          CASE WHEN r.status IN ('draft', 'submitted') THEN r.updated_at END ASC NULLS LAST,
          r.delivery_date DESC,
          r.id DESC
        LIMIT ${PROJECT_MATERIAL_RECEIPT_ADVISOR_RECEIPTS_SCAN_MAX + 1}`.execute(ctx.trx),
      // Project-wide non-rejected snapshot for duplicate detection and approved historical
      // unit-price baselines (bounded at 2000 rows; +1 detects truncation).
      sql<RawProjectReceiptIndexRow>`
        SELECT
          r.id::text AS id,
          r.budget_line_id::text AS budget_line_id,
          r.receipt_number,
          r.material_name,
          r.unit,
          r.unit_cost::text AS unit_cost,
          r.total_amount::text AS total_amount,
          r.supplier_name,
          r.delivery_date::text AS delivery_date,
          r.status::text AS status
        FROM ludy_projects.project_material_receipt r
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.project_id = ${project.id}::uuid
          AND r.status <> 'rejected'
        ORDER BY r.delivery_date DESC, r.id DESC
        LIMIT 2001`.execute(ctx.trx),
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const boqTruncated =
      rawBoqLinesFetched.length > PROJECT_MATERIAL_RECEIPT_ADVISOR_BOQ_LINES_SCAN_MAX;
    const rawBoqLines = rawBoqLinesFetched;

    const receiptsTruncated =
      rawReceiptsFetched.length > PROJECT_MATERIAL_RECEIPT_ADVISOR_RECEIPTS_SCAN_MAX;
    const rawReceipts = receiptsTruncated
      ? rawReceiptsFetched.slice(0, PROJECT_MATERIAL_RECEIPT_ADVISOR_RECEIPTS_SCAN_MAX)
      : rawReceiptsFetched;

    const historyTruncated = projectReceiptIndexRowsFetched.length > 2000;
    const projectReceiptIndexRows = historyTruncated
      ? projectReceiptIndexRowsFetched.slice(0, 2000)
      : projectReceiptIndexRowsFetched;

    const activeBoqLineCount = Number(activeBoqCountRows[0]?.active_count ?? 0);

    // Member display name / email redaction tokens for PII scrubbing
    const userIdsForRedaction = [
      ...new Set(
        [project.owner_user_id, ...rawReceipts.map((r) => r.created_by)].filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        ),
      ),
    ];
    const memberProfileRows =
      userIdsForRedaction.length > 0
        ? await sql<{ user_id: string; display_name: string | null; email: string | null }>`
            SELECT user_id, display_name, email
            FROM ludy_kernel.member_profiles(${userIdsForRedaction}::uuid[])
          `
            .execute(ctx.trx)
            .then((r) => r.rows)
        : [];
    const dynamicRedactTokens: string[] = [];
    for (const mp of memberProfileRows) {
      const cleanName = mp.display_name?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanName && cleanName.length >= 3) dynamicRedactTokens.push(cleanName);
      const cleanEmail = mp.email?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanEmail && cleanEmail.length >= 3) dynamicRedactTokens.push(cleanEmail);
    }

    // Build exact project-wide BOQ spend totals from SQL GROUP BY (never truncated)
    const boqApprovedByLine = new Map<string, InstanceType<typeof Decimal>>();
    const boqPendingByLine = new Map<string, InstanceType<typeof Decimal>>();
    for (const totRow of boqSpendTotalsRows) {
      const sumDec = money(totRow.total_sum).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      if (totRow.status === 'approved') {
        boqApprovedByLine.set(
          totRow.budget_line_id,
          (boqApprovedByLine.get(totRow.budget_line_id) ?? ZERO).plus(sumDec),
        );
      } else if (totRow.status === 'draft' || totRow.status === 'submitted') {
        boqPendingByLine.set(
          totRow.budget_line_id,
          (boqPendingByLine.get(totRow.budget_line_id) ?? ZERO).plus(sumDec),
        );
      }
    }

    // Build duplicate indexes and approved historical unit-cost baselines from project snapshot
    const receiptIdsByNumberKey = new Map<string, Array<{ id: string; status: string }>>();
    const receiptIdsBySupplierDeliveryKey = new Map<
      string,
      Array<{ id: string; status: string; receiptNumberKey: string }>
    >();
    const approvedUnitCostsByMaterialUnit = new Map<string, InstanceType<typeof Decimal>[]>();

    for (const idxRow of projectReceiptIndexRows) {
      const totalDec = money(idxRow.total_amount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const unitCostDec = money(idxRow.unit_cost).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

      const numKey = normalizeMatchKey(idxRow.receipt_number);
      if (numKey.length > 0) {
        const list = receiptIdsByNumberKey.get(numKey) ?? [];
        list.push({ id: idxRow.id, status: idxRow.status });
        receiptIdsByNumberKey.set(numKey, list);
      }

      const supplierKey = normalizeMatchKey(idxRow.supplier_name);
      const deliveryDateIso = toDateString(idxRow.delivery_date);
      if (supplierKey.length > 0 && totalDec.greaterThan(ZERO)) {
        const dupKey = `${supplierKey}|${deliveryDateIso}|${formatMoney2(totalDec)}`;
        const list = receiptIdsBySupplierDeliveryKey.get(dupKey) ?? [];
        list.push({ id: idxRow.id, status: idxRow.status, receiptNumberKey: numKey });
        receiptIdsBySupplierDeliveryKey.set(dupKey, list);
      }

      if (idxRow.status === 'approved' && unitCostDec.greaterThan(ZERO)) {
        const matUnitKey = `${normalizeMatchKey(idxRow.material_name)}|${normalizeMatchKey(idxRow.unit)}`;
        if (matUnitKey !== '|') {
          const list = approvedUnitCostsByMaterialUnit.get(matUnitKey) ?? [];
          list.push(unitCostDec);
          approvedUnitCostsByMaterialUnit.set(matUnitKey, list);
        }
      }
    }

    const baselineMedianByMaterialUnit = new Map<string, InstanceType<typeof Decimal>>();
    for (const [k, costs] of approvedUnitCostsByMaterialUnit.entries()) {
      const med = computeMedianDecimal(costs);
      if (med !== null && med.greaterThan(ZERO)) {
        baselineMedianByMaterialUnit.set(k, med);
      }
    }

    const cleanProjectName =
      stripMaterialReceiptAdvisorPii(project.name, 160, dynamicRedactTokens) || 'Project';
    const displayProjectName = sliceUtf16Safe(
      project.name.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Project',
      200,
    );

    const boqLines: ProjectMaterialReceiptAdvisorBoqLineSource[] = rawBoqLines.map((row) => {
      const revisedDec = money(row.revised_amount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const approvedDec = (boqApprovedByLine.get(row.id) ?? ZERO).toDecimalPlaces(
        2,
        Decimal.ROUND_HALF_UP,
      );
      const pendingDec = (boqPendingByLine.get(row.id) ?? ZERO).toDecimalPlaces(
        2,
        Decimal.ROUND_HALF_UP,
      );
      const projectedDec = approvedDec.plus(pendingDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      let projectedPctDec = ZERO;
      if (revisedDec.greaterThan(ZERO)) {
        projectedPctDec = projectedDec
          .mul(HUNDRED)
          .div(revisedDec)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      } else if (projectedDec.greaterThan(ZERO)) {
        projectedPctDec = HUNDRED;
      }
      return {
        id: row.id,
        code: row.code,
        name: stripMaterialReceiptAdvisorPii(row.name, 140, dynamicRedactTokens) || row.code,
        status: row.status,
        revisedAmount: formatMoney2(revisedDec),
        approvedSpend: formatMoney2(approvedDec),
        pendingSpend: formatMoney2(pendingDec),
        projectedSpend: formatMoney2(projectedDec),
        projectedUtilizationPercent: formatMoney2(projectedPctDec),
        currency: (row.currency === 'USD' ? 'USD' : 'VND') as ProjectMaterialReceiptCurrencyContract,
      };
    });

    const boqLineById = new Map(boqLines.map((b) => [b.id, b]));

    const receipts: ProjectMaterialReceiptAdvisorReceiptSource[] = rawReceipts.map((row) => {
      const boq = row.budget_line_id ? boqLineById.get(row.budget_line_id) : undefined;
      const cleanReceiptNumber = stripMaterialReceiptAdvisorPii(
        row.receipt_number,
        64,
        dynamicRedactTokens,
      );
      const cleanMaterialName =
        stripMaterialReceiptAdvisorPii(row.material_name, 160, dynamicRedactTokens) || 'Material';
      const cleanUnit = stripMaterialReceiptAdvisorPii(row.unit, 40, dynamicRedactTokens) || 'unit';
      const cleanSupplierName = stripMaterialReceiptAdvisorPii(
        row.supplier_name,
        140,
        dynamicRedactTokens,
      );
      const receiptLabel = sliceUtf16Safe(
        cleanReceiptNumber ? `${cleanReceiptNumber} - ${cleanMaterialName}` : cleanMaterialName,
        120,
      );
      const unitCostDec = money(row.unit_cost).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const matUnitKey = `${normalizeMatchKey(row.material_name)}|${normalizeMatchKey(row.unit)}`;
      const baselineMed = baselineMedianByMaterialUnit.get(matUnitKey) ?? null;
      let priceDeviationPercent: string | null = null;
      if (baselineMed !== null && unitCostDec.greaterThan(ZERO)) {
        const devDec = unitCostDec
          .minus(baselineMed)
          .mul(HUNDRED)
          .div(baselineMed)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        priceDeviationPercent = formatMoney2(devDec);
      }
      const updatedIso = toVietnamDateIso(row.updated_at);
      const daysWaiting = row.status === 'submitted' ? diffIsoDays(updatedIso, asOfDate) : 0;

      return {
        id: row.id,
        receiptLabel,
        receiptNumber: cleanReceiptNumber,
        materialName: cleanMaterialName,
        unit: cleanUnit,
        quantity: formatQuantity4(money(row.quantity)),
        unitCost: formatMoney2(unitCostDec),
        totalAmount: formatMoney2(money(row.total_amount)),
        currency: (row.currency === 'USD' ? 'USD' : 'VND') as ProjectMaterialReceiptCurrencyContract,
        supplierName: cleanSupplierName,
        deliveryDate: toDateString(row.delivery_date),
        status: row.status,
        budgetLineId: row.budget_line_id,
        budgetLineCode: row.budget_line_code ?? boq?.code ?? null,
        budgetLineStatus: row.budget_line_status ?? boq?.status ?? null,
        siteLogId: row.site_log_id,
        siteLogStatus: row.site_log_status,
        siteLogDate: row.site_log_date === null ? null : toDateString(row.site_log_date),
        siteLogTitle: row.site_log_title
          ? stripMaterialReceiptAdvisorPii(row.site_log_title, 140, dynamicRedactTokens)
          : null,
        siteLogPhotoCount: Number(row.site_log_photo_count ?? 0),
        notes: stripMaterialReceiptAdvisorPii(row.notes, 240, dynamicRedactTokens),
        daysWaiting,
        baselineUnitCost: baselineMed !== null ? formatMoney2(baselineMed) : null,
        priceDeviationPercent,
      };
    });

    // Map raw receipt fields for exact duplicate matching without PII-redaction distortion
    const rawReceiptById = new Map(rawReceipts.map((r) => [r.id, r]));

    // -------------------------------------------------------------------------
    // Deterministic Audit Engine (100% decimal.js arithmetic)
    // -------------------------------------------------------------------------
    const findings: ProjectMaterialReceiptAdvisorFinding[] = [];
    const flagSet = new Set<ProjectMaterialReceiptAdvisorFlagCode>();
    const missingEvidenceReceiptIds = new Set<string>();
    const duplicateReceiptIds = new Set<string>();
    const priceAnomalyReceiptIds = new Set<string>();
    const staleReceiptIds = new Set<string>();
    let boqRiskCount = 0;

    const addFinding = (item: Omit<ProjectMaterialReceiptAdvisorFinding, 'id'>) => {
      flagSet.add(item.flagCode);
      findings.push({
        id: `finding-${findings.length + 1}`,
        ...item,
      });
    };

    const pendingReceipts = receipts.filter(
      (r) => r.status === 'draft' || r.status === 'submitted',
    );
    const approvedReceipts = receipts.filter((r) => r.status === 'approved');

    // Category 1A: BOQ budget-line overrun (> 100%) and near-budget (>= 85%)
    for (const line of boqLines) {
      if (line.status === 'archived') continue;
      const revisedDec = money(line.revisedAmount);
      const projectedDec = money(line.projectedSpend);
      if (projectedDec.lessThanOrEqualTo(ZERO)) continue;

      const projectedPctDec = money(line.projectedUtilizationPercent);
      if (
        (revisedDec.greaterThan(ZERO) && projectedDec.greaterThan(revisedDec)) ||
        (revisedDec.isZero() && projectedDec.greaterThan(ZERO))
      ) {
        const overrunDec = projectedDec
          .minus(revisedDec)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        boqRiskCount += 1;
        addFinding({
          severity: 'critical',
          flagCode: 'BOQ_OVER_BUDGET',
          receiptId: null,
          receiptLabel: null,
          budgetLineId: line.id,
          budgetLineCode: line.code,
          title:
            locale === 'en'
              ? `${line.code}: material consumption exceeds BOQ budget by ${formatMoney2(overrunDec)} ${line.currency}`
              : `${line.code}: tiêu thụ vật tư vượt dự toán BOQ ${formatMoney2(overrunDec)} ${line.currency}`,
          detail:
            locale === 'en'
              ? `Approved (${line.approvedSpend}) plus pending (${line.pendingSpend}) material spend reaches ${line.projectedSpend} ${line.currency} (${line.projectedUtilizationPercent}%) against planned BOQ ${line.revisedAmount} ${line.currency}. Reconcile waste or approve a variation before approving pending receipts.`
              : `Tổng vật tư đã duyệt (${line.approvedSpend}) và chờ duyệt (${line.pendingSpend}) đạt ${line.projectedSpend} ${line.currency} (${line.projectedUtilizationPercent}%) so với dự toán BOQ ${line.revisedAmount} ${line.currency}. Cần đối chiếu hao hụt hoặc điều chỉnh dự toán trước khi phê duyệt.`,
          affectedAmount: formatMoney2(overrunDec),
        });
      } else if (
        revisedDec.greaterThan(ZERO) &&
        projectedPctDec.greaterThanOrEqualTo(NEAR_BUDGET_PCT_DEC)
      ) {
        boqRiskCount += 1;
        addFinding({
          severity: 'warn',
          flagCode: 'BOQ_NEAR_BUDGET',
          receiptId: null,
          receiptLabel: null,
          budgetLineId: line.id,
          budgetLineCode: line.code,
          title:
            locale === 'en'
              ? `${line.code}: material consumption reaches ${line.projectedUtilizationPercent}% of BOQ budget`
              : `${line.code}: tiêu thụ vật tư đạt ${line.projectedUtilizationPercent}% hạn mức BOQ`,
          detail:
            locale === 'en'
              ? `Projected material consumption (${line.projectedSpend} ${line.currency}) is at or above ${PROJECT_MATERIAL_RECEIPT_ADVISOR_NEAR_BUDGET_PCT}% of BOQ planned budget ${line.revisedAmount} ${line.currency}. Monitor remaining site deliveries closely.`
              : `Tổng tiêu thụ vật tư dự kiến (${line.projectedSpend} ${line.currency}) đã chạm ngưỡng >= ${PROJECT_MATERIAL_RECEIPT_ADVISOR_NEAR_BUDGET_PCT}% so với dự toán ${line.revisedAmount} ${line.currency}. Cần kiểm soát chặt các đợt nhập tiếp theo.`,
          affectedAmount: line.projectedSpend,
        });
      }
    }

    // Per-receipt checks (Categories 1B, 2, 3, 4, 5)
    for (const receipt of receipts) {
      if (receipt.status === 'rejected') continue;
      const isPending = receipt.status === 'draft' || receipt.status === 'submitted';
      const rawRow = rawReceiptById.get(receipt.id);
      const ref = receipt.receiptLabel;

      // Category 1B: Archived BOQ line or unallocated pending receipt
      if (isPending) {
        if (receipt.budgetLineId !== null && receipt.budgetLineStatus === 'archived') {
          boqRiskCount += 1;
          addFinding({
            severity: 'critical',
            flagCode: 'BOQ_LINE_ARCHIVED',
            receiptId: receipt.id,
            receiptLabel: ref,
            budgetLineId: receipt.budgetLineId,
            budgetLineCode: receipt.budgetLineCode,
            title:
              locale === 'en'
                ? `${ref}: linked BOQ line ${receipt.budgetLineCode ?? ''} is archived`
                : `${ref}: hạng mục BOQ ${receipt.budgetLineCode ?? ''} đã lưu trữ`,
            detail:
              locale === 'en'
                ? `Pending material receipt ${ref} (${receipt.totalAmount} ${receipt.currency}) points to archived BOQ line ${receipt.budgetLineCode ?? ''}, which blocks expense recording on approval. Reassign to an active BOQ line first.`
                : `Phiếu nhập chờ duyệt ${ref} (${receipt.totalAmount} ${receipt.currency}) đang gắn hạng mục BOQ ${receipt.budgetLineCode ?? ''} đã lưu trữ nên sẽ chặn ghi nhận chi phí khi duyệt. Cần chuyển sang hạng mục BOQ đang hoạt động.`,
            affectedAmount: receipt.totalAmount,
          });
        } else if (receipt.budgetLineId === null && activeBoqLineCount > 0) {
          boqRiskCount += 1;
          addFinding({
            severity: 'info',
            flagCode: 'BOQ_UNALLOCATED',
            receiptId: receipt.id,
            receiptLabel: ref,
            budgetLineId: null,
            budgetLineCode: null,
            title:
              locale === 'en'
                ? `${ref}: not linked to an active BOQ budget line`
                : `${ref}: chưa gắn hạng mục dự toán BOQ`,
            detail:
              locale === 'en'
                ? `Project has ${activeBoqLineCount} active BOQ line(s), but pending receipt ${ref} (${receipt.totalAmount} ${receipt.currency}) has no BOQ allocation.`
                : `Dự án đang có ${activeBoqLineCount} hạng mục BOQ hoạt động nhưng phiếu chờ duyệt ${ref} (${receipt.totalAmount} ${receipt.currency}) chưa được gắn hạng mục BOQ.`,
            affectedAmount: receipt.totalAmount,
          });
        }
      }

      // Category 2: Missing or unverified site-log evidence on pending receipts
      if (isPending) {
        if (receipt.siteLogId === null) {
          missingEvidenceReceiptIds.add(receipt.id);
          addFinding({
            severity: receipt.status === 'submitted' ? 'critical' : 'warn',
            flagCode: 'MISSING_SITE_LOG',
            receiptId: receipt.id,
            receiptLabel: ref,
            budgetLineId: receipt.budgetLineId,
            budgetLineCode: receipt.budgetLineCode,
            title:
              locale === 'en'
                ? `${ref}: missing linked Daily Site Log evidence`
                : `${ref}: chưa gắn nhật ký công trường minh chứng`,
            detail:
              locale === 'en'
                ? `Pending delivery receipt ${ref} (${receipt.totalAmount} ${receipt.currency}) has no linked Daily Site Log to verify site delivery.`
                : `Phiếu nhập chờ duyệt ${ref} (${receipt.totalAmount} ${receipt.currency}) chưa liên kết nhật ký công trường để đối chiếu giao nhận thực tế.`,
            affectedAmount: receipt.totalAmount,
          });
        } else {
          if (receipt.siteLogStatus === 'draft') {
            missingEvidenceReceiptIds.add(receipt.id);
            addFinding({
              severity: 'warn',
              flagCode: 'DRAFT_SITE_LOG',
              receiptId: receipt.id,
              receiptLabel: ref,
              budgetLineId: receipt.budgetLineId,
              budgetLineCode: receipt.budgetLineCode,
              title:
                locale === 'en'
                  ? `${ref}: linked site log (${receipt.siteLogDate ?? ''}) is still a draft`
                  : `${ref}: nhật ký công trường liên kết (${receipt.siteLogDate ?? ''}) còn ở trạng thái nháp`,
              detail:
                locale === 'en'
                  ? `Linked Daily Site Log for ${ref} is not published yet. Review and publish field records before approving material spend.`
                  : `Nhật ký công trường đính kèm của ${ref} chưa được phát hành. Cần xác nhận và phát hành nhật ký trước khi duyệt chi vật tư.`,
              affectedAmount: receipt.totalAmount,
            });
          }
          if (receipt.siteLogPhotoCount === 0) {
            missingEvidenceReceiptIds.add(receipt.id);
            addFinding({
              severity: 'warn',
              flagCode: 'SITE_LOG_NO_PHOTOS',
              receiptId: receipt.id,
              receiptLabel: ref,
              budgetLineId: receipt.budgetLineId,
              budgetLineCode: receipt.budgetLineCode,
              title:
                locale === 'en'
                  ? `${ref}: linked site log has 0 delivery photos`
                  : `${ref}: nhật ký công trường liên kết chưa có ảnh giao nhận`,
              detail:
                locale === 'en'
                  ? `Linked Daily Site Log for ${ref} has 0 photos attached. Request delivery photos showing quantity and material condition before approval.`
                  : `Nhật ký công trường liên kết với ${ref} có 0 ảnh đính kèm. Nên yêu cầu bổ sung ảnh giao hàng tại công trường trước khi phê duyệt.`,
              affectedAmount: receipt.totalAmount,
            });
          }
        }
      }

      // Category 3: Potential duplicate delivery receipt (across non-rejected receipts on project)
      const numKey = normalizeMatchKey(rawRow?.receipt_number ?? receipt.receiptNumber);
      let flaggedByReceiptNumber = false;
      if (numKey.length > 0) {
        const matches = receiptIdsByNumberKey.get(numKey) ?? [];
        if (matches.length >= 2 && (isPending || scopedReceiptId !== null)) {
          flaggedByReceiptNumber = true;
          duplicateReceiptIds.add(receipt.id);
          const hasAnyPending = matches.some((m) => m.status === 'draft' || m.status === 'submitted');
          addFinding({
            severity: hasAnyPending ? 'critical' : 'warn',
            flagCode: 'DUPLICATE_RECEIPT_NUMBER',
            receiptId: receipt.id,
            receiptLabel: ref,
            budgetLineId: receipt.budgetLineId,
            budgetLineCode: receipt.budgetLineCode,
            title:
              locale === 'en'
                ? `${ref}: duplicate receipt number (${matches.length} non-rejected receipts)`
                : `${ref}: trùng số phiếu giao hàng (${matches.length} phiếu chưa bị từ chối)`,
            detail:
              locale === 'en'
                ? `Receipt number ${receipt.receiptNumber} appears on ${matches.length} non-rejected receipts in this project. Verify against original delivery dockets to prevent double payment.`
                : `Số phiếu ${receipt.receiptNumber} xuất hiện trên ${matches.length} phiếu nhập vật tư chưa bị từ chối trong dự án. Cần kiểm tra chứng từ gốc để tránh thanh toán trùng.`,
            affectedAmount: receipt.totalAmount,
          });
        }
      }

      const rawSupplierKey = normalizeMatchKey(rawRow?.supplier_name ?? receipt.supplierName);
      const totalDec = money(receipt.totalAmount);
      if (rawSupplierKey.length > 0 && totalDec.greaterThan(ZERO)) {
        const dupKey = `${rawSupplierKey}|${receipt.deliveryDate}|${receipt.totalAmount}`;
        const matches = receiptIdsBySupplierDeliveryKey.get(dupKey) ?? [];
        const hasOtherNonNumberMatch = matches.some(
          (m) =>
            m.id !== receipt.id &&
            (!flaggedByReceiptNumber || numKey.length === 0 || m.receiptNumberKey !== numKey),
        );
        if (matches.length >= 2 && hasOtherNonNumberMatch && (isPending || scopedReceiptId !== null)) {
          duplicateReceiptIds.add(receipt.id);
          const hasAnyPending = matches.some((m) => m.status === 'draft' || m.status === 'submitted');
          addFinding({
            severity: hasAnyPending ? 'critical' : 'warn',
            flagCode: 'POTENTIAL_DUPLICATE_DELIVERY',
            receiptId: receipt.id,
            receiptLabel: ref,
            budgetLineId: receipt.budgetLineId,
            budgetLineCode: receipt.budgetLineCode,
            title:
              locale === 'en'
                ? `${ref}: potential duplicate delivery (${receipt.deliveryDate}, ${receipt.totalAmount} ${receipt.currency})`
                : `${ref}: nghi ngờ giao hàng trùng (${receipt.deliveryDate}, ${receipt.totalAmount} ${receipt.currency})`,
            detail:
              locale === 'en'
                ? `Found ${matches.length} non-rejected receipts from the same supplier on ${receipt.deliveryDate} with identical total ${receipt.totalAmount} ${receipt.currency}. Confirm separate physical deliveries before approving.`
                : `Có ${matches.length} phiếu chưa bị từ chối cùng nhà cung cấp trong ngày ${receipt.deliveryDate} với cùng tổng tiền ${receipt.totalAmount} ${receipt.currency}. Cần xác nhận có đúng là 2 chuyến giao hàng riêng biệt.`,
            affectedAmount: receipt.totalAmount,
          });
        }
      }

      // Category 4: Unit price spike (>= 25% above approved median) & zero-total pending receipt
      if (isPending) {
        const unitCostDec = money(receipt.unitCost);
        const qtyDec = money(receipt.quantity);
        if (receipt.baselineUnitCost !== null && receipt.priceDeviationPercent !== null) {
          const devPctDec = money(receipt.priceDeviationPercent);
          if (devPctDec.greaterThanOrEqualTo(PRICE_SPIKE_PCT_DEC)) {
            const baselineDec = money(receipt.baselineUnitCost);
            const excessDec = unitCostDec
              .minus(baselineDec)
              .mul(qtyDec)
              .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
            priceAnomalyReceiptIds.add(receipt.id);
            addFinding({
              severity: devPctDec.greaterThanOrEqualTo(CRITICAL_PRICE_SPIKE_PCT_DEC)
                ? 'critical'
                : 'warn',
              flagCode: 'UNIT_PRICE_SPIKE',
              receiptId: receipt.id,
              receiptLabel: ref,
              budgetLineId: receipt.budgetLineId,
              budgetLineCode: receipt.budgetLineCode,
              title:
                locale === 'en'
                  ? `${ref}: unit cost ${receipt.unitCost} is ${receipt.priceDeviationPercent}% above approved median (${receipt.baselineUnitCost})`
                  : `${ref}: đơn giá ${receipt.unitCost} cao hơn ${receipt.priceDeviationPercent}% so với mức đã duyệt (${receipt.baselineUnitCost})`,
              detail:
                locale === 'en'
                  ? `Unit cost ${receipt.unitCost} ${receipt.currency}/${receipt.unit} exceeds the project approved median ${receipt.baselineUnitCost} ${receipt.currency}/${receipt.unit} by ${receipt.priceDeviationPercent}% (estimated excess ${formatMoney2(excessDec)} ${receipt.currency}). Verify supplier quotation before approval.`
                  : `Đơn giá ${receipt.unitCost} ${receipt.currency}/${receipt.unit} vượt mức trung vị đã duyệt ${receipt.baselineUnitCost} ${receipt.currency}/${receipt.unit} là ${receipt.priceDeviationPercent}% (chênh lệch ước tính ${formatMoney2(excessDec)} ${receipt.currency}). Cần kiểm tra lại báo giá nhà cung cấp.`,
              affectedAmount: formatMoney2(excessDec),
            });
          }
        }

        if (qtyDec.greaterThan(ZERO) && totalDec.isZero()) {
          priceAnomalyReceiptIds.add(receipt.id);
          addFinding({
            severity: 'warn',
            flagCode: 'ZERO_TOTAL_RECEIPT',
            receiptId: receipt.id,
            receiptLabel: ref,
            budgetLineId: receipt.budgetLineId,
            budgetLineCode: receipt.budgetLineCode,
            title:
              locale === 'en'
                ? `${ref}: positive quantity (${receipt.quantity} ${receipt.unit}) with 0.00 total`
                : `${ref}: có số lượng (${receipt.quantity} ${receipt.unit}) nhưng thành tiền bằng 0.00`,
            detail:
              locale === 'en'
                ? `Pending receipt ${ref} records ${receipt.quantity} ${receipt.unit} at 0.00 ${receipt.currency}. Confirm whether unit cost is missing before approving with expense handoff.`
                : `Phiếu chờ duyệt ${ref} ghi nhận ${receipt.quantity} ${receipt.unit} nhưng đơn giá và thành tiền đang là 0.00 ${receipt.currency}. Cần bổ sung đơn giá hoặc xác nhận hàng miễn phí trước khi phê duyệt.`,
            affectedAmount: '0.00',
          });
        }
      }

      // Category 5: Stale submitted receipt (> 7 days) & incomplete reference metadata
      if (
        receipt.status === 'submitted' &&
        receipt.daysWaiting > PROJECT_MATERIAL_RECEIPT_ADVISOR_STALE_DAYS
      ) {
        staleReceiptIds.add(receipt.id);
        addFinding({
          severity: 'warn',
          flagCode: 'STALE_SUBMITTED_RECEIPT',
          receiptId: receipt.id,
          receiptLabel: ref,
          budgetLineId: receipt.budgetLineId,
          budgetLineCode: receipt.budgetLineCode,
          title:
            locale === 'en'
              ? `${ref}: submitted receipt waiting ${receipt.daysWaiting} days`
              : `${ref}: phiếu đã trình duyệt chờ xử lý ${receipt.daysWaiting} ngày`,
          detail:
            locale === 'en'
              ? `Submitted material receipt ${ref} (${receipt.totalAmount} ${receipt.currency}) has been awaiting manager decision for ${receipt.daysWaiting} days (> ${PROJECT_MATERIAL_RECEIPT_ADVISOR_STALE_DAYS} days threshold).`
              : `Phiếu nhập vật tư ${ref} (${receipt.totalAmount} ${receipt.currency}) đã chờ quản lý phê duyệt ${receipt.daysWaiting} ngày (vượt ngưỡng ${PROJECT_MATERIAL_RECEIPT_ADVISOR_STALE_DAYS} ngày).`,
          affectedAmount: receipt.totalAmount,
        });
      }

      if (
        isPending &&
        (receipt.supplierName.trim().length === 0 || receipt.receiptNumber.trim().length === 0)
      ) {
        addFinding({
          severity: 'info',
          flagCode: 'INCOMPLETE_RECEIPT_REFERENCE',
          receiptId: receipt.id,
          receiptLabel: ref,
          budgetLineId: receipt.budgetLineId,
          budgetLineCode: receipt.budgetLineCode,
          title:
            locale === 'en'
              ? `${ref}: missing supplier name or delivery receipt number`
              : `${ref}: thiếu tên nhà cung cấp hoặc số phiếu giao hàng`,
          detail:
            locale === 'en'
              ? `Pending receipt ${ref} is missing supplier name or delivery docket number. Complete reference fields to support duplicate checks and accounting reconciliation.`
              : `Phiếu chờ duyệt ${ref} còn thiếu tên nhà cung cấp hoặc số phiếu giao hàng. Nên bổ sung đầy đủ để hỗ trợ chống trùng và đối soát chứng từ.`,
          affectedAmount: null,
        });
      }
    }

    findings.sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        (a.receiptLabel ?? a.budgetLineCode ?? '').localeCompare(
          b.receiptLabel ?? b.budgetLineCode ?? '',
        ) ||
        a.flagCode.localeCompare(b.flagCode),
    );
    const boundedFindings = findings
      .slice(0, PROJECT_MATERIAL_RECEIPT_ADVISOR_FINDINGS_MAX)
      .map((f, idx) => ({ ...f, id: `finding-${idx + 1}` }));

    if (receipts.length === 0) {
      flagSet.add('NO_RECEIPTS');
    } else if (pendingReceipts.length === 0) {
      flagSet.add('NO_PENDING_RECEIPTS');
    }
    const verifiedFlagCodes = [...flagSet];

    let totalApprovedSpendDec = ZERO;
    let totalPendingSpendDec = ZERO;
    let unallocatedPendingSpendDec = ZERO;
    for (const row of scopedSpendTotalsRows) {
      const amt = money(row.total_sum).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      if (row.status === 'approved') {
        totalApprovedSpendDec = totalApprovedSpendDec.plus(amt);
      } else if (row.status === 'draft' || row.status === 'submitted') {
        totalPendingSpendDec = totalPendingSpendDec.plus(amt);
        if (row.is_unallocated) {
          unallocatedPendingSpendDec = unallocatedPendingSpendDec.plus(amt);
        }
      }
    }

    const stats: ProjectMaterialReceiptAdvisorStats = {
      currency: receipts[0]?.currency ?? boqLines[0]?.currency ?? projectCurrency,
      scannedReceiptCount: receipts.length,
      pendingReceiptCount: pendingReceipts.length,
      approvedReceiptCount: approvedReceipts.length,
      scannedBoqLineCount: boqLines.length,
      totalApprovedSpend: formatMoney2(totalApprovedSpendDec),
      totalPendingSpend: formatMoney2(totalPendingSpendDec),
      unallocatedPendingSpend: formatMoney2(unallocatedPendingSpendDec),
      criticalCount: findings.filter((f) => f.severity === 'critical').length,
      warnCount: findings.filter((f) => f.severity === 'warn').length,
      infoCount: findings.filter((f) => f.severity === 'info').length,
      boqRiskCount,
      missingEvidenceReceiptCount: missingEvidenceReceiptIds.size,
      duplicateRiskCount: duplicateReceiptIds.size,
      priceAnomalyCount: priceAnomalyReceiptIds.size,
      staleReceiptCount: staleReceiptIds.size,
    };

    const notesEnabled = ctx.installed('notes');
    const deterministicSummary = buildDeterministicSummary({ locale, stats });
    const deterministicHighlights = buildDeterministicHighlights({
      locale,
      stats,
      receiptsTruncated,
      boqTruncated,
      historyTruncated,
    });
    const deterministicClarificationChecklist = buildDeterministicClarificationChecklist({
      locale,
      projectName: cleanProjectName,
      asOfDate,
      findings: boundedFindings,
    });
    const deterministicProposals = buildDeterministicProposals({
      locale,
      findings: boundedFindings,
      notesEnabled,
    });

    // Prioritize BOQ lines referenced by findings/proposals or receipts, then by projected utilization,
    // before capping at PROJECT_MATERIAL_RECEIPT_ADVISOR_BOQ_LINES_SCAN_MAX for output/agent allowlist.
    const findingBoqIds = new Set(
      boundedFindings.map((f) => f.budgetLineId).filter((id): id is string => id !== null),
    );
    const receiptBoqIds = new Set(
      receipts.map((r) => r.budgetLineId).filter((id): id is string => id !== null),
    );
    const prioritizedBoqLines = [...boqLines]
      .sort((a, b) => {
        const aFinding = findingBoqIds.has(a.id) ? 0 : 1;
        const bFinding = findingBoqIds.has(b.id) ? 0 : 1;
        if (aFinding !== bFinding) return aFinding - bFinding;
        const aRec = receiptBoqIds.has(a.id) ? 0 : 1;
        const bRec = receiptBoqIds.has(b.id) ? 0 : 1;
        if (aRec !== bRec) return aRec - bRec;
        const pctCmp = money(b.projectedUtilizationPercent).comparedTo(
          money(a.projectedUtilizationPercent),
        );
        if (pctCmp !== 0) return pctCmp;
        return a.code.localeCompare(b.code);
      })
      .slice(0, PROJECT_MATERIAL_RECEIPT_ADVISOR_BOQ_LINES_SCAN_MAX);

    return {
      projectId: project.id,
      projectName: cleanProjectName,
      displayProjectName,
      receiptId: scopedReceiptId,
      budgetLineId: scopedBudgetLineId,
      asOfDate,
      locale,
      boqLines: prioritizedBoqLines,
      receipts,
      stats,
      verifiedFlagCodes,
      deterministicSummary,
      deterministicHighlights,
      deterministicFindings: boundedFindings,
      deterministicClarificationChecklist,
      deterministicProposals,
      aiAllowed: aiAccess.reason !== 'forbidden',
      aiStopped: aiAccess.reason === 'paused' || aiMeta.aiStopped,
      aiBudgetSpent: aiAccess.reason === 'budget' || aiMeta.aiBudgetSpent,
      notesEnabled,
    };
  },
});

export const projectMaterialReceiptApplyProposal = defineCommand({
  name: 'projects.material_receipt.apply_proposal',
  input: zProjectMaterialReceiptApplyProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectMaterialReceiptApplyProposalResult> => {
    const userId = userOf(ctx.actor);

    const receiptId = input.receiptId ?? null;
    const budgetLineId = input.budgetLineId ?? null;
    if (receiptId === null && budgetLineId === null) {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_TARGET_REQUIRED',
        422,
        'Đề xuất rà soát vật tư phải gắn ít nhất một phiếu nhập vật tư hoặc hạng mục BOQ',
      );
    }

    // Deterministic target-flag binding check when flagCodes are provided
    if (input.flagCodes && input.flagCodes.length > 0) {
      for (const flag of input.flagCodes) {
        if (RECEIPT_BOUND_FLAGS.has(flag) && receiptId === null) {
          throw new DomainError(
            'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH',
            422,
            'Cờ rủi ro cấp phiếu nhập vật tư yêu cầu chỉ định phiếu nhập tương ứng',
          );
        }
        if (BOQ_BOUND_FLAGS.has(flag) && budgetLineId === null) {
          throw new DomainError(
            'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH',
            422,
            'Cờ rủi ro cấp hạng mục BOQ yêu cầu chỉ định hạng mục BOQ tương ứng',
          );
        }
      }
    }

    // Manager-only RBAC + non-archived enforcement. Strictly non-financial: NEVER approves or
    // rejects material receipts, NEVER modifies receipt quantities/unit_cost/total_amount, and
    // NEVER creates project_expense records.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, initialProject, userId);
    assertNotArchived(initialProject);

    if (input.kind === 'create_audit_note' && !ctx.installed('notes')) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng notes chưa được bật cho công ty này', {
        module: 'notes',
      });
    }

    let receiptLabel: string | null = null;
    let receiptBudgetLineId: string | null = null;
    if (receiptId !== null) {
      const initialReceipt = await ctx.trx
        .selectFrom('ludy_projects.project_material_receipt')
        .select(['id', 'budget_line_id', 'receipt_number', 'material_name'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', initialProject.id)
        .where('id', '=', receiptId)
        .executeTakeFirst();
      if (!initialReceipt) {
        throw new DomainError(
          'PROJECT_MATERIAL_RECEIPT_NOT_FOUND',
          404,
          'Không tìm thấy phiếu nhập vật tư này trong dự án',
        );
      }
      receiptBudgetLineId = initialReceipt.budget_line_id;
      receiptLabel = initialReceipt.receipt_number
        ? `${initialReceipt.receipt_number} - ${initialReceipt.material_name}`
        : initialReceipt.material_name;
    }

    let budgetLineCode: string | null = null;
    if (budgetLineId !== null) {
      const initialBoq = await ctx.trx
        .selectFrom('ludy_projects.project_budget_line')
        .select(['id', 'code'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', initialProject.id)
        .where('id', '=', budgetLineId)
        .executeTakeFirst();
      if (!initialBoq) {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_NOT_FOUND',
          404,
          'Không tìm thấy hạng mục dự toán BOQ này trong dự án',
        );
      }
      budgetLineCode = initialBoq.code;
      if (receiptId !== null && receiptBudgetLineId !== budgetLineId) {
        throw new DomainError(
          'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH',
          422,
          'Phiếu nhập vật tư không thuộc hạng mục BOQ đã chỉ định',
        );
      }
    }

    const refParts = [
      ...(receiptId !== null && receiptLabel !== null
        ? [`Material Receipt: ${sliceUtf16Safe(receiptLabel, 120)} (${receiptId})`]
        : []),
      ...(budgetLineId !== null && budgetLineCode !== null
        ? [`BOQ Line: ${budgetLineCode} (${budgetLineId})`]
        : []),
      `Action: ${input.kind}`,
    ];
    const refFooter = refParts.join(' | ');
    const baseDescription = input.description?.trim() ?? '';
    const maxBaseLen = Math.max(0, 10_000 - refFooter.length - 2);
    const trimmedBase = baseDescription ? sliceUtf16Safe(baseDescription, maxBaseLen) : '';
    const finalDescription = trimmedBase
      ? `${trimmedBase}\n\n${refFooter}`
      : sliceUtf16Safe(refFooter, 10_000);

    if (input.kind === 'create_audit_note') {
      // Acquire canonical locks before creating the linked audit note
      const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);

      if (budgetLineId !== null) {
        const lockedBoq = await ctx.trx
          .selectFrom('ludy_projects.project_budget_line')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', budgetLineId)
          .forShare()
          .executeTakeFirst();
        if (!lockedBoq) {
          throw new DomainError(
            'PROJECT_BUDGET_LINE_NOT_FOUND',
            404,
            'Không tìm thấy hạng mục dự toán BOQ này trong dự án',
          );
        }
      }

      if (receiptId !== null) {
        const lockedReceipt = await ctx.trx
          .selectFrom('ludy_projects.project_material_receipt')
          .select(['id', 'budget_line_id'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', receiptId)
          .forShare()
          .executeTakeFirst();
        if (!lockedReceipt) {
          throw new DomainError(
            'PROJECT_MATERIAL_RECEIPT_NOT_FOUND',
            404,
            'Không tìm thấy phiếu nhập vật tư này trong dự án',
          );
        }
        if (budgetLineId !== null && lockedReceipt.budget_line_id !== budgetLineId) {
          throw new DomainError(
            'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH',
            422,
            'Phiếu nhập vật tư không thuộc hạng mục BOQ đã chỉ định',
          );
        }
      }

      const isPrivateProject = project.visibility === 'private';
      const note = await ctx.run<{ noteId: string; revision: number }>('notes.note.create', {
        title: sliceUtf16Safe(input.title, 200),
        body: finalDescription,
        tags: [PROJECT_MATERIAL_RECEIPT_AUDIT_NOTE_TAG],
        visibility: isPrivateProject ? 'private' : 'org',
        tainted: true,
        link: { targetType: 'projects.project', targetId: project.id },
      });

      // ADR-0037: never record a private note's UUID in org-wide events or audit_event
      ctx.audit({
        projectId: project.id,
        receiptId,
        budgetLineId,
        ...(isPrivateProject ? { noteVisibility: 'private' as const } : { noteId: note.noteId }),
        kind: input.kind,
        tainted: true,
      });
      await ctx.emit('projects.material_receipt.proposal_applied', {
        projectId: project.id,
        receiptId,
        budgetLineId,
        ...(isPrivateProject ? { visibility: 'private' as const } : { noteId: note.noteId }),
        kind: input.kind,
      });

      return {
        taskId: null,
        noteId: note.noteId,
        receiptId,
        budgetLineId,
        kind: input.kind,
        tainted: true,
      };
    }

    // kind === 'create_verification_task'
    const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_template', {
      templateId: null,
      title: sliceUtf16Safe(input.title, 300),
      description: finalDescription,
      due: null,
      tainted: true,
    });
    if (input.assigneePositionId !== undefined && input.assigneePositionId !== null) {
      await ctx.run('kernel.task.update', {
        id: created.taskId,
        assigneePositionId: input.assigneePositionId,
      });
    }

    // Re-verify canonical locks: project -> project_budget_line -> project_material_receipt (FOR SHARE)
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (budgetLineId !== null) {
      const lockedBoq = await ctx.trx
        .selectFrom('ludy_projects.project_budget_line')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', budgetLineId)
        .forShare()
        .executeTakeFirst();
      if (!lockedBoq) {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_NOT_FOUND',
          404,
          'Không tìm thấy hạng mục dự toán BOQ này trong dự án',
        );
      }
    }

    if (receiptId !== null) {
      const lockedReceipt = await ctx.trx
        .selectFrom('ludy_projects.project_material_receipt')
        .select(['id', 'budget_line_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', receiptId)
        .forShare()
        .executeTakeFirst();
      if (!lockedReceipt) {
        throw new DomainError(
          'PROJECT_MATERIAL_RECEIPT_NOT_FOUND',
          404,
          'Không tìm thấy phiếu nhập vật tư này trong dự án',
        );
      }
      if (budgetLineId !== null && lockedReceipt.budget_line_id !== budgetLineId) {
        throw new DomainError(
          'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH',
          422,
          'Phiếu nhập vật tư không thuộc hạng mục BOQ đã chỉ định',
        );
      }
    }

    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, project.id, false);
    const columnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, project.id, ctx.now);
    await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: created.taskId,
        task_number: taskNumber,
        column_id: columnId,
        priority: input.priority,
        issue_type: 'task',
        added_by: userId,
        created_at: ctx.now,
      })
      .execute();

    ctx.audit({
      projectId: project.id,
      receiptId,
      budgetLineId,
      taskId: created.taskId,
      kind: input.kind,
      tainted: true,
    });
    await ctx.emit('projects.task.created', {
      projectId: project.id,
      taskId: created.taskId,
      via: 'projects.material_receipt_advisor_proposal',
    });
    await ctx.emit('projects.material_receipt.proposal_applied', {
      projectId: project.id,
      receiptId,
      budgetLineId,
      taskId: created.taskId,
      kind: input.kind,
    });

    return {
      taskId: created.taskId,
      noteId: null,
      receiptId,
      budgetLineId,
      kind: input.kind,
      tainted: true,
    };
  },
});

export const projectMaterialReceiptAdvisorCommands: CommandDef<unknown, unknown>[] = [
  projectMaterialReceiptApplyProposal as unknown as CommandDef<unknown, unknown>,
];

export const projectMaterialReceiptAdvisorQueries: QueryDef<unknown, unknown>[] = [
  projectMaterialReceiptAdvisorSource as unknown as QueryDef<unknown, unknown>,
];
