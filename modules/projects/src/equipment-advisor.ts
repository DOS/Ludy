// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 3 (#12977): Read-only caller-RLS source query, deterministic
// Equipment Overdue, Utilization & Idle Rental Cost Engine (authoritative server-side
// verdict, decimal.js accrued rental burn redacted to [] for non-managers, missing
// return/damage photos, damaged/lost follow-up, unrecorded rental expenses, and long-term
// maintenance backlog), and atomic manager-gated human-approved proposal command
// (create_followup_task | create_equipment_audit_note) for @Vy (gm) Equipment Advisor.
// Strict RBAC (WRITERS on source with non-manager rental-burn redaction; assertCanManage
// + assertNotArchived on apply_proposal), PII/serial/note omission & scrubbing before LLM
// handoff, strict safe non-destructive allowlist (NEVER auto-returns, auto-cancels,
// auto-retires, overrides quarantine, or auto-posts project expenses).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_EQUIPMENT_ADVISOR_ASSETS_SCAN_MAX,
  PROJECT_EQUIPMENT_ADVISOR_CHECKOUTS_SCAN_MAX,
  PROJECT_EQUIPMENT_ADVISOR_FINDINGS_MAX,
  PROJECT_EQUIPMENT_ADVISOR_HIGHLIGHTS_MAX,
  PROJECT_EQUIPMENT_ADVISOR_IDLE_RENTAL_DAYS,
  PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS,
  PROJECT_EQUIPMENT_ADVISOR_PROPOSALS_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX,
  vietnamToday,
  zProjectEquipmentAdvisorAnalyzeInput,
  zProjectEquipmentApplyProposalInput,
  type ProjectEquipmentAdvisorFinding,
  type ProjectEquipmentAdvisorIssueCategory,
  type ProjectEquipmentAdvisorPriority,
  type ProjectEquipmentAdvisorProposal,
  type ProjectEquipmentAdvisorProposalKind,
  type ProjectEquipmentAdvisorRentalBurn,
  type ProjectEquipmentAdvisorSeverity,
  type ProjectEquipmentAdvisorStats,
  type ProjectEquipmentAdvisorVerdict,
  type ProjectEquipmentApplyProposalResult,
  type ProjectEquipmentAssetCategoryContract,
  type ProjectEquipmentAssetOwnershipKindContract,
  type ProjectEquipmentAssetStatusContract,
  type ProjectEquipmentCheckoutStatusContract,
  type ProjectEquipmentConditionContract,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { toDateString, toIso } from './expenses.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  loadProject,
  userOf,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

export const PROJECT_EQUIPMENT_AUDIT_NOTE_TAG = 'equipment-audit' as const;

const ZERO = new Decimal(0);
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const PROJECT_EQUIPMENT_ADVISOR_LONG_RENTAL_DAYS = 30;

const CHECKOUT_BOUND_CATEGORIES = new Set<ProjectEquipmentAdvisorIssueCategory>([
  'overdue_checkout',
  'idle_rental_burn',
  'missing_return_photo',
  'damaged_or_lost_followup',
  'unrecorded_rental_expense',
]);

const ASSET_BOUND_CATEGORIES = new Set<ProjectEquipmentAdvisorIssueCategory>([
  'maintenance_backlog',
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
  /(?<![\p{L}\p{N}])(?:[Nn]gười\s+[Gg]iữ|[Nn]guoi\s+[Gg]iu|[Nn]gười\s+[Nn]hận|[Nn]guoi\s+[Nn]han|[Nn]gười\s+[Ll]iên\s+[Hh]ệ|[Nn]guoi\s+[Ll]ien\s+[Hh]e|[Ll]iên\s+[Hh]ệ|[Ll]ien\s+[Hh]e|[Cc]ustodian|[Cc]ontact|[Aa]uthor|[Ss]upervisor|[Ff]oreman)\s*[:-]\s*[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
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

export function stripEquipmentAdvisorPii(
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
    const sorted = [
      ...new Set(extraRedactTokens.map((t) => t.trim()).filter((t) => t.length >= 3)),
    ].sort((a, b) => b.length - a.length);
    for (const token of sorted) {
      const flags = !/[\s@./:]/.test(token) ? 'gu' : 'giu';
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(token)}(?![\\p{L}\\p{N}])`, flags);
      text = text.replace(re, '[redacted]');
    }
  }

  text = text.replace(/\s+/g, ' ').trim();
  return sliceUtf16Safe(text, maxLen);
}

function diffIsoDays(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split('-').map(Number);
  const [ty, tm, td] = toIso.split('-').map(Number);
  if (!fy || !fm || !fd || !ty || !tm || !td) return 0;
  const fromDate = new Date(0);
  fromDate.setUTCFullYear(fy, fm - 1, fd);
  const toDate = new Date(0);
  toDate.setUTCFullYear(ty, tm - 1, td);
  return Math.max(0, Math.floor((toDate.getTime() - fromDate.getTime()) / MS_PER_DAY));
}

function toVietnamDateIso(ts: Date | string): string {
  const dt = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(dt.getTime())) return vietnamToday(new Date());
  return vietnamToday(dt);
}

function computeElapsedDays(checkedOutAt: Date | string, now: Date): number {
  const diffMs = now.getTime() - new Date(toIso(checkedOutAt)).getTime();
  if (diffMs <= 0) return 0;
  return Math.min(PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX, Math.ceil(diffMs / MS_PER_DAY));
}

function formatMoney2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

function severityRank(severity: ProjectEquipmentAdvisorSeverity): number {
  if (severity === 'critical') return 0;
  if (severity === 'warn') return 1;
  return 2;
}

export interface ProjectEquipmentAdvisorCheckoutSource {
  id: string;
  checkoutNumber: string;
  assetId: string;
  assetCode: string;
  assetName: string;
  assetCategory: ProjectEquipmentAssetCategoryContract;
  ownershipKind: ProjectEquipmentAssetOwnershipKindContract;
  status: ProjectEquipmentCheckoutStatusContract;
  hasCustodian: boolean;
  checkedOutDate: string;
  expectedReturnDate: string | null;
  returnedDate: string | null;
  isOverdue: boolean;
  daysOverdue: number;
  elapsedDays: number;
  checkoutCondition: ProjectEquipmentConditionContract;
  returnCondition: ProjectEquipmentConditionContract | null;
  dailyRentalRate: string | null;
  accruedRentalBurn: string | null;
  rentalTotal: string | null;
  currency: string;
  hasExpense: boolean;
  checkoutPhotoCount: number;
  returnPhotoCount: number;
  damagePhotoCount: number;
  totalPhotoCount: number;
}

export interface ProjectEquipmentAdvisorAssetSource {
  id: string;
  code: string;
  name: string;
  category: ProjectEquipmentAssetCategoryContract;
  ownershipKind: ProjectEquipmentAssetOwnershipKindContract;
  status: ProjectEquipmentAssetStatusContract;
  dailyRentalRate: string | null;
  currency: string;
  daysInMaintenance: number;
  hasActiveCheckout: boolean;
}

export interface ProjectEquipmentAdvisorSource {
  projectId: string;
  projectName: string;
  displayProjectName: string;
  checkoutId: string | null;
  assetId: string | null;
  asOfDate: string;
  locale: 'vi' | 'en';
  verdict: ProjectEquipmentAdvisorVerdict;
  checkouts: ProjectEquipmentAdvisorCheckoutSource[];
  assets: ProjectEquipmentAdvisorAssetSource[];
  stats: ProjectEquipmentAdvisorStats;
  verifiedCategories: ProjectEquipmentAdvisorIssueCategory[];
  deterministicSummary: string;
  deterministicHighlights: string[];
  deterministicFindings: ProjectEquipmentAdvisorFinding[];
  deterministicAuditChecklist: string;
  deterministicProposals: ProjectEquipmentAdvisorProposal[];
  notesEnabled: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawCheckoutAdvisorRow {
  id: string;
  asset_id: string;
  asset_code: string;
  asset_name: string;
  asset_category: ProjectEquipmentAssetCategoryContract;
  asset_ownership_kind: ProjectEquipmentAssetOwnershipKindContract;
  asset_serial_number: string;
  asset_vendor_name: string;
  checkout_number: string;
  status: ProjectEquipmentCheckoutStatusContract;
  custodian_member_id: string | null;
  custodian_name: string;
  checked_out_at: Date | string;
  expected_return_date: Date | string | null;
  returned_at: Date | string | null;
  checkout_condition: ProjectEquipmentConditionContract;
  return_condition: ProjectEquipmentConditionContract | null;
  daily_rental_rate: string;
  currency: string;
  rental_total: string;
  expense_id: string | null;
  created_by: string;
  checkout_photo_count: number;
  return_photo_count: number;
  damage_photo_count: number;
  total_photo_count: number;
}

interface RawAssetAdvisorRow {
  id: string;
  code: string;
  name: string;
  category: ProjectEquipmentAssetCategoryContract;
  ownership_kind: ProjectEquipmentAssetOwnershipKindContract;
  serial_number: string;
  vendor_name: string;
  daily_rental_rate: string;
  currency: string;
  status: ProjectEquipmentAssetStatusContract;
  maintenance_started_at: Date | string | null;
  updated_at: Date | string;
  created_by: string;
  has_active_checkout: boolean;
}

function buildDeterministicSummary(args: {
  locale: 'vi' | 'en';
  verdict: ProjectEquipmentAdvisorVerdict;
  stats: ProjectEquipmentAdvisorStats;
}): string {
  const { locale, verdict, stats } = args;
  const burnText =
    !stats.rentalBurnRedacted && stats.accruedRentalBurnByCurrency.length > 0
      ? stats.accruedRentalBurnByCurrency
          .map((b) => `${b.accruedAmount} ${b.currency}`)
          .join(', ')
      : null;

  if (stats.totalAssets === 0 && stats.activeCheckouts === 0 && stats.criticalCount === 0 && stats.warnCount === 0) {
    return locale === 'en'
      ? 'No equipment assets or checkouts found in this scope yet.'
      : 'Chưa có thiết bị hoặc phiếu mượn thiết bị nào trong phạm vi này.';
  }

  if (verdict === 'healthy') {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Equipment custody is healthy: ${stats.activeCheckouts} active checkout(s), 0 overdue returns, 0 missing return/damage photos, and 0 long-term maintenance backlogs across ${stats.totalAssets} asset(s).`
        : `Tình trạng quản lý thiết bị ổn định: ${stats.activeCheckouts} phiếu mượn đang mở, 0 phiếu quá hạn trả, 0 phiếu thiếu ảnh hoàn trả/hư hỏng và 0 thiết bị tồn đọng bảo trì trên ${stats.totalAssets} thiết bị.`,
      600,
    );
  }

  if (verdict === 'critical') {
    const burnClauseEn = burnText ? ` Accrued active rental burn: ${burnText}.` : '';
    const burnClauseVi = burnText ? ` Chi phí thuê tích lũy đang chạy: ${burnText}.` : '';
    return sliceUtf16Safe(
      locale === 'en'
        ? `Equipment requires urgent attention: ${stats.overdueCheckouts} overdue checkout(s), ${stats.damagedOrLostCount} damaged/lost record(s), and ${stats.missingPhotoCount} missing condition photo(s).${burnClauseEn} All returns and expense postings require human confirmation.`
        : `Cần xử lý gấp về thiết bị: ${stats.overdueCheckouts} phiếu quá hạn trả, ${stats.damagedOrLostCount} phiếu hư hỏng/mất và ${stats.missingPhotoCount} phiếu thiếu ảnh tình trạng.${burnClauseVi} Việc trả thiết bị và ghi chi phí thuê luôn do quản lý xác nhận.`,
      600,
    );
  }

  const burnClauseEn = burnText ? ` Accrued active rental burn: ${burnText}.` : '';
  const burnClauseVi = burnText ? ` Chi phí thuê tích lũy đang chạy: ${burnText}.` : '';
  return sliceUtf16Safe(
    locale === 'en'
      ? `Equipment needs review: ${stats.activeCheckouts} active checkout(s), ${stats.overdueCheckouts} overdue, ${stats.missingPhotoCount} missing return/damage photo(s), ${stats.unrecordedRentalExpenseCount} unrecorded rental expense(s), and ${stats.longMaintenanceAssetCount} long-term maintenance asset(s).${burnClauseEn}`
      : `Cần rà soát thiết bị: ${stats.activeCheckouts} phiếu đang mượn, ${stats.overdueCheckouts} quá hạn, ${stats.missingPhotoCount} thiếu ảnh trả/hư hỏng, ${stats.unrecordedRentalExpenseCount} phiếu thuê chưa ghi chi phí và ${stats.longMaintenanceAssetCount} thiết bị bảo trì lâu ngày.${burnClauseVi}`,
    600,
  );
}

function buildDeterministicHighlights(args: {
  locale: 'vi' | 'en';
  stats: ProjectEquipmentAdvisorStats;
  checkoutsTruncated: boolean;
  assetsTruncated: boolean;
}): string[] {
  const { locale, stats, checkoutsTruncated, assetsTruncated } = args;
  const out: string[] = [];
  if (locale === 'en') {
    out.push(
      `Custody overview: ${stats.totalAssets} asset(s), ${stats.activeCheckouts} active checkout(s) (${stats.rentedActiveCheckouts} rented, ${stats.overdueCheckouts} overdue).`,
    );
    if (!stats.rentalBurnRedacted && stats.accruedRentalBurnByCurrency.length > 0) {
      const burn = stats.accruedRentalBurnByCurrency
        .map((b) => `${b.accruedAmount} ${b.currency} (${b.activeRentedCount} active)`)
        .join(', ');
      out.push(`Accrued active rental burn: ${burn}.`);
    }
    if (stats.missingPhotoCount > 0) {
      out.push(
        `${stats.missingPhotoCount} returned or damaged/lost checkout(s) have no return or damage condition photo.`,
      );
    }
    if (stats.unrecordedRentalExpenseCount > 0) {
      out.push(
        `${stats.unrecordedRentalExpenseCount} closed rented checkout(s) have not been linked to a project expense yet.`,
      );
    }
    if (stats.longMaintenanceAssetCount > 0) {
      out.push(
        `${stats.longMaintenanceAssetCount} equipment asset(s) have been in maintenance for ${PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS}+ days.`,
      );
    }
    if (checkoutsTruncated || assetsTruncated) {
      out.push(
        'Bounded scan applied to detailed findings; summary metrics reflect all rows in this scope.',
      );
    }
  } else {
    out.push(
      `Tổng quan thiết bị: ${stats.totalAssets} thiết bị, ${stats.activeCheckouts} phiếu đang mượn (${stats.rentedActiveCheckouts} thiết bị thuê ngoài, ${stats.overdueCheckouts} phiếu quá hạn).`,
    );
    if (!stats.rentalBurnRedacted && stats.accruedRentalBurnByCurrency.length > 0) {
      const burn = stats.accruedRentalBurnByCurrency
        .map((b) => `${b.accruedAmount} ${b.currency} (${b.activeRentedCount} phiếu)`)
        .join(', ');
      out.push(`Chi phí thuê tích lũy đang chạy: ${burn}.`);
    }
    if (stats.missingPhotoCount > 0) {
      out.push(
        `Có ${stats.missingPhotoCount} phiếu trả hoặc hư hỏng/mất chưa có ảnh minh chứng tình trạng.`,
      );
    }
    if (stats.unrecordedRentalExpenseCount > 0) {
      out.push(
        `Có ${stats.unrecordedRentalExpenseCount} phiếu thuê đã đóng nhưng chưa ghi nhận chi phí dự án.`,
      );
    }
    if (stats.longMaintenanceAssetCount > 0) {
      out.push(
        `Có ${stats.longMaintenanceAssetCount} thiết bị nằm ở trạng thái bảo trì từ ${PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS} ngày trở lên.`,
      );
    }
    if (checkoutsTruncated || assetsTruncated) {
      out.push(
        'Danh sách chi tiết được giới hạn theo ngưỡng quét; chỉ số tổng hợp vẫn tính đầy đủ toàn phạm vi.',
      );
    }
  }
  return out.slice(0, PROJECT_EQUIPMENT_ADVISOR_HIGHLIGHTS_MAX);
}

function buildDeterministicAuditChecklist(args: {
  locale: 'vi' | 'en';
  projectName: string;
  asOfDate: string;
  verdict: ProjectEquipmentAdvisorVerdict;
  findings: readonly ProjectEquipmentAdvisorFinding[];
}): string {
  const { locale, projectName, asOfDate, verdict, findings } = args;
  if (findings.length === 0) {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Equipment custody checklist for ${projectName} (${asOfDate}, verdict: ${verdict}): No open overdue, idle rental burn, missing photo, or maintenance risks detected.`
        : `Danh mục kiểm tra thiết bị dự án ${projectName} (${asOfDate}, trạng thái: ${verdict}): Không phát hiện phiếu quá hạn, chi phí thuê chờ nhàn rỗi, thiếu ảnh hay tồn đọng bảo trì.`,
      1600,
    );
  }
  const items = findings.slice(0, 8).map((f, idx) => {
    const ref = f.checkoutNumber ?? f.assetCode ?? 'EQUIPMENT';
    return `${idx + 1}. [${ref}] ${f.title}`;
  });
  const header =
    locale === 'en'
      ? `Equipment audit checklist for ${projectName} (${asOfDate}, verdict: ${verdict}): Review and confirm the following items manually:`
      : `Danh mục rà soát thiết bị dự án ${projectName} (${asOfDate}, trạng thái: ${verdict}): Quản lý kiểm tra và xác nhận thủ công các mục sau:`;
  return sliceUtf16Safe(`${header} ${items.join(' ')}`, 1600);
}

function computeSafeAccruedRentalBurn(
  dailyRateStr: string,
  elapsedDays: number,
): { dec: InstanceType<typeof Decimal>; formatted: string } {
  const rate = money(dailyRateStr);
  const clampedDays = Math.max(
    0,
    Math.min(Math.trunc(elapsedDays), PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX),
  );
  const dec = rate.mul(clampedDays).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { dec, formatted: formatMoney2(dec) };
}

function amountFreeFindingDetailForTask(
  finding: ProjectEquipmentAdvisorFinding,
  locale: 'vi' | 'en',
): string {
  const ref = finding.checkoutNumber ?? finding.assetCode ?? 'EQUIPMENT';
  if (finding.category === 'idle_rental_burn') {
    return locale === 'en'
      ? `Active rental checkout ${ref} has remained open and needs manual utilization verification and return confirmation.`
      : `Phiếu thuê ${ref} đang mở dài ngày và cần kiểm tra mức sử dụng cũng như xác nhận lịch hoàn trả thủ công.`;
  }
  if (finding.category === 'unrecorded_rental_expense') {
    return locale === 'en'
      ? `Closed rental checkout ${ref} has no linked project expense and requires manual manager reconciliation.`
      : `Phiếu thuê ${ref} đã đóng nhưng chưa liên kết khoản chi dự án và cần quản lý đối chiếu thủ công.`;
  }
  return finding.detail;
}

function amountFreeFindingTitleForTask(
  finding: ProjectEquipmentAdvisorFinding,
  locale: 'vi' | 'en',
): string {
  const ref = finding.checkoutNumber ?? finding.assetCode ?? 'EQUIPMENT';
  if (finding.category === 'idle_rental_burn') {
    return locale === 'en'
      ? `${ref}: active rental requires utilization check`
      : `${ref}: thiết bị thuê đang mở cần rà soát lịch trả`;
  }
  if (finding.category === 'unrecorded_rental_expense') {
    return locale === 'en'
      ? `${ref}: rental return pending expense reconciliation`
      : `${ref}: phiếu thuê đã trả cần đối chiếu chi phí`;
  }
  return finding.title;
}

function buildDeterministicProposals(args: {
  locale: 'vi' | 'en';
  findings: readonly ProjectEquipmentAdvisorFinding[];
  notesEnabled: boolean;
}): ProjectEquipmentAdvisorProposal[] {
  const { locale, findings, notesEnabled } = args;
  if (findings.length === 0) return [];

  const groups = new Map<
    string,
    {
      checkoutId: string | null;
      checkoutNumber: string | null;
      assetId: string | null;
      assetCode: string | null;
      findings: ProjectEquipmentAdvisorFinding[];
    }
  >();

  for (const f of findings) {
    if (f.checkoutId === null && f.assetId === null) continue;
    const key =
      f.checkoutId !== null ? `checkout:${f.checkoutId}` : `asset:${f.assetId ?? 'none'}`;
    const bucket = groups.get(key) ?? {
      checkoutId: f.checkoutId,
      checkoutNumber: f.checkoutNumber,
      assetId: f.assetId,
      assetCode: f.assetCode,
      findings: [],
    };
    bucket.findings.push(f);
    groups.set(key, bucket);
  }

  const orderedGroups = [...groups.values()].sort((a, b) => {
    const aMin = Math.min(...a.findings.map((f) => severityRank(f.severity)));
    const bMin = Math.min(...b.findings.map((f) => severityRank(f.severity)));
    if (aMin !== bMin) return aMin - bMin;
    const aRef = a.checkoutNumber ?? a.assetCode ?? '';
    const bRef = b.checkoutNumber ?? b.assetCode ?? '';
    return aRef.localeCompare(bRef);
  });

  const proposals: ProjectEquipmentAdvisorProposal[] = [];

  for (const group of orderedGroups) {
    if (proposals.length >= PROJECT_EQUIPMENT_ADVISOR_PROPOSALS_MAX) break;
    const categories = [...new Set(group.findings.map((f) => f.category))].slice(0, 6);
    const hasCritical = group.findings.some((f) => f.severity === 'critical');
    const hasWarn = group.findings.some((f) => f.severity === 'warn');
    const priority: ProjectEquipmentAdvisorPriority = hasCritical
      ? 'high'
      : hasWarn
        ? 'medium'
        : 'low';

    const isAuditNoteOnly =
      notesEnabled &&
      categories.every(
        (c) =>
          c === 'idle_rental_burn' ||
          c === 'unrecorded_rental_expense' ||
          c === 'maintenance_backlog',
      );

    const kind: ProjectEquipmentAdvisorProposalKind = isAuditNoteOnly
      ? 'create_equipment_audit_note'
      : 'create_followup_task';

    const refLabel = group.checkoutNumber ?? group.assetCode ?? 'EQUIPMENT';
    const summaryList = group.findings
      .slice(0, 4)
      .map((f) =>
        kind === 'create_followup_task' ? amountFreeFindingTitleForTask(f, locale) : f.title,
      )
      .join('; ');
    const detailList = group.findings
      .slice(0, 4)
      .map((f) =>
        kind === 'create_followup_task' ? amountFreeFindingDetailForTask(f, locale) : f.detail,
      )
      .join(' ');

    const title = sliceUtf16Safe(
      locale === 'en'
        ? kind === 'create_followup_task'
          ? `[Follow up ${refLabel}] Resolve ${group.findings.length} equipment risk(s)`
          : `[Equipment audit ${refLabel}] Review rental & maintenance note`
        : kind === 'create_followup_task'
          ? `[Theo dõi ${refLabel}] Xử lý ${group.findings.length} cảnh báo thiết bị`
          : `[Kiểm tra thiết bị ${refLabel}] Ghi chú đối chiếu thuê và bảo trì`,
      200,
    );

    const description = sliceUtf16Safe(
      locale === 'en'
        ? `Equipment custody follow-up for ${refLabel}: ${detailList} All check-out returns, asset status updates, and project expense postings remain manual human actions.`
        : `Theo dõi quản lý thiết bị cho ${refLabel}: ${detailList} Mọi thao tác trả thiết bị, đổi trạng thái tài sản và hạch toán chi phí thuê đều do quản lý tự thực hiện.`,
      800,
    );

    const rationale = sliceUtf16Safe(
      locale === 'en'
        ? `Flagged during equipment utilization review: ${summaryList}`
        : `Phát hiện khi rà soát tình trạng sử dụng thiết bị: ${summaryList}`,
      260,
    );

    proposals.push({
      id: `proposal-${proposals.length + 1}`,
      kind,
      priority,
      checkoutId: group.checkoutId,
      checkoutNumber: group.checkoutNumber,
      assetId: group.assetId,
      assetCode: group.assetCode,
      title,
      description,
      rationale,
      categories,
      tainted: true,
      humanApprovalRequired: true,
    });
  }

  return proposals;
}

export const projectEquipmentAdvisorSource = defineQuery({
  name: 'projects.equipment_advisor.source',
  input: zProjectEquipmentAdvisorAnalyzeInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectEquipmentAdvisorSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const canManage = canManageProject(
      ctx.role as MemberRole,
      userId,
      project.owner_user_id,
    );
    const canManageCatalog = ctx.role === 'owner' || ctx.role === 'admin';

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const now = new Date();
    const asOfDate = vietnamToday(now);
    const idleRentalCutoffIso = new Date(
      now.getTime() - (PROJECT_EQUIPMENT_ADVISOR_IDLE_RENTAL_DAYS - 1) * MS_PER_DAY,
    ).toISOString();
    const longRentalCutoffIso = new Date(
      now.getTime() - (PROJECT_EQUIPMENT_ADVISOR_LONG_RENTAL_DAYS - 1) * MS_PER_DAY,
    ).toISOString();

    const scopedCheckoutId: string | null = input.checkoutId ?? null;
    const scopedAssetId: string | null = input.assetId ?? null;

    if (scopedCheckoutId !== null) {
      const coCheck = await ctx.trx
        .selectFrom('ludy_projects.project_equipment_checkouts')
        .select(['id', 'asset_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', scopedCheckoutId)
        .executeTakeFirst();
      if (!coCheck) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_CHECKOUT_NOT_FOUND',
          404,
          'Không tìm thấy phiếu mượn thiết bị này trong dự án',
        );
      }
      if (scopedAssetId !== null && coCheck.asset_id !== scopedAssetId) {
        const assetExists = await ctx.trx
          .selectFrom('ludy_projects.project_equipment_assets')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', scopedAssetId)
          .executeTakeFirst();
        if (!assetExists) {
          throw new DomainError(
            'PROJECT_EQUIPMENT_ASSET_NOT_FOUND',
            404,
            'Không tìm thấy thiết bị này trong danh mục công ty',
          );
        }
        throw new DomainError(
          'PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH',
          422,
          'Phiếu mượn thiết bị không thuộc thiết bị đã chỉ định',
        );
      }
    } else if (scopedAssetId !== null) {
      const assetCheck = await ctx.trx
        .selectFrom('ludy_projects.project_equipment_assets')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', scopedAssetId)
        .executeTakeFirst();
      if (!assetCheck) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_ASSET_NOT_FOUND',
          404,
          'Không tìm thấy thiết bị này trong danh mục công ty',
        );
      }
    }

    const checkoutScopeSql =
      scopedCheckoutId !== null
        ? sql`c.id = ${scopedCheckoutId}::uuid`
        : scopedAssetId !== null
          ? sql`c.asset_id = ${scopedAssetId}::uuid`
          : sql`TRUE`;

    const assetScopeSql =
      scopedAssetId !== null
        ? sql`a.id = ${scopedAssetId}::uuid`
        : scopedCheckoutId !== null
          ? sql`a.id = (SELECT c2.asset_id FROM ludy_projects.project_equipment_checkouts c2 WHERE c2.org_id = ${ctx.orgId}::uuid AND c2.project_id = ${project.id}::uuid AND c2.id = ${scopedCheckoutId}::uuid)`
          : sql`TRUE`;

    const [
      { rows: checkoutStatsRows },
      { rows: assetStatsRows },
      { rows: activeRentedBurnRows },
      { rows: rawCheckoutsFetched },
      { rows: rawAssetsFetched },
      aiAccess,
      aiMeta,
    ] = await Promise.all([
      sql<{
        active_checkouts: string;
        overdue_checkouts: string;
        rented_active_checkouts: string;
        missing_photo_count: string;
        damaged_or_lost_count: string;
        unrecorded_rental_expense_count: string;
      }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE c.status = 'checked_out')::text AS active_checkouts,
          pg_catalog.count(*) FILTER (
            WHERE c.status = 'checked_out'
              AND c.expected_return_date IS NOT NULL
              AND c.expected_return_date < ${asOfDate}::date
          )::text AS overdue_checkouts,
          pg_catalog.count(*) FILTER (
            WHERE c.status = 'checked_out'
              AND a.ownership_kind = 'rented'
          )::text AS rented_active_checkouts,
          pg_catalog.count(*) FILTER (
            WHERE c.status IN ('returned', 'lost_damaged')
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_projects.project_equipment_photos p
                WHERE p.org_id = c.org_id
                  AND p.project_id = c.project_id
                  AND p.checkout_id = c.id
                  AND p.kind IN ('return', 'damage')
              )
          )::text AS missing_photo_count,
          pg_catalog.count(*) FILTER (
            WHERE c.status = 'lost_damaged'
               OR (c.status = 'returned' AND c.return_condition = 'damaged')
          )::text AS damaged_or_lost_count,
          pg_catalog.count(*) FILTER (
            WHERE c.status IN ('returned', 'lost_damaged')
              AND c.rental_total > 0
              AND c.expense_id IS NULL
          )::text AS unrecorded_rental_expense_count
        FROM ludy_projects.project_equipment_checkouts c
        JOIN ludy_projects.project_equipment_assets a
          ON a.org_id = c.org_id AND a.id = c.asset_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.project_id = ${project.id}::uuid
          AND ${checkoutScopeSql}`.execute(ctx.trx),
      sql<{
        total_assets: string;
        long_maintenance_asset_count: string;
      }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE a.status <> 'retired')::text AS total_assets,
          pg_catalog.count(*) FILTER (
            WHERE a.status = 'maintenance'
              AND (COALESCE(a.maintenance_started_at, a.updated_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                <= (${asOfDate}::date - ${PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS}::int)
          )::text AS long_maintenance_asset_count
        FROM ludy_projects.project_equipment_assets a
        WHERE a.org_id = ${ctx.orgId}::uuid
          AND ${assetScopeSql}`.execute(ctx.trx),
      canManage
        ? sql<{
            currency: string;
            daily_rental_rate: string;
            checked_out_at: Date | string;
          }>`
            SELECT
              c.currency,
              c.daily_rental_rate::text AS daily_rental_rate,
              c.checked_out_at
            FROM ludy_projects.project_equipment_checkouts c
            JOIN ludy_projects.project_equipment_assets a
              ON a.org_id = c.org_id AND a.id = c.asset_id
            WHERE c.org_id = ${ctx.orgId}::uuid
              AND c.project_id = ${project.id}::uuid
              AND c.status = 'checked_out'
              AND a.ownership_kind = 'rented'
              AND c.daily_rental_rate > 0
              AND ${checkoutScopeSql}`.execute(ctx.trx)
        : Promise.resolve({
            rows: [] as Array<{
              currency: string;
              daily_rental_rate: string;
              checked_out_at: Date | string;
            }>,
          }),
      sql<RawCheckoutAdvisorRow>`
        SELECT
          c.id::text AS id,
          c.asset_id::text AS asset_id,
          a.code AS asset_code,
          a.name AS asset_name,
          a.category::text AS asset_category,
          a.ownership_kind::text AS asset_ownership_kind,
          a.serial_number AS asset_serial_number,
          a.vendor_name AS asset_vendor_name,
          c.checkout_number,
          c.status::text AS status,
          c.custodian_member_id::text AS custodian_member_id,
          c.custodian_name,
          c.checked_out_at,
          c.expected_return_date::text AS expected_return_date,
          c.returned_at,
          c.checkout_condition::text AS checkout_condition,
          c.return_condition::text AS return_condition,
          c.daily_rental_rate::text AS daily_rental_rate,
          c.currency,
          c.rental_total::text AS rental_total,
          c.expense_id::text AS expense_id,
          c.created_by::text AS created_by,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_equipment_photos p
              WHERE p.org_id = c.org_id
                AND p.project_id = c.project_id
                AND p.checkout_id = c.id
                AND p.kind = 'checkout'
            ),
            0
          )::int AS checkout_photo_count,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_equipment_photos p
              WHERE p.org_id = c.org_id
                AND p.project_id = c.project_id
                AND p.checkout_id = c.id
                AND p.kind = 'return'
            ),
            0
          )::int AS return_photo_count,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_equipment_photos p
              WHERE p.org_id = c.org_id
                AND p.project_id = c.project_id
                AND p.checkout_id = c.id
                AND p.kind = 'damage'
            ),
            0
          )::int AS damage_photo_count,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_equipment_photos p
              WHERE p.org_id = c.org_id
                AND p.project_id = c.project_id
                AND p.checkout_id = c.id
            ),
            0
          )::int AS total_photo_count
        FROM ludy_projects.project_equipment_checkouts c
        JOIN ludy_projects.project_equipment_assets a
          ON a.org_id = c.org_id AND a.id = c.asset_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.project_id = ${project.id}::uuid
          AND c.status <> 'cancelled'
          AND ${checkoutScopeSql}
        ORDER BY
          CASE
            WHEN c.status = 'checked_out' AND c.expected_return_date IS NOT NULL AND c.expected_return_date < ${asOfDate}::date THEN 0
            WHEN c.status = 'lost_damaged' THEN 1
            WHEN c.status = 'checked_out'
              AND a.ownership_kind = 'rented'
              AND c.daily_rental_rate > 0
              AND (
                (c.expected_return_date IS NULL AND c.checked_out_at < ${idleRentalCutoffIso}::timestamptz)
                OR c.checked_out_at < ${longRentalCutoffIso}::timestamptz
              )
            THEN 2
            WHEN c.status = 'checked_out' AND a.ownership_kind = 'rented' THEN 3
            WHEN c.status = 'returned' AND c.return_condition = 'damaged' THEN 4
            WHEN c.status = 'returned' AND c.rental_total > 0 AND c.expense_id IS NULL THEN 5
            WHEN c.status IN ('returned', 'lost_damaged') AND NOT EXISTS (
              SELECT 1
              FROM ludy_projects.project_equipment_photos p
              WHERE p.org_id = c.org_id
                AND p.project_id = c.project_id
                AND p.checkout_id = c.id
                AND p.kind IN ('return', 'damage')
            ) THEN 6
            WHEN c.status = 'checked_out' THEN 7
            ELSE 8
          END ASC,
          c.expected_return_date ASC NULLS LAST,
          c.checked_out_at ASC,
          c.id DESC
        LIMIT ${PROJECT_EQUIPMENT_ADVISOR_CHECKOUTS_SCAN_MAX + 1}`.execute(ctx.trx),
      sql<RawAssetAdvisorRow>`
        SELECT
          a.id::text AS id,
          a.code,
          a.name,
          a.category::text AS category,
          a.ownership_kind::text AS ownership_kind,
          a.serial_number,
          a.vendor_name,
          a.daily_rental_rate::text AS daily_rental_rate,
          a.currency,
          a.status::text AS status,
          a.maintenance_started_at,
          a.updated_at,
          a.created_by::text AS created_by,
          EXISTS (
            SELECT 1
            FROM ludy_projects.project_equipment_checkouts c
            WHERE c.org_id = a.org_id
              AND c.asset_id = a.id
              AND c.status = 'checked_out'
          ) AS has_active_checkout
        FROM ludy_projects.project_equipment_assets a
        WHERE a.org_id = ${ctx.orgId}::uuid
          AND a.status <> 'retired'
          AND ${assetScopeSql}
        ORDER BY
          CASE
            WHEN a.status = 'maintenance'
              AND (COALESCE(a.maintenance_started_at, a.updated_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                <= (${asOfDate}::date - ${PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS}::int)
            THEN 0
            WHEN a.status = 'maintenance' THEN 1
            WHEN a.status = 'checked_out' AND a.ownership_kind = 'rented' THEN 2
            ELSE 3
          END ASC,
          CASE
            WHEN a.status = 'maintenance' THEN COALESCE(a.maintenance_started_at, a.updated_at)
            ELSE a.updated_at
          END ASC,
          a.id DESC
        LIMIT ${PROJECT_EQUIPMENT_ADVISOR_ASSETS_SCAN_MAX + 1}`.execute(ctx.trx),
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const checkoutsTruncated =
      rawCheckoutsFetched.length > PROJECT_EQUIPMENT_ADVISOR_CHECKOUTS_SCAN_MAX;
    const rawCheckoutRows = checkoutsTruncated
      ? rawCheckoutsFetched.slice(0, PROJECT_EQUIPMENT_ADVISOR_CHECKOUTS_SCAN_MAX)
      : rawCheckoutsFetched;

    const assetsTruncated =
      rawAssetsFetched.length > PROJECT_EQUIPMENT_ADVISOR_ASSETS_SCAN_MAX;
    const rawAssetRows = assetsTruncated
      ? rawAssetsFetched.slice(0, PROJECT_EQUIPMENT_ADVISOR_ASSETS_SCAN_MAX)
      : rawAssetsFetched;

    // Collect PII / sensitive tokens (member names/emails, custodian names, serial numbers)
    // to scrub them even if accidentally embedded inside project or asset names.
    const userIdsForRedaction = [
      ...new Set(
        [
          project.owner_user_id,
          ...rawCheckoutRows.flatMap((r) =>
            [r.created_by, r.custodian_member_id].filter((id): id is string => Boolean(id)),
          ),
          ...rawAssetRows.map((a) => a.created_by),
        ].filter((id): id is string => typeof id === 'string' && id.length > 0),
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
    for (const co of rawCheckoutRows) {
      for (const rawTok of [co.custodian_name, co.asset_serial_number, co.asset_vendor_name]) {
        const tok = rawTok?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (tok && tok.length >= 3) dynamicRedactTokens.push(tok);
      }
    }
    for (const asset of rawAssetRows) {
      for (const rawTok of [asset.serial_number, asset.vendor_name]) {
        const tok = rawTok?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (tok && tok.length >= 3) dynamicRedactTokens.push(tok);
      }
    }

    const cleanProjectName =
      stripEquipmentAdvisorPii(project.name, 160, dynamicRedactTokens) || 'Project';
    const displayProjectName = sliceUtf16Safe(
      project.name.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Project',
      200,
    );

    // Exact decimal.js accrued rental burn grouped by currency (redacted to [] for non-managers)
    const burnByCurrencyMap = new Map<
      string,
      { total: InstanceType<typeof Decimal>; count: number }
    >();
    if (canManage) {
      for (const row of activeRentedBurnRows) {
        const elapsed = computeElapsedDays(row.checked_out_at, now);
        const { dec: rentalTotalDec } = computeSafeAccruedRentalBurn(
          row.daily_rental_rate,
          elapsed,
        );
        const existing = burnByCurrencyMap.get(row.currency) ?? { total: ZERO, count: 0 };
        burnByCurrencyMap.set(row.currency, {
          total: existing.total.plus(rentalTotalDec),
          count: existing.count + 1,
        });
      }
    }
    const accruedRentalBurnByCurrency: ProjectEquipmentAdvisorRentalBurn[] = canManage
      ? [...burnByCurrencyMap.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([currency, bucket]) => ({
            currency,
            accruedAmount: formatMoney2(bucket.total),
            activeRentedCount: bucket.count,
          }))
      : [];

    // Build PII-stripped checkouts (custodianName, serialNumber, and raw notes are strictly omitted)
    const checkouts: ProjectEquipmentAdvisorCheckoutSource[] = rawCheckoutRows.map((row) => {
      const checkedOutDate = toVietnamDateIso(row.checked_out_at);
      const expectedReturnDate = row.expected_return_date
        ? toDateString(row.expected_return_date)
        : null;
      const returnedDate = row.returned_at ? toVietnamDateIso(row.returned_at) : null;
      const isOverdue =
        row.status === 'checked_out' &&
        expectedReturnDate !== null &&
        expectedReturnDate < asOfDate;
      const daysOverdue =
        isOverdue && expectedReturnDate ? diffIsoDays(expectedReturnDate, asOfDate) : 0;
      const elapsedDays =
        row.status === 'checked_out'
          ? computeElapsedDays(row.checked_out_at, now)
          : row.returned_at
            ? computeElapsedDays(row.checked_out_at, new Date(toIso(row.returned_at)))
            : 0;

      const dailyRateDec = money(row.daily_rental_rate);
      const hasPositiveRate = dailyRateDec.greaterThan(ZERO);
      const accruedBurn =
        canManage && row.status === 'checked_out' && row.asset_ownership_kind === 'rented' && hasPositiveRate
          ? computeSafeAccruedRentalBurn(row.daily_rental_rate, elapsedDays).formatted
          : null;

      return {
        id: row.id,
        checkoutNumber: row.checkout_number,
        assetId: row.asset_id,
        assetCode: row.asset_code,
        assetName:
          stripEquipmentAdvisorPii(row.asset_name, 140, dynamicRedactTokens) || row.asset_code,
        assetCategory: row.asset_category,
        ownershipKind: row.asset_ownership_kind,
        status: row.status,
        hasCustodian: Boolean(row.custodian_member_id || row.custodian_name.trim().length > 0),
        checkedOutDate,
        expectedReturnDate,
        returnedDate,
        isOverdue,
        daysOverdue,
        elapsedDays,
        checkoutCondition: row.checkout_condition,
        returnCondition: row.return_condition,
        dailyRentalRate: canManage ? formatMoney2(dailyRateDec) : null,
        accruedRentalBurn: accruedBurn,
        rentalTotal: canManage ? formatMoney2(money(row.rental_total)) : null,
        currency: row.currency,
        hasExpense: canManage ? row.expense_id !== null : false,
        checkoutPhotoCount: Number(row.checkout_photo_count ?? 0),
        returnPhotoCount: Number(row.return_photo_count ?? 0),
        damagePhotoCount: Number(row.damage_photo_count ?? 0),
        totalPhotoCount: Number(row.total_photo_count ?? 0),
      };
    });

    const assets: ProjectEquipmentAdvisorAssetSource[] = rawAssetRows.map((row) => {
      const maintenanceSinceIso = toVietnamDateIso(row.maintenance_started_at ?? row.updated_at);
      const daysInMaintenance =
        row.status === 'maintenance' ? diffIsoDays(maintenanceSinceIso, asOfDate) : 0;
      return {
        id: row.id,
        code: row.code,
        name: stripEquipmentAdvisorPii(row.name, 140, dynamicRedactTokens) || row.code,
        category: row.category,
        ownershipKind: row.ownership_kind,
        status: row.status,
        dailyRentalRate: canManageCatalog ? formatMoney2(money(row.daily_rental_rate)) : null,
        currency: row.currency,
        daysInMaintenance,
        hasActiveCheckout: Boolean(row.has_active_checkout),
      };
    });

    const coStat = checkoutStatsRows[0];
    const assetStat = assetStatsRows[0];
    const totalAssets = Number(assetStat?.total_assets ?? 0);
    const activeCheckouts = Number(coStat?.active_checkouts ?? 0);
    const overdueCheckouts = Number(coStat?.overdue_checkouts ?? 0);
    const rentedActiveCheckouts = Number(coStat?.rented_active_checkouts ?? 0);
    const missingPhotoCount = Number(coStat?.missing_photo_count ?? 0);
    const damagedOrLostCount = Number(coStat?.damaged_or_lost_count ?? 0);
    const unrecordedRentalExpenseCount = canManage
      ? Number(coStat?.unrecorded_rental_expense_count ?? 0)
      : 0;
    const longMaintenanceAssetCount = Number(assetStat?.long_maintenance_asset_count ?? 0);

    // -------------------------------------------------------------------------
    // Deterministic Equipment Overdue, Utilization & Idle Rental Cost Engine
    // -------------------------------------------------------------------------
    const findings: ProjectEquipmentAdvisorFinding[] = [];
    const categorySet = new Set<ProjectEquipmentAdvisorIssueCategory>();

    const addFinding = (item: Omit<ProjectEquipmentAdvisorFinding, 'id'>) => {
      categorySet.add(item.category);
      findings.push({
        id: `finding-${findings.length + 1}`,
        ...item,
      });
    };

    for (const co of checkouts) {
      if (co.isOverdue) {
        const isCritical = co.daysOverdue >= 7 || co.ownershipKind === 'rented';
        addFinding({
          severity: isCritical ? 'critical' : 'warn',
          category: 'overdue_checkout',
          checkoutId: co.id,
          checkoutNumber: co.checkoutNumber,
          assetId: co.assetId,
          assetCode: co.assetCode,
          title:
            locale === 'en'
              ? `${co.checkoutNumber} (${co.assetCode}): overdue by ${co.daysOverdue} day(s) (due ${co.expectedReturnDate ?? ''})`
              : `${co.checkoutNumber} (${co.assetCode}): quá hạn trả ${co.daysOverdue} ngày (hạn ${co.expectedReturnDate ?? ''})`,
          detail:
            locale === 'en'
              ? `Active checkout ${co.checkoutNumber} for ${co.assetName} (${co.ownershipKind}) passed its expected return date ${co.expectedReturnDate ?? ''} by ${co.daysOverdue} day(s). Confirm site return manually.`
              : `Phiếu mượn ${co.checkoutNumber} cho ${co.assetName} (${co.ownershipKind === 'rented' ? 'thiết bị thuê' : 'tài sản công ty'}) đã quá hạn trả ${co.expectedReturnDate ?? ''} được ${co.daysOverdue} ngày. Cần kiểm tra và xác nhận hoàn trả thủ công.`,
        });
      }

      const rawRow = rawCheckoutRows.find((r) => r.id === co.id);
      const hasPositiveDailyRate = rawRow ? money(rawRow.daily_rental_rate).greaterThan(ZERO) : false;
      const isIdleRentedBurn =
        co.status === 'checked_out' &&
        co.ownershipKind === 'rented' &&
        hasPositiveDailyRate &&
        (co.isOverdue ||
          (co.expectedReturnDate === null &&
            co.elapsedDays >= PROJECT_EQUIPMENT_ADVISOR_IDLE_RENTAL_DAYS) ||
          co.elapsedDays >= PROJECT_EQUIPMENT_ADVISOR_LONG_RENTAL_DAYS);

      if (isIdleRentedBurn) {
        const burnDetailEn =
          canManage && co.accruedRentalBurn !== null
            ? ` Accrued burn so far: ${co.accruedRentalBurn} ${co.currency} (${co.elapsedDays} day(s)).`
            : ` Checked out for ${co.elapsedDays} day(s).`;
        const burnDetailVi =
          canManage && co.accruedRentalBurn !== null
            ? ` Chi phí thuê tích lũy tạm tính: ${co.accruedRentalBurn} ${co.currency} (${co.elapsedDays} ngày).`
            : ` Đã xuất mượn ${co.elapsedDays} ngày.`;
        addFinding({
          severity: co.isOverdue ? 'critical' : 'warn',
          category: 'idle_rental_burn',
          checkoutId: co.id,
          checkoutNumber: co.checkoutNumber,
          assetId: co.assetId,
          assetCode: co.assetCode,
          title:
            locale === 'en'
              ? `${co.checkoutNumber} (${co.assetCode}): rented asset accruing idle rental burn (${co.elapsedDays}d)`
              : `${co.checkoutNumber} (${co.assetCode}): thiết bị thuê đang phát sinh chi phí chờ (${co.elapsedDays} ngày)`,
          detail:
            locale === 'en'
              ? `Rented equipment ${co.assetCode} (${co.assetName}) on ${co.checkoutNumber} remains active.${burnDetailEn} Verify utilization or schedule human return to stop ongoing rental cost.`
              : `Thiết bị thuê ${co.assetCode} (${co.assetName}) thuộc phiếu ${co.checkoutNumber} vẫn đang mở.${burnDetailVi} Cần rà soát mức độ sử dụng hoặc lên lịch trả thiết bị để tránh phát sinh thêm chi phí thuê.`,
        });
      }

      if (co.status === 'returned' || co.status === 'lost_damaged') {
        const missingReturnOrDamagePhoto = co.returnPhotoCount + co.damagePhotoCount === 0;
        if (missingReturnOrDamagePhoto) {
          const isSevere = co.status === 'lost_damaged' || co.returnCondition === 'damaged';
          addFinding({
            severity: isSevere ? 'critical' : 'warn',
            category: 'missing_return_photo',
            checkoutId: co.id,
            checkoutNumber: co.checkoutNumber,
            assetId: co.assetId,
            assetCode: co.assetCode,
            title:
              locale === 'en'
                ? `${co.checkoutNumber} (${co.assetCode}): missing return or damage condition photo`
                : `${co.checkoutNumber} (${co.assetCode}): thiếu ảnh minh chứng hoàn trả hoặc hư hỏng`,
            detail:
              locale === 'en'
                ? `Closed checkout ${co.checkoutNumber} (${co.status}) has 0 return/damage condition photos attached. Upload visual evidence for custody audit.`
                : `Phiếu ${co.checkoutNumber} (${co.status === 'lost_damaged' ? 'mất/hư hỏng' : 'đã trả'}) hiện có 0 ảnh hoàn trả hoặc ảnh hư hỏng. Cần bổ sung ảnh minh chứng tình trạng thiết bị.`,
          });
        }

        if (co.status === 'lost_damaged' || co.returnCondition === 'damaged') {
          addFinding({
            severity: co.status === 'lost_damaged' ? 'critical' : 'warn',
            category: 'damaged_or_lost_followup',
            checkoutId: co.id,
            checkoutNumber: co.checkoutNumber,
            assetId: co.assetId,
            assetCode: co.assetCode,
            title:
              locale === 'en'
                ? `${co.checkoutNumber} (${co.assetCode}): ${co.status === 'lost_damaged' ? 'lost or damaged checkout' : 'returned in damaged condition'} needs follow-up`
                : `${co.checkoutNumber} (${co.assetCode}): thiết bị ${co.status === 'lost_damaged' ? 'mất hoặc hư hỏng' : 'trả về trong tình trạng hư hỏng'} cần xử lý`,
            detail:
              locale === 'en'
                ? `Checkout ${co.checkoutNumber} for ${co.assetName} closed with condition ${co.returnCondition ?? 'damaged'}. Confirm repair, replacement, or vendor claim manually.`
                : `Phiếu ${co.checkoutNumber} của ${co.assetName} ghi nhận tình trạng ${co.returnCondition ?? 'damaged'}. Quản lý cần đối chiếu sửa chữa, bồi hoàn hoặc làm việc với nhà cung cấp.`,
          });
        }

        const hasPositiveRentalTotal = rawRow ? money(rawRow.rental_total).greaterThan(ZERO) : false;
        if (canManage && hasPositiveRentalTotal && !co.hasExpense) {
          const amountClauseEn =
            canManage && co.rentalTotal !== null
              ? ` (${co.rentalTotal} ${co.currency})`
              : '';
          const amountClauseVi =
            canManage && co.rentalTotal !== null
              ? ` (${co.rentalTotal} ${co.currency})`
              : '';
          addFinding({
            severity: 'warn',
            category: 'unrecorded_rental_expense',
            checkoutId: co.id,
            checkoutNumber: co.checkoutNumber,
            assetId: co.assetId,
            assetCode: co.assetCode,
            title:
              locale === 'en'
                ? `${co.checkoutNumber} (${co.assetCode}): rental return has no linked project expense`
                : `${co.checkoutNumber} (${co.assetCode}): phiếu thuê đã trả chưa ghi nhận chi phí dự án`,
            detail:
              locale === 'en'
                ? `Closed checkout ${co.checkoutNumber} recorded positive rental cost${amountClauseEn} with no linked project expense. Manager review is required before manually posting an expense.`
                : `Phiếu thuê ${co.checkoutNumber} đã chốt chi phí thuê${amountClauseVi} nhưng chưa liên kết khoản chi dự án. Quản lý cần rà soát trước khi ghi nhận chi phí thủ công.`,
          });
        }
      }
    }

    for (const asset of assets) {
      if (
        asset.status === 'maintenance' &&
        asset.daysInMaintenance >= PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS
      ) {
        addFinding({
          severity: asset.daysInMaintenance >= 30 ? 'critical' : 'warn',
          category: 'maintenance_backlog',
          checkoutId: null,
          checkoutNumber: null,
          assetId: asset.id,
          assetCode: asset.code,
          title:
            locale === 'en'
              ? `${asset.code}: stuck in maintenance for ${asset.daysInMaintenance} day(s)`
              : `${asset.code}: tồn đọng bảo trì ${asset.daysInMaintenance} ngày`,
          detail:
            locale === 'en'
              ? `Asset ${asset.code} (${asset.name}) has remained in maintenance status for ${asset.daysInMaintenance} day(s) (>= ${PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS} days threshold). Review repair progress or update catalog availability manually.`
              : `Thiết bị ${asset.code} (${asset.name}) đã ở trạng thái bảo trì ${asset.daysInMaintenance} ngày (từ ngưỡng ${PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS} ngày trở lên). Quản lý cần kiểm tra tiến độ sửa chữa trước khi cập nhật trạng thái sẵn sàng.`,
        });
      }
    }

    findings.sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        (a.checkoutNumber ?? a.assetCode ?? '').localeCompare(
          b.checkoutNumber ?? b.assetCode ?? '',
        ) ||
        a.category.localeCompare(b.category),
    );

    const boundedFindings = findings
      .slice(0, PROJECT_EQUIPMENT_ADVISOR_FINDINGS_MAX)
      .map((f, idx) => ({ ...f, id: `finding-${idx + 1}` }));

    const criticalCount = findings.filter((f) => f.severity === 'critical').length;
    const warnCount = findings.filter((f) => f.severity === 'warn').length;
    const infoCount = findings.filter((f) => f.severity === 'info').length;

    let verdict: ProjectEquipmentAdvisorVerdict;
    if (criticalCount > 0) {
      verdict = 'critical';
    } else if (
      warnCount > 0 ||
      overdueCheckouts > 0 ||
      missingPhotoCount > 0 ||
      damagedOrLostCount > 0 ||
      unrecordedRentalExpenseCount > 0 ||
      longMaintenanceAssetCount > 0
    ) {
      verdict = 'attention';
    } else {
      verdict = 'healthy';
    }

    const verifiedCategories = [...categorySet];

    const stats: ProjectEquipmentAdvisorStats = {
      totalAssets,
      activeCheckouts,
      overdueCheckouts,
      rentedActiveCheckouts,
      accruedRentalBurnByCurrency,
      rentalBurnRedacted: !canManage,
      missingPhotoCount,
      damagedOrLostCount,
      unrecordedRentalExpenseCount,
      longMaintenanceAssetCount,
      criticalCount,
      warnCount,
      infoCount,
    };

    const notesEnabled =
      ctx.installed('notes') && (!ctx.appEnabled || (await ctx.appEnabled('notes')));

    const deterministicSummary = buildDeterministicSummary({ locale, verdict, stats });
    const deterministicHighlights = buildDeterministicHighlights({
      locale,
      stats,
      checkoutsTruncated,
      assetsTruncated,
    });
    const deterministicAuditChecklist = buildDeterministicAuditChecklist({
      locale,
      projectName: cleanProjectName,
      asOfDate,
      verdict,
      findings: boundedFindings,
    });
    const deterministicProposals = buildDeterministicProposals({
      locale,
      findings: boundedFindings,
      notesEnabled,
    });

    return {
      projectId: project.id,
      projectName: cleanProjectName,
      displayProjectName,
      checkoutId: scopedCheckoutId,
      assetId: scopedAssetId,
      asOfDate,
      locale,
      verdict,
      checkouts,
      assets,
      stats,
      verifiedCategories,
      deterministicSummary,
      deterministicHighlights,
      deterministicFindings: boundedFindings,
      deterministicAuditChecklist,
      deterministicProposals,
      notesEnabled,
      aiAllowed: aiAccess.reason !== 'forbidden',
      aiStopped: aiAccess.reason === 'paused' || aiMeta.aiStopped,
      aiBudgetSpent: aiAccess.reason === 'budget' || aiMeta.aiBudgetSpent,
    };
  },
});

export const projectEquipmentApplyProposal = defineCommand({
  name: 'projects.equipment_advisor.apply_proposal',
  input: zProjectEquipmentApplyProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectEquipmentApplyProposalResult> => {
    const userId = userOf(ctx.actor);

    const checkoutId = input.checkoutId ?? null;
    const assetId = input.assetId ?? null;
    if (checkoutId === null && assetId === null) {
      throw new DomainError(
        'PROJECT_EQUIPMENT_ADVISOR_TARGET_REQUIRED',
        422,
        'Đề xuất rà soát thiết bị phải gắn ít nhất một phiếu mượn hoặc thiết bị hợp lệ',
      );
    }

    // Strict manager-only RBAC + non-archived enforcement.
    // Strict safe non-destructive allowlist ONLY: create_followup_task | create_equipment_audit_note.
    // NEVER auto-returns, auto-cancels, auto-retires, overrides quarantine, or creates project_expense rows.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, initialProject, userId);
    assertNotArchived(initialProject);

    let checkoutNumber: string | null = null;
    let checkoutAssetId: string | null = null;
    if (checkoutId !== null) {
      const initialCo = await ctx.trx
        .selectFrom('ludy_projects.project_equipment_checkouts')
        .select(['id', 'checkout_number', 'asset_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', initialProject.id)
        .where('id', '=', checkoutId)
        .executeTakeFirst();
      if (!initialCo) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_CHECKOUT_NOT_FOUND',
          404,
          'Không tìm thấy phiếu mượn thiết bị này trong dự án',
        );
      }
      checkoutNumber = initialCo.checkout_number;
      checkoutAssetId = initialCo.asset_id;
    }

    let assetCode: string | null = null;
    const resolvedAssetId = assetId ?? checkoutAssetId;
    if (assetId !== null) {
      const initialAsset = await ctx.trx
        .selectFrom('ludy_projects.project_equipment_assets')
        .select(['id', 'code'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', assetId)
        .executeTakeFirst();
      if (!initialAsset) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_ASSET_NOT_FOUND',
          404,
          'Không tìm thấy thiết bị này trong danh mục công ty',
        );
      }
      assetCode = initialAsset.code;
      if (checkoutAssetId !== null && checkoutAssetId !== assetId) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH',
          422,
          'Phiếu mượn thiết bị không khớp với thiết bị đã chỉ định',
        );
      }
    } else if (checkoutAssetId !== null) {
      const linkedAsset = await ctx.trx
        .selectFrom('ludy_projects.project_equipment_assets')
        .select(['id', 'code'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', checkoutAssetId)
        .executeTakeFirst();
      assetCode = linkedAsset?.code ?? null;
    }

    if (input.categories && input.categories.length > 0) {
      for (const cat of input.categories) {
        if (CHECKOUT_BOUND_CATEGORIES.has(cat) && checkoutId === null) {
          throw new DomainError(
            'PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH',
            422,
            'Hạng mục rủi ro phiếu mượn yêu cầu chỉ định phiếu mượn thiết bị tương ứng',
          );
        }
        if (ASSET_BOUND_CATEGORIES.has(cat) && resolvedAssetId === null) {
          throw new DomainError(
            'PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH',
            422,
            'Hạng mục rủi ro bảo trì yêu cầu chỉ định thiết bị tương ứng',
          );
        }
      }
    }

    const refParts = [
      ...(checkoutId !== null && checkoutNumber !== null
        ? [`Equipment Checkout: ${checkoutNumber} (${checkoutId})`]
        : []),
      ...(resolvedAssetId !== null && assetCode !== null
        ? [`Equipment Asset: ${assetCode} (${resolvedAssetId})`]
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

    if (input.kind === 'create_equipment_audit_note') {
      // Canonical lock order: project -> project_equipment_assets -> project_equipment_checkouts
      const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);

      if (resolvedAssetId !== null) {
        const lockedAsset = await ctx.trx
          .selectFrom('ludy_projects.project_equipment_assets')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', resolvedAssetId)
          .forShare()
          .executeTakeFirst();
        if (!lockedAsset) {
          throw new DomainError(
            'PROJECT_EQUIPMENT_ASSET_NOT_FOUND',
            404,
            'Không tìm thấy thiết bị này trong danh mục công ty',
          );
        }
      }

      if (checkoutId !== null) {
        const lockedCo = await ctx.trx
          .selectFrom('ludy_projects.project_equipment_checkouts')
          .select(['id', 'asset_id'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', checkoutId)
          .forShare()
          .executeTakeFirst();
        if (!lockedCo) {
          throw new DomainError(
            'PROJECT_EQUIPMENT_CHECKOUT_NOT_FOUND',
            404,
            'Không tìm thấy phiếu mượn thiết bị này trong dự án',
          );
        }
        if (assetId !== null && lockedCo.asset_id !== assetId) {
          throw new DomainError(
            'PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH',
            422,
            'Phiếu mượn thiết bị không khớp với thiết bị đã chỉ định',
          );
        }
      }

      // Equipment rental & utilization audit notes are manager-only (assertCanManage),
      // so audit notes are always saved private to the approving manager (ADR-0037).
      const note = await ctx.run<{ noteId: string; revision: number }>('notes.note.create', {
        title: sliceUtf16Safe(input.title, 200),
        body: finalDescription,
        tags: [PROJECT_EQUIPMENT_AUDIT_NOTE_TAG],
        visibility: 'private',
        tainted: true,
        link: { targetType: 'projects.project', targetId: project.id },
      });

      // ADR-0037: never record a private note's UUID in org-wide events or audit_event
      ctx.audit({
        projectId: project.id,
        checkoutId,
        assetId: resolvedAssetId,
        noteVisibility: 'private' as const,
        kind: input.kind,
        tainted: true,
      });
      await ctx.emit('projects.equipment_advisor.proposal_applied', {
        projectId: project.id,
        checkoutId,
        assetId: resolvedAssetId,
        visibility: 'private' as const,
        kind: input.kind,
      });

      return {
        taskId: null,
        noteId: note.noteId,
        checkoutId,
        assetId: resolvedAssetId,
        kind: input.kind,
        tainted: true,
      };
    }

    // kind === 'create_followup_task'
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

    // Re-verify canonical locks: project -> project_equipment_assets -> project_equipment_checkouts
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (resolvedAssetId !== null) {
      const lockedAsset = await ctx.trx
        .selectFrom('ludy_projects.project_equipment_assets')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', resolvedAssetId)
        .forShare()
        .executeTakeFirst();
      if (!lockedAsset) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_ASSET_NOT_FOUND',
          404,
          'Không tìm thấy thiết bị này trong danh mục công ty',
        );
      }
    }

    if (checkoutId !== null) {
      const lockedCo = await ctx.trx
        .selectFrom('ludy_projects.project_equipment_checkouts')
        .select(['id', 'asset_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', checkoutId)
        .forShare()
        .executeTakeFirst();
      if (!lockedCo) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_CHECKOUT_NOT_FOUND',
          404,
          'Không tìm thấy phiếu mượn thiết bị này trong dự án',
        );
      }
      if (assetId !== null && lockedCo.asset_id !== assetId) {
        throw new DomainError(
          'PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH',
          422,
          'Phiếu mượn thiết bị không khớp với thiết bị đã chỉ định',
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
      checkoutId,
      assetId: resolvedAssetId,
      taskId: created.taskId,
      kind: input.kind,
      tainted: true,
    });
    await ctx.emit('projects.task.created', {
      projectId: project.id,
      taskId: created.taskId,
      via: 'projects.equipment_advisor_proposal',
    });
    await ctx.emit('projects.equipment_advisor.proposal_applied', {
      projectId: project.id,
      checkoutId,
      assetId: resolvedAssetId,
      taskId: created.taskId,
      kind: input.kind,
    });

    return {
      taskId: created.taskId,
      noteId: null,
      checkoutId,
      assetId: resolvedAssetId,
      kind: input.kind,
      tainted: true,
    };
  },
});

export const projectEquipmentAdvisorQueries = [
  projectEquipmentAdvisorSource,
] as unknown as QueryDef<unknown, unknown>[];

export const projectEquipmentAdvisorCommands = [
  projectEquipmentApplyProposal,
] as unknown as CommandDef<unknown, unknown>[];
