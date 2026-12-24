// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 3 (#12480): Read-only caller-RLS source query, deterministic
// Payment Certificate Audit Engine (decimal.js money math across site-log evidence, contract
// balance/overrun, retention override, BOQ status/headroom, and stale pending certs), and
// atomic human-approved proposal-to-task command for @Vy (gm) Subcontract Advisor.
// Strict manager-only RBAC (assertCanManage + caller RLS + project_visibility), PII scrubbing
// before LLM handoff, zero mutations to subcontract/cert money or approval status, and zero
// project_expense creation.
import { sql } from 'kysely';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_SUBCONTRACT_ADVISOR_CERTS_SCAN_MAX,
  PROJECT_SUBCONTRACT_ADVISOR_FINDINGS_MAX,
  PROJECT_SUBCONTRACT_ADVISOR_HIGHLIGHTS_MAX,
  PROJECT_SUBCONTRACT_ADVISOR_HIGH_CERT_PCT,
  PROJECT_SUBCONTRACT_ADVISOR_PACKAGES_SCAN_MAX,
  PROJECT_SUBCONTRACT_ADVISOR_PROPOSALS_MAX,
  PROJECT_SUBCONTRACT_ADVISOR_STALE_DAYS,
  vietnamToday,
  zProjectSubcontractAdvisorInput,
  zProjectSubcontractApplyProposalInput,
  type ProjectSubcontractAdvisorFinding,
  type ProjectSubcontractAdvisorFlagCode,
  type ProjectSubcontractAdvisorPriority,
  type ProjectSubcontractAdvisorProposal,
  type ProjectSubcontractAdvisorProposalKind,
  type ProjectSubcontractAdvisorSeverity,
  type ProjectSubcontractAdvisorStats,
  type ProjectSubcontractApplyProposalResult,
  type ProjectSubcontractCertStatusContract,
  type ProjectSubcontractCurrencyContract,
  type ProjectSubcontractStatusContract,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { loadProjectBudgetLineVarianceSummary } from './budget-lines.ts';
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
const HUNDRED = new Decimal(100);
const RETENTION_TOLERANCE_RATIO = new Decimal('0.95');
const HIGH_CERT_PCT_DEC = new Decimal(PROJECT_SUBCONTRACT_ADVISOR_HIGH_CERT_PCT);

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

export function stripSubcontractAdvisorPii(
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

function formatMoney2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

function currencyScale(currency: ProjectSubcontractCurrencyContract): number {
  return currency === 'VND' ? 0 : 2;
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

export interface ProjectSubcontractAdvisorPackageSource {
  id: string;
  code: string;
  title: string;
  vendorName: string;
  status: ProjectSubcontractStatusContract;
  contractAmount: string;
  currency: ProjectSubcontractCurrencyContract;
  retentionPercent: string;
  cumulativeCertified: string;
  remainingBalance: string;
  certifiedPercent: string;
  budgetLineId: string | null;
  budgetLineCode: string | null;
  budgetLineName: string | null;
  budgetLineStatus: string | null;
  budgetLineRemaining: string | null;
}

export interface ProjectSubcontractAdvisorCertSource {
  id: string;
  subcontractId: string;
  subcontractCode: string;
  certNo: number;
  status: ProjectSubcontractCertStatusContract;
  periodFrom: string | null;
  periodTo: string | null;
  claimedAmount: string;
  certifiedAmount: string;
  retentionHeld: string;
  expectedRetention: string;
  netPayable: string;
  siteLogId: string | null;
  siteLogStatus: 'draft' | 'published' | null;
  siteLogDate: string | null;
  siteLogTitle: string | null;
  siteLogPhotoCount: number;
  workSummary: string;
  inspectionNotes: string;
  daysWaiting: number;
}

export interface ProjectSubcontractAdvisorSource {
  projectId: string;
  projectName: string;
  displayProjectName: string;
  subcontractId: string | null;
  certificateId: string | null;
  asOfDate: string;
  locale: 'vi' | 'en';
  packages: ProjectSubcontractAdvisorPackageSource[];
  certs: ProjectSubcontractAdvisorCertSource[];
  stats: ProjectSubcontractAdvisorStats;
  verifiedFlagCodes: ProjectSubcontractAdvisorFlagCode[];
  deterministicSummary: string;
  deterministicHighlights: string[];
  deterministicFindings: ProjectSubcontractAdvisorFinding[];
  deterministicClarificationChecklist: string;
  deterministicProposals: ProjectSubcontractAdvisorProposal[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawSubcontractAdvisorRow {
  id: string;
  budget_line_id: string | null;
  code: string;
  vendor_name: string;
  title: string;
  contract_amount: string;
  currency: string;
  retention_percent: string;
  status: ProjectSubcontractStatusContract;
  created_by: string;
}

interface RawCertAdvisorRow {
  id: string;
  subcontract_id: string;
  cert_no: number;
  period_from: Date | string | null;
  period_to: Date | string | null;
  site_log_id: string | null;
  site_log_status: 'draft' | 'published' | null;
  site_log_date: Date | string | null;
  site_log_title: string | null;
  site_log_photo_count: number;
  claimed_amount: string;
  certified_amount: string;
  retention_held: string;
  net_payable: string;
  currency: string;
  work_summary: string;
  inspection_notes: string;
  status: ProjectSubcontractCertStatusContract;
  created_by: string;
  updated_at: Date | string;
}

function severityRank(severity: ProjectSubcontractAdvisorSeverity): number {
  if (severity === 'critical') return 0;
  if (severity === 'warn') return 1;
  return 2;
}

function buildDeterministicSummary(args: {
  locale: 'vi' | 'en';
  stats: ProjectSubcontractAdvisorStats;
}): string {
  const { locale, stats } = args;
  if (stats.scannedPackageCount === 0) {
    return locale === 'en'
      ? 'No subcontractor work packages found in this scope to audit.'
      : 'Chưa có gói thầu phụ nào trong phạm vi này để đối chiếu.';
  }
  if (stats.pendingCertCount === 0 && stats.criticalCount === 0 && stats.warnCount === 0 && stats.infoCount === 0) {
    return locale === 'en'
      ? `Audited ${stats.scannedPackageCount} work package(s) (${stats.totalContracted} ${stats.currency} contracted, ${stats.totalCertified} ${stats.currency} certified). No pending certificates or risk flags found.`
      : `Đã đối chiếu ${stats.scannedPackageCount} gói thầu phụ (giá trị hợp đồng ${stats.totalContracted} ${stats.currency}, đã nghiệm thu ${stats.totalCertified} ${stats.currency}). Không có biên bản chờ duyệt hoặc cảnh báo rủi ro.`;
  }
  return sliceUtf16Safe(
    locale === 'en'
      ? `Audited ${stats.scannedPackageCount} work package(s) and ${stats.pendingCertCount} pending certificate(s) totaling ${stats.totalPendingNetPayable} ${stats.currency} net payable. Found ${stats.criticalCount} critical, ${stats.warnCount} warning, and ${stats.infoCount} informational finding(s). Human review is required before approving any certificate.`
      : `Đã đối chiếu ${stats.scannedPackageCount} gói thầu phụ và ${stats.pendingCertCount} biên bản nghiệm thu chờ duyệt với tổng giá trị đề nghị chi ${stats.totalPendingNetPayable} ${stats.currency}. Ghi nhận ${stats.criticalCount} rủi ro nghiêm trọng, ${stats.warnCount} cảnh báo và ${stats.infoCount} lưu ý. Quản lý cần rà soát trực tiếp trước khi phê duyệt.`,
    600,
  );
}

function buildDeterministicHighlights(args: {
  locale: 'vi' | 'en';
  stats: ProjectSubcontractAdvisorStats;
  packagesTruncated?: boolean;
  certsTruncated?: boolean;
}): string[] {
  const { locale, stats, packagesTruncated = false, certsTruncated = false } = args;
  const out: string[] = [];
  if (locale === 'en') {
    if (stats.scannedPackageCount === 0) {
      return ['0 subcontractor work packages in the selected audit scope.'];
    }
    out.push(
      `Contracted ${stats.totalContracted} ${stats.currency}, approved ${stats.totalCertified} ${stats.currency}, remaining ${stats.totalRemaining} ${stats.currency}.`,
    );
    if (packagesTruncated || certsTruncated) {
      out.push(
        `Bounded scan applied (${stats.scannedPackageCount} package(s), ${stats.scannedCertCount} certificate(s)); filter by a specific package for complete coverage.`,
      );
    }
    if (stats.overContractCertCount > 0) {
      out.push(`${stats.overContractCertCount} pending certificate(s) push cumulative certified over contract value.`);
    }
    if (stats.missingEvidenceCertCount > 0) {
      out.push(`${stats.missingEvidenceCertCount} pending certificate(s) have missing, draft, or photo-less site-log evidence.`);
    }
    if (stats.retentionAnomalyCertCount > 0) {
      out.push(`${stats.retentionAnomalyCertCount} pending certificate(s) hold retention below contract terms.`);
    }
    if (stats.boqRiskCount > 0) {
      out.push(`${stats.boqRiskCount} BOQ budget-line risk(s) detected (archived line, unallocated package, or headroom exceeded).`);
    }
    if (stats.staleCertCount > 0) {
      out.push(`${stats.staleCertCount} submitted certificate(s) waiting more than ${PROJECT_SUBCONTRACT_ADVISOR_STALE_DAYS} days.`);
    }
  } else {
    if (stats.scannedPackageCount === 0) {
      return ['Chưa có gói thầu phụ nào trong phạm vi đối chiếu đã chọn.'];
    }
    out.push(
      `Tổng hợp đồng ${stats.totalContracted} ${stats.currency}, đã nghiệm thu ${stats.totalCertified} ${stats.currency}, còn lại ${stats.totalRemaining} ${stats.currency}.`,
    );
    if (packagesTruncated || certsTruncated) {
      out.push(
        `Phạm vi đối chiếu giới hạn ${stats.scannedPackageCount} gói và ${stats.scannedCertCount} biên bản; chọn riêng từng gói thầu phụ để rà soát toàn bộ.`,
      );
    }
    if (stats.overContractCertCount > 0) {
      out.push(`Có ${stats.overContractCertCount} biên bản chờ duyệt làm lũy kế nghiệm thu vượt giá trị hợp đồng.`);
    }
    if (stats.missingEvidenceCertCount > 0) {
      out.push(`Có ${stats.missingEvidenceCertCount} biên bản chờ duyệt thiếu nhật ký công trường, nhật ký chưa phát hành hoặc chưa có ảnh.`);
    }
    if (stats.retentionAnomalyCertCount > 0) {
      out.push(`Có ${stats.retentionAnomalyCertCount} biên bản chờ duyệt giữ lại bảo hành thấp hơn tỷ lệ hợp đồng.`);
    }
    if (stats.boqRiskCount > 0) {
      out.push(`Phát hiện ${stats.boqRiskCount} rủi ro hạng mục dự toán BOQ (hạng mục đã lưu trữ, chưa gắn BOQ hoặc vượt hạn mức còn lại).`);
    }
    if (stats.staleCertCount > 0) {
      out.push(`Có ${stats.staleCertCount} biên bản đã trình duyệt chờ xử lý quá ${PROJECT_SUBCONTRACT_ADVISOR_STALE_DAYS} ngày.`);
    }
  }
  return out.slice(0, PROJECT_SUBCONTRACT_ADVISOR_HIGHLIGHTS_MAX);
}

function buildDeterministicClarificationChecklist(args: {
  locale: 'vi' | 'en';
  projectName: string;
  asOfDate: string;
  findings: readonly ProjectSubcontractAdvisorFinding[];
}): string {
  const { locale, projectName, asOfDate, findings } = args;
  if (findings.length === 0) {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Certificate audit checklist for ${projectName} (${asOfDate}): No discrepancies detected in the audited scope. Confirm final field quantities and tax invoice details before approving payment.`
        : `Danh sách kiểm tra hồ sơ nghiệm thu dự án ${projectName} (${asOfDate}): Chưa phát hiện sai lệch trong phạm vi đối chiếu. Quản lý xác nhận lại khối lượng hiện trường và hóa đơn trước khi phê duyệt thanh toán.`,
      1600,
    );
  }
  const items = findings.slice(0, 8).map((f, idx) => {
    const ref = f.certNo !== null ? `${f.subcontractCode} #${f.certNo}` : f.subcontractCode;
    return `${idx + 1}. [${ref}] ${f.title}`;
  });
  const header =
    locale === 'en'
      ? `Pre-approval clarification checklist for ${projectName} (${asOfDate}): Please resolve the following items before manager approval:`
      : `Danh sách làm rõ hồ sơ nghiệm thu dự án ${projectName} (${asOfDate}): Vui lòng bổ sung và đối chiếu các mục sau trước khi quản lý phê duyệt:`;
  return sliceUtf16Safe(`${header} ${items.join(' ')}`, 1600);
}

function buildDeterministicProposals(args: {
  locale: 'vi' | 'en';
  findings: readonly ProjectSubcontractAdvisorFinding[];
}): ProjectSubcontractAdvisorProposal[] {
  const { locale, findings } = args;
  if (findings.length === 0) return [];

  // Group findings by target (subcontractId + certificateId) so one clean actionable task
  // covers all issues on a given certificate or work package without flooding the board.
  const groups = new Map<
    string,
    {
      subcontractId: string;
      subcontractCode: string;
      certificateId: string | null;
      certNo: number | null;
      findings: ProjectSubcontractAdvisorFinding[];
    }
  >();

  for (const f of findings) {
    const key = `${f.subcontractId}:${f.certificateId ?? 'pkg'}`;
    const bucket = groups.get(key) ?? {
      subcontractId: f.subcontractId,
      subcontractCode: f.subcontractCode,
      certificateId: f.certificateId,
      certNo: f.certNo,
      findings: [],
    };
    bucket.findings.push(f);
    groups.set(key, bucket);
  }

  const orderedGroups = [...groups.values()].sort((a, b) => {
    const aMin = Math.min(...a.findings.map((f) => severityRank(f.severity)));
    const bMin = Math.min(...b.findings.map((f) => severityRank(f.severity)));
    if (aMin !== bMin) return aMin - bMin;
    return a.subcontractCode.localeCompare(b.subcontractCode) || (a.certNo ?? 0) - (b.certNo ?? 0);
  });

  const proposals: ProjectSubcontractAdvisorProposal[] = [];

  for (const group of orderedGroups) {
    if (proposals.length >= PROJECT_SUBCONTRACT_ADVISOR_PROPOSALS_MAX) break;
    const flagCodes = [...new Set(group.findings.map((f) => f.flagCode))].slice(0, 6);
    const hasCritical = group.findings.some((f) => f.severity === 'critical');
    const hasWarn = group.findings.some((f) => f.severity === 'warn');
    const priority: ProjectSubcontractAdvisorPriority = hasCritical
      ? 'high'
      : hasWarn
        ? 'medium'
        : 'low';
    const hasEvidenceOrBoqCheck = flagCodes.some(
      (fc) =>
        fc === 'MISSING_SITE_LOG' ||
        fc === 'DRAFT_SITE_LOG' ||
        fc === 'SITE_LOG_NO_PHOTOS' ||
        fc === 'BOQ_LINE_ARCHIVED' ||
        fc === 'BOQ_HEADROOM_EXCEEDED' ||
        fc === 'BOQ_UNALLOCATED',
    );
    const kind: ProjectSubcontractAdvisorProposalKind = hasEvidenceOrBoqCheck
      ? 'create_verification_task'
      : 'create_audit_checklist_task';
    const refLabel =
      group.certNo !== null
        ? `${group.subcontractCode} #${group.certNo}`
        : group.subcontractCode;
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
          ? `[Verify ${refLabel}] Resolve ${group.findings.length} certificate audit finding(s)`
          : `[Audit Checklist ${refLabel}] Clarify ${group.findings.length} item(s) before approval`
        : kind === 'create_verification_task'
          ? `[Xác minh ${refLabel}] Kiểm tra ${group.findings.length} điểm cảnh báo nghiệm thu`
          : `[Checklist ${refLabel}] Làm rõ ${group.findings.length} điểm trước khi duyệt nghiệm thu`,
      200,
    );

    const description = sliceUtf16Safe(
      locale === 'en'
        ? `Pre-approval verification for ${refLabel}: ${detailList} Manager approval is still required in Subcontracts after verification.`
        : `Hồ sơ cần kiểm tra trước khi duyệt ${refLabel}: ${detailList} Sau khi xác minh, quản lý tự thực hiện phê duyệt tại màn hình Thầu phụ.`,
      800,
    );

    const rationale = sliceUtf16Safe(
      locale === 'en'
        ? `Flagged during certificate audit: ${summaryList}`
        : `Phát hiện khi đối chiếu hồ sơ nghiệm thu: ${summaryList}`,
      260,
    );

    proposals.push({
      id: `proposal-${proposals.length + 1}`,
      kind,
      priority,
      subcontractId: group.subcontractId,
      subcontractCode: group.subcontractCode,
      certificateId: group.certificateId,
      certNo: group.certNo,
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

export const projectSubcontractAdvisorSource = defineQuery({
  name: 'projects.subcontract.advisor_source',
  input: zProjectSubcontractAdvisorInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSubcontractAdvisorSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const asOfDate = vietnamToday(new Date());
    const projectCurrency: ProjectSubcontractCurrencyContract =
      project.budget_currency === 'USD' ? 'USD' : 'VND';

    // Validate scoped subcontractId / certificateId belong to this tenant & project (404 otherwise)
    let scopedSubcontractId: string | null = input.subcontractId ?? null;
    const scopedCertificateId: string | null = input.certificateId ?? null;

    if (scopedCertificateId !== null) {
      const certCheck = await ctx.trx
        .selectFrom('ludy_projects.project_subcontract_cert')
        .select(['id', 'subcontract_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', scopedCertificateId)
        .executeTakeFirst();
      if (!certCheck) {
        throw new DomainError(
          'PROJECT_SUBCONTRACT_CERT_NOT_FOUND',
          404,
          'Không tìm thấy biên bản nghiệm thu này trong dự án',
        );
      }
      if (scopedSubcontractId !== null && certCheck.subcontract_id !== scopedSubcontractId) {
        throw new DomainError(
          'PROJECT_SUBCONTRACT_CERT_NOT_FOUND',
          404,
          'Biên bản nghiệm thu không thuộc gói thầu phụ đã chọn',
        );
      }
      scopedSubcontractId = certCheck.subcontract_id;
    } else if (scopedSubcontractId !== null) {
      const subCheck = await ctx.trx
        .selectFrom('ludy_projects.project_subcontract')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', scopedSubcontractId)
        .executeTakeFirst();
      if (!subCheck) {
        throw new DomainError(
          'PROJECT_SUBCONTRACT_NOT_FOUND',
          404,
          'Không tìm thấy gói thầu phụ này trong dự án',
        );
      }
    }

    const pkgWhereSql =
      scopedSubcontractId !== null
        ? sql`ps.org_id = ${ctx.orgId}::uuid AND ps.project_id = ${project.id}::uuid AND ps.id = ${scopedSubcontractId}::uuid`
        : sql`ps.org_id = ${ctx.orgId}::uuid AND ps.project_id = ${project.id}::uuid`;

    const [{ rows: rawPackagesFetched }, boqSummary, aiAccess, aiMeta] = await Promise.all([
      sql<RawSubcontractAdvisorRow>`
        SELECT
          ps.id,
          ps.budget_line_id,
          ps.code,
          ps.vendor_name,
          ps.title,
          ps.contract_amount::text AS contract_amount,
          ps.currency,
          ps.retention_percent::text AS retention_percent,
          ps.status,
          ps.created_by
        FROM ludy_projects.project_subcontract ps
        WHERE ${pkgWhereSql}
        ORDER BY ps.updated_at DESC, ps.id DESC
        LIMIT ${PROJECT_SUBCONTRACT_ADVISOR_PACKAGES_SCAN_MAX + 1}`.execute(ctx.trx),
      loadProjectBudgetLineVarianceSummary(ctx.trx, ctx.orgId, project, true),
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const packagesTruncated = rawPackagesFetched.length > PROJECT_SUBCONTRACT_ADVISOR_PACKAGES_SCAN_MAX;
    const rawPackages = packagesTruncated
      ? rawPackagesFetched.slice(0, PROJECT_SUBCONTRACT_ADVISOR_PACKAGES_SCAN_MAX)
      : rawPackagesFetched;

    const pkgIds = rawPackages.map((p) => p.id);

    // Single SQL snapshot CTE so selected certificates and approved cumulative totals
    // never disagree under concurrent approval; oldest pending certificates sort first.
    type RawCertOrAggRow = {
      row_kind: 'cert' | 'agg';
      id: string | null;
      subcontract_id: string;
      cert_no: number | null;
      period_from: string | null;
      period_to: string | null;
      site_log_id: string | null;
      site_log_status: 'draft' | 'published' | null;
      site_log_date: string | null;
      site_log_title: string | null;
      site_log_photo_count: number | null;
      claimed_amount: string | null;
      certified_amount: string | null;
      retention_held: string | null;
      net_payable: string | null;
      currency: string | null;
      work_summary: string | null;
      inspection_notes: string | null;
      status: ProjectSubcontractCertStatusContract | null;
      created_by: string | null;
      updated_at: string | null;
      cumulative_certified: string | null;
    };

    const certAndAggRows =
      pkgIds.length > 0
        ? await sql<RawCertOrAggRow>`
            WITH scoped_certs AS (
              SELECT
                c.id,
                c.subcontract_id,
                c.cert_no,
                c.period_from::text AS period_from,
                c.period_to::text AS period_to,
                c.site_log_id,
                c.claimed_amount,
                c.certified_amount,
                c.retention_held,
                c.net_payable,
                c.currency,
                c.work_summary,
                c.inspection_notes,
                c.status,
                c.created_by,
                c.updated_at
              FROM ludy_projects.project_subcontract_cert c
              WHERE c.org_id = ${ctx.orgId}::uuid
                AND c.project_id = ${project.id}::uuid
                AND c.subcontract_id = ANY(${pkgIds}::uuid[])
            ),
            approved_totals AS (
              SELECT
                subcontract_id,
                COALESCE(pg_catalog.sum(certified_amount) FILTER (WHERE status = 'approved'), 0)::text AS cumulative_certified
              FROM scoped_certs
              GROUP BY subcontract_id
            ),
            selected_certs AS (
              SELECT
                sc.id,
                sc.subcontract_id,
                sc.cert_no,
                sc.period_from,
                sc.period_to,
                sc.site_log_id,
                sl.status::text AS site_log_status,
                sl.log_date::text AS site_log_date,
                sl.title AS site_log_title,
                COALESCE(
                  (
                    SELECT pg_catalog.count(*)::int
                    FROM ludy_projects.project_site_log_photo slp
                    WHERE slp.org_id = ${ctx.orgId}::uuid
                      AND slp.project_id = ${project.id}::uuid
                      AND slp.site_log_id = sc.site_log_id
                  ),
                  0
                )::int AS site_log_photo_count,
                sc.claimed_amount::text AS claimed_amount,
                sc.certified_amount::text AS certified_amount,
                sc.retention_held::text AS retention_held,
                sc.net_payable::text AS net_payable,
                sc.currency::text AS currency,
                sc.work_summary,
                sc.inspection_notes,
                sc.status::text AS status,
                sc.created_by,
                sc.updated_at::text AS updated_at
              FROM scoped_certs sc
              LEFT JOIN ludy_projects.project_site_log sl
                ON sl.org_id = ${ctx.orgId}::uuid
               AND sl.project_id = ${project.id}::uuid
               AND sl.id = sc.site_log_id
              ${scopedCertificateId !== null ? sql`WHERE sc.id = ${scopedCertificateId}::uuid` : sql``}
              ORDER BY
                CASE WHEN sc.status IN ('draft', 'submitted') THEN 0 ELSE 1 END ASC,
                CASE WHEN sc.status IN ('draft', 'submitted') THEN sc.updated_at END ASC NULLS LAST,
                sc.updated_at DESC,
                sc.cert_no DESC
              LIMIT ${PROJECT_SUBCONTRACT_ADVISOR_CERTS_SCAN_MAX + 1}
            )
            SELECT
              'cert'::text AS row_kind,
              c.id::text AS id,
              c.subcontract_id::text AS subcontract_id,
              c.cert_no,
              c.period_from,
              c.period_to,
              c.site_log_id::text AS site_log_id,
              c.site_log_status,
              c.site_log_date,
              c.site_log_title,
              c.site_log_photo_count,
              c.claimed_amount,
              c.certified_amount,
              c.retention_held,
              c.net_payable,
              c.currency,
              c.work_summary,
              c.inspection_notes,
              c.status,
              c.created_by::text AS created_by,
              c.updated_at,
              NULL::text AS cumulative_certified
            FROM selected_certs c
            UNION ALL
            SELECT
              'agg'::text AS row_kind,
              NULL::text AS id,
              a.subcontract_id::text AS subcontract_id,
              NULL::int AS cert_no,
              NULL::text AS period_from,
              NULL::text AS period_to,
              NULL::text AS site_log_id,
              NULL::text AS site_log_status,
              NULL::text AS site_log_date,
              NULL::text AS site_log_title,
              NULL::int AS site_log_photo_count,
              NULL::text AS claimed_amount,
              NULL::text AS certified_amount,
              NULL::text AS retention_held,
              NULL::text AS net_payable,
              NULL::text AS currency,
              NULL::text AS work_summary,
              NULL::text AS inspection_notes,
              NULL::text AS status,
              NULL::text AS created_by,
              NULL::text AS updated_at,
              a.cumulative_certified
            FROM approved_totals a`.execute(ctx.trx).then((r) => r.rows)
        : [];

    const rawCertsFetched: RawCertAdvisorRow[] = [];
    const approvedAggRows: Array<{ subcontract_id: string; cumulative_certified: string }> = [];
    for (const row of certAndAggRows) {
      if (row.row_kind === 'agg') {
        approvedAggRows.push({
          subcontract_id: row.subcontract_id,
          cumulative_certified: row.cumulative_certified ?? '0',
        });
      } else if (row.id !== null && row.status !== null) {
        rawCertsFetched.push({
          id: row.id,
          subcontract_id: row.subcontract_id,
          cert_no: Number(row.cert_no ?? 0),
          period_from: row.period_from,
          period_to: row.period_to,
          site_log_id: row.site_log_id,
          site_log_status: row.site_log_status,
          site_log_date: row.site_log_date,
          site_log_title: row.site_log_title,
          site_log_photo_count: Number(row.site_log_photo_count ?? 0),
          claimed_amount: row.claimed_amount ?? '0',
          certified_amount: row.certified_amount ?? '0',
          retention_held: row.retention_held ?? '0',
          net_payable: row.net_payable ?? '0',
          currency: row.currency ?? projectCurrency,
          work_summary: row.work_summary ?? '',
          inspection_notes: row.inspection_notes ?? '',
          status: row.status,
          created_by: row.created_by ?? '',
          updated_at: row.updated_at ?? asOfDate,
        });
      }
    }
    const certsTruncated = rawCertsFetched.length > PROJECT_SUBCONTRACT_ADVISOR_CERTS_SCAN_MAX;
    const rawCerts = certsTruncated
      ? rawCertsFetched.slice(0, PROJECT_SUBCONTRACT_ADVISOR_CERTS_SCAN_MAX)
      : rawCertsFetched;

    // Member display name / email redaction tokens for PII scrubbing
    const userIdsForRedaction = [
      ...new Set(
        [
          project.owner_user_id,
          ...rawPackages.map((p) => p.created_by),
          ...rawCerts.map((c) => c.created_by),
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

    const boqLineById = new Map(boqSummary.lines.map((line) => [line.id, line]));
    const activeBoqLineCount = boqSummary.lines.filter((line) => line.status !== 'archived').length;

    const approvedBySubcontract = new Map<string, InstanceType<typeof Decimal>>();
    for (const row of approvedAggRows) {
      approvedBySubcontract.set(
        row.subcontract_id,
        money(row.cumulative_certified).toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
      );
    }

    const cleanProjectName =
      stripSubcontractAdvisorPii(project.name, 160, dynamicRedactTokens) || 'Project';
    const displayProjectName = sliceUtf16Safe(
      project.name.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Project',
      200,
    );

    const packages: ProjectSubcontractAdvisorPackageSource[] = rawPackages.map((row) => {
      const contractDec = money(row.contract_amount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const cumCertDec = approvedBySubcontract.get(row.id) ?? ZERO;
      const remDec = contractDec.minus(cumCertDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const pctDec = contractDec.greaterThan(ZERO)
        ? cumCertDec.mul(HUNDRED).div(contractDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        : ZERO;
      const boqLine = row.budget_line_id ? boqLineById.get(row.budget_line_id) : undefined;
      return {
        id: row.id,
        code: row.code,
        title: stripSubcontractAdvisorPii(row.title, 160, dynamicRedactTokens) || row.code,
        vendorName:
          stripSubcontractAdvisorPii(row.vendor_name, 140, dynamicRedactTokens) || 'Vendor',
        status: row.status,
        contractAmount: formatMoney2(contractDec),
        currency: (row.currency === 'USD' ? 'USD' : 'VND') as ProjectSubcontractCurrencyContract,
        retentionPercent: formatMoney2(money(row.retention_percent)),
        cumulativeCertified: formatMoney2(cumCertDec),
        remainingBalance: formatMoney2(remDec),
        certifiedPercent: formatMoney2(pctDec),
        budgetLineId: row.budget_line_id,
        budgetLineCode: boqLine?.code ?? null,
        budgetLineName: boqLine
          ? stripSubcontractAdvisorPii(boqLine.name, 140, dynamicRedactTokens) || boqLine.code
          : null,
        budgetLineStatus: boqLine?.status ?? null,
        budgetLineRemaining: boqLine
          ? formatMoney2(money(boqLine.remainingAmount))
          : null,
      };
    });

    const packageById = new Map(packages.map((p) => [p.id, p]));

    const certs: ProjectSubcontractAdvisorCertSource[] = rawCerts.map((row) => {
      const pkg = packageById.get(row.subcontract_id);
      const currency = (row.currency === 'USD' ? 'USD' : 'VND') as ProjectSubcontractCurrencyContract;
      const scale = currencyScale(currency);
      const claimedDec = money(row.claimed_amount).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      const certifiedDec = money(row.certified_amount).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      const retentionPctDec = pkg ? money(pkg.retentionPercent) : ZERO;
      // Match computeSubcontractCertAmounts: expected retention is computed strictly from certifiedAmount
      const expectedRetDec = certifiedDec
        .mul(retentionPctDec)
        .div(HUNDRED)
        .toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      const updatedIso = toVietnamDateIso(row.updated_at);
      const daysWaiting =
        row.status === 'submitted' ? diffIsoDays(updatedIso, asOfDate) : 0;

      return {
        id: row.id,
        subcontractId: row.subcontract_id,
        subcontractCode: pkg?.code ?? 'SUB',
        certNo: Number(row.cert_no),
        status: row.status,
        periodFrom: row.period_from === null ? null : toDateString(row.period_from),
        periodTo: row.period_to === null ? null : toDateString(row.period_to),
        claimedAmount: formatMoney2(claimedDec),
        certifiedAmount: formatMoney2(certifiedDec),
        retentionHeld: formatMoney2(money(row.retention_held)),
        expectedRetention: formatMoney2(expectedRetDec),
        netPayable: formatMoney2(money(row.net_payable)),
        siteLogId: row.site_log_id,
        siteLogStatus: row.site_log_status,
        siteLogDate: row.site_log_date === null ? null : toDateString(row.site_log_date),
        siteLogTitle: row.site_log_title
          ? stripSubcontractAdvisorPii(row.site_log_title, 140, dynamicRedactTokens)
          : null,
        siteLogPhotoCount: Number(row.site_log_photo_count ?? 0),
        workSummary: stripSubcontractAdvisorPii(row.work_summary, 280, dynamicRedactTokens),
        inspectionNotes: stripSubcontractAdvisorPii(row.inspection_notes, 280, dynamicRedactTokens),
        daysWaiting,
      };
    });

    // -------------------------------------------------------------------------
    // Deterministic Audit Engine (100% decimal.js money math)
    // -------------------------------------------------------------------------
    const findings: ProjectSubcontractAdvisorFinding[] = [];
    const flagSet = new Set<ProjectSubcontractAdvisorFlagCode>();
    const missingEvidenceCertIds = new Set<string>();
    const overContractCertIds = new Set<string>();
    const retentionAnomalyCertIds = new Set<string>();
    const staleCertIds = new Set<string>();
    let boqRiskCount = 0;

    const addFinding = (item: Omit<ProjectSubcontractAdvisorFinding, 'id'>) => {
      flagSet.add(item.flagCode);
      findings.push({
        id: `finding-${findings.length + 1}`,
        ...item,
      });
    };

    const pendingCerts = certs.filter((c) => c.status === 'draft' || c.status === 'submitted');

    // Track cumulative pending netPayable per active BOQ line to catch combined overrun
    const pendingNetByBoqLine = new Map<string, InstanceType<typeof Decimal>>();
    for (const cert of pendingCerts) {
      const pkg = packageById.get(cert.subcontractId);
      if (pkg?.budgetLineId && pkg.budgetLineStatus && pkg.budgetLineStatus !== 'archived') {
        const cur = pendingNetByBoqLine.get(pkg.budgetLineId) ?? ZERO;
        pendingNetByBoqLine.set(pkg.budgetLineId, cur.plus(money(cert.netPayable)));
      }
    }

    // Track total pending gross per subcontract package
    const pendingGrossByPkg = new Map<string, InstanceType<typeof Decimal>>();
    for (const cert of pendingCerts) {
      const certDec = money(cert.certifiedAmount);
      const effGross = certDec.greaterThan(ZERO) ? certDec : money(cert.claimedAmount);
      const cur = pendingGrossByPkg.get(cert.subcontractId) ?? ZERO;
      pendingGrossByPkg.set(cert.subcontractId, cur.plus(effGross));
    }

    // 1. Package-level BOQ checks
    for (const pkg of packages) {
      if (pkg.status === 'terminated') continue;
      if (pkg.budgetLineId !== null && pkg.budgetLineStatus === 'archived') {
        boqRiskCount += 1;
        addFinding({
          severity: 'critical',
          flagCode: 'BOQ_LINE_ARCHIVED',
          subcontractId: pkg.id,
          subcontractCode: pkg.code,
          certificateId: null,
          certNo: null,
          title:
            locale === 'en'
              ? `${pkg.code}: linked BOQ line ${pkg.budgetLineCode ?? ''} is archived`
              : `${pkg.code}: hạng mục BOQ ${pkg.budgetLineCode ?? ''} đã lưu trữ`,
          detail:
            locale === 'en'
              ? `Work package ${pkg.code} points to archived BOQ line ${pkg.budgetLineCode ?? ''}, which blocks automatic expense recording when approving certificates. Reassign to an active BOQ line first.`
              : `Gói thầu phụ ${pkg.code} đang gắn hạng mục BOQ ${pkg.budgetLineCode ?? ''} đã lưu trữ nên sẽ chặn ghi nhận chi phí khi duyệt biên bản. Cần chuyển sang hạng mục BOQ đang hoạt động.`,
          affectedAmount: pkg.contractAmount,
        });
      } else if (pkg.budgetLineId === null && activeBoqLineCount > 0) {
        boqRiskCount += 1;
        addFinding({
          severity: 'info',
          flagCode: 'BOQ_UNALLOCATED',
          subcontractId: pkg.id,
          subcontractCode: pkg.code,
          certificateId: null,
          certNo: null,
          title:
            locale === 'en'
              ? `${pkg.code}: not linked to a project BOQ budget line`
              : `${pkg.code}: chưa gắn hạng mục dự toán BOQ`,
          detail:
            locale === 'en'
              ? `Project has ${activeBoqLineCount} active BOQ line(s), but ${pkg.code} has no BOQ allocation. Link a BOQ line so approved expenses track budget variance accurately.`
              : `Dự án đang có ${activeBoqLineCount} hạng mục BOQ hoạt động nhưng gói ${pkg.code} chưa gắn BOQ. Nên gắn hạng mục dự toán để đối soát chi phí chính xác.`,
          affectedAmount: pkg.contractAmount,
        });
      }
    }

    // 2. Pending certificate-level checks
    for (const cert of pendingCerts) {
      const pkg = packageById.get(cert.subcontractId);
      if (!pkg) continue;

      const contractDec = money(pkg.contractAmount);
      const cumCertDec = money(pkg.cumulativeCertified);
      const certDec = money(cert.certifiedAmount);
      const claimedDec = money(cert.claimedAmount);
      const effGrossDec = certDec.greaterThan(ZERO) ? certDec : claimedDec;
      const netPayableDec = money(cert.netPayable);
      const retentionPctDec = money(pkg.retentionPercent);
      const retentionHeldDec = money(cert.retentionHeld);
      const expectedRetDec = money(cert.expectedRetention);
      const ref = `${pkg.code} #${cert.certNo}`;

      // 2a. Missing or unverified site-log evidence
      if (cert.siteLogId === null) {
        missingEvidenceCertIds.add(cert.id);
        addFinding({
          severity: cert.status === 'submitted' ? 'critical' : 'warn',
          flagCode: 'MISSING_SITE_LOG',
          subcontractId: pkg.id,
          subcontractCode: pkg.code,
          certificateId: cert.id,
          certNo: cert.certNo,
          title:
            locale === 'en'
              ? `${ref}: missing linked Daily Site Log evidence`
              : `${ref}: chưa gắn nhật ký công trường minh chứng`,
          detail:
            locale === 'en'
              ? `Pending certificate ${ref} (${cert.certifiedAmount} ${pkg.currency}) has no linked Daily Site Log to verify field completion.`
              : `Biên bản chờ duyệt ${ref} (${cert.certifiedAmount} ${pkg.currency}) chưa liên kết nhật ký công trường để đối chiếu khối lượng hoàn thành.`,
          affectedAmount: cert.certifiedAmount,
        });
      } else {
        if (cert.siteLogStatus === 'draft') {
          missingEvidenceCertIds.add(cert.id);
          addFinding({
            severity: 'warn',
            flagCode: 'DRAFT_SITE_LOG',
            subcontractId: pkg.id,
            subcontractCode: pkg.code,
            certificateId: cert.id,
            certNo: cert.certNo,
            title:
              locale === 'en'
                ? `${ref}: linked site log (${cert.siteLogDate ?? ''}) is still a draft`
                : `${ref}: nhật ký công trường liên kết (${cert.siteLogDate ?? ''}) vẫn ở trạng thái nháp`,
            detail:
              locale === 'en'
                ? `Linked Daily Site Log for ${ref} has not been published yet. Publish and confirm field records before approving payment.`
                : `Nhật ký công trường đính kèm của ${ref} chưa được phát hành. Cần rà soát và phát hành nhật ký trước khi duyệt thanh toán.`,
            affectedAmount: cert.certifiedAmount,
          });
        }
        if (cert.siteLogPhotoCount === 0) {
          missingEvidenceCertIds.add(cert.id);
          addFinding({
            severity: 'warn',
            flagCode: 'SITE_LOG_NO_PHOTOS',
            subcontractId: pkg.id,
            subcontractCode: pkg.code,
            certificateId: cert.id,
            certNo: cert.certNo,
            title:
              locale === 'en'
                ? `${ref}: linked site log has 0 field photos`
                : `${ref}: nhật ký công trường liên kết chưa có ảnh hiện trường`,
            detail:
              locale === 'en'
                ? `Linked Daily Site Log for ${ref} has 0 photos attached. Request site progress photos before releasing payment.`
                : `Nhật ký công trường đính kèm của ${ref} có 0 ảnh hiện trường. Nên yêu cầu bổ sung ảnh nghiệm thu trước khi duyệt chi.`,
            affectedAmount: cert.certifiedAmount,
          });
        }
      }

      // 2b. Contract / overrun risk
      const projectedCumDec = cumCertDec.plus(effGrossDec);
      const totalProjectedWithAllPending = cumCertDec.plus(
        pendingGrossByPkg.get(pkg.id) ?? effGrossDec,
      );
      if (
        contractDec.greaterThan(ZERO) &&
        (projectedCumDec.greaterThan(contractDec) ||
          totalProjectedWithAllPending.greaterThan(contractDec))
      ) {
        const singleOverruns = projectedCumDec.greaterThan(contractDec);
        const overrunDec = (
          singleOverruns
            ? projectedCumDec.minus(contractDec)
            : totalProjectedWithAllPending.minus(contractDec)
        ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        overContractCertIds.add(cert.id);
        addFinding({
          severity: 'critical',
          flagCode: 'OVER_CONTRACT_CLAIM',
          subcontractId: pkg.id,
          subcontractCode: pkg.code,
          certificateId: cert.id,
          certNo: cert.certNo,
          title:
            locale === 'en'
              ? `${ref}: projected cumulative exceeds contract value by ${formatMoney2(overrunDec)} ${pkg.currency}`
              : `${ref}: lũy kế nghiệm thu vượt giá trị hợp đồng ${formatMoney2(overrunDec)} ${pkg.currency}`,
          detail: singleOverruns
            ? locale === 'en'
              ? `Approving ${ref} (${formatMoney2(effGrossDec)} ${pkg.currency}) pushes cumulative certified to ${formatMoney2(projectedCumDec)} ${pkg.currency} against contract ${pkg.contractAmount} ${pkg.currency}. Verify approved change order or variation before sign-off.`
              : `Duyệt ${ref} (${formatMoney2(effGrossDec)} ${pkg.currency}) sẽ nâng lũy kế lên ${formatMoney2(projectedCumDec)} ${pkg.currency} so với hợp đồng ${pkg.contractAmount} ${pkg.currency}. Cần đối chiếu phụ lục phát sinh trước khi phê duyệt.`
            : locale === 'en'
              ? `Approving ${ref} (${formatMoney2(effGrossDec)} ${pkg.currency}) brings single-certificate cumulative to ${formatMoney2(projectedCumDec)} ${pkg.currency}, and combined pending certificates push cumulative to ${formatMoney2(totalProjectedWithAllPending)} ${pkg.currency} against contract ${pkg.contractAmount} ${pkg.currency} (overrun ${formatMoney2(overrunDec)} ${pkg.currency}). Verify approved change order or variation before sign-off.`
              : `Duyệt ${ref} (${formatMoney2(effGrossDec)} ${pkg.currency}) nâng lũy kế riêng đợt này lên ${formatMoney2(projectedCumDec)} ${pkg.currency}, và cộng dồn các đợt đang chờ duyệt lên ${formatMoney2(totalProjectedWithAllPending)} ${pkg.currency} so với hợp đồng ${pkg.contractAmount} ${pkg.currency} (vượt ${formatMoney2(overrunDec)} ${pkg.currency}). Cần đối chiếu phụ lục phát sinh trước khi phê duyệt.`,
          affectedAmount: formatMoney2(overrunDec),
        });
      } else if (contractDec.greaterThan(ZERO) && pkg.status !== 'completed') {
        const projectedPctDec = projectedCumDec
          .mul(HUNDRED)
          .div(contractDec)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        if (projectedPctDec.greaterThanOrEqualTo(HIGH_CERT_PCT_DEC)) {
          addFinding({
            severity: 'warn',
            flagCode: 'NEAR_CONTRACT_CEILING',
            subcontractId: pkg.id,
            subcontractCode: pkg.code,
            certificateId: cert.id,
            certNo: cert.certNo,
            title:
              locale === 'en'
                ? `${ref}: cumulative reaches ${formatMoney2(projectedPctDec)}% of contract value`
                : `${ref}: lũy kế đạt ${formatMoney2(projectedPctDec)}% giá trị hợp đồng`,
            detail:
              locale === 'en'
                ? `Approving ${ref} brings ${pkg.code} to ${formatMoney2(projectedPctDec)}% (>= ${PROJECT_SUBCONTRACT_ADVISOR_HIGH_CERT_PCT}%) while package status is ${pkg.status}. Confirm final punchlist and handover readiness.`
                : `Duyệt ${ref} đưa gói ${pkg.code} lên ${formatMoney2(projectedPctDec)}% (>= ${PROJECT_SUBCONTRACT_ADVISOR_HIGH_CERT_PCT}%) trong khi gói chưa hoàn tất. Cần rà soát danh sách tồn đọng trước khi thanh toán cuối.`,
            affectedAmount: formatMoney2(projectedCumDec),
          });
        }
      }

      // 2c. Retention anomaly
      if (retentionPctDec.greaterThan(ZERO) && expectedRetDec.greaterThan(ZERO)) {
        const thresholdDec = expectedRetDec.mul(RETENTION_TOLERANCE_RATIO);
        if (retentionHeldDec.isZero() || retentionHeldDec.lessThan(thresholdDec)) {
          const shortfallDec = expectedRetDec
            .minus(retentionHeldDec)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          retentionAnomalyCertIds.add(cert.id);
          addFinding({
            severity: retentionHeldDec.isZero() ? 'critical' : 'warn',
            flagCode: 'RETENTION_BELOW_CONTRACT',
            subcontractId: pkg.id,
            subcontractCode: pkg.code,
            certificateId: cert.id,
            certNo: cert.certNo,
            title:
              locale === 'en'
                ? `${ref}: retention held (${cert.retentionHeld}) below ${pkg.retentionPercent}% contract rate`
                : `${ref}: giữ lại bảo hành (${cert.retentionHeld}) thấp hơn mức ${pkg.retentionPercent}% hợp đồng`,
            detail:
              locale === 'en'
                ? `Expected retention at ${pkg.retentionPercent}% is ${cert.expectedRetention} ${pkg.currency}, but ${ref} currently holds ${cert.retentionHeld} ${pkg.currency} (shortfall ${formatMoney2(shortfallDec)} ${pkg.currency}).`
                : `Theo tỷ lệ ${pkg.retentionPercent}% hợp đồng cần giữ lại ${cert.expectedRetention} ${pkg.currency}, nhưng ${ref} đang ghi nhận ${cert.retentionHeld} ${pkg.currency} (thiếu ${formatMoney2(shortfallDec)} ${pkg.currency}).`,
            affectedAmount: formatMoney2(shortfallDec),
          });
        }
      }

      // 2d. BOQ headroom exceeded
      if (
        netPayableDec.greaterThan(ZERO) &&
        pkg.budgetLineId !== null &&
        pkg.budgetLineStatus !== 'archived' &&
        pkg.budgetLineRemaining !== null
      ) {
        const boqRemDec = money(pkg.budgetLineRemaining);
        const linePendingTotalDec = pendingNetByBoqLine.get(pkg.budgetLineId) ?? netPayableDec;
        if (netPayableDec.greaterThan(boqRemDec) || linePendingTotalDec.greaterThan(boqRemDec)) {
          const shortfallDec = (
            netPayableDec.greaterThan(boqRemDec)
              ? netPayableDec.minus(boqRemDec)
              : linePendingTotalDec.minus(boqRemDec)
          ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          boqRiskCount += 1;
          addFinding({
            severity: 'critical',
            flagCode: 'BOQ_HEADROOM_EXCEEDED',
            subcontractId: pkg.id,
            subcontractCode: pkg.code,
            certificateId: cert.id,
            certNo: cert.certNo,
            title:
              locale === 'en'
                ? `${ref}: exceeds remaining BOQ line ${pkg.budgetLineCode ?? ''} headroom`
                : `${ref}: vượt hạn mức còn lại của hạng mục BOQ ${pkg.budgetLineCode ?? ''}`,
            detail:
              locale === 'en'
                ? `Net payable ${cert.netPayable} ${pkg.currency} (pending line total ${formatMoney2(linePendingTotalDec)} ${pkg.currency}) exceeds remaining BOQ headroom ${pkg.budgetLineRemaining} ${pkg.currency} on ${pkg.budgetLineCode ?? ''} by ${formatMoney2(shortfallDec)} ${pkg.currency}.`
                : `Giá trị thực chi ${cert.netPayable} ${pkg.currency} (tổng chờ duyệt trên hạng mục ${formatMoney2(linePendingTotalDec)} ${pkg.currency}) vượt hạn mức còn lại ${pkg.budgetLineRemaining} ${pkg.currency} của BOQ ${pkg.budgetLineCode ?? ''} là ${formatMoney2(shortfallDec)} ${pkg.currency}.`,
            affectedAmount: formatMoney2(shortfallDec),
          });
        }
      }

      // 2e. Stale submitted certificate & period completeness
      if (cert.status === 'submitted' && cert.daysWaiting > PROJECT_SUBCONTRACT_ADVISOR_STALE_DAYS) {
        staleCertIds.add(cert.id);
        addFinding({
          severity: 'warn',
          flagCode: 'STALE_SUBMITTED_CERT',
          subcontractId: pkg.id,
          subcontractCode: pkg.code,
          certificateId: cert.id,
          certNo: cert.certNo,
          title:
            locale === 'en'
              ? `${ref}: submitted certificate waiting ${cert.daysWaiting} days`
              : `${ref}: biên bản đã trình duyệt chờ xử lý ${cert.daysWaiting} ngày`,
          detail:
            locale === 'en'
              ? `Submitted certificate ${ref} has been waiting for manager decision for ${cert.daysWaiting} days (> ${PROJECT_SUBCONTRACT_ADVISOR_STALE_DAYS} days threshold).`
              : `Biên bản đã trình duyệt ${ref} đã chờ quản lý xử lý ${cert.daysWaiting} ngày (vượt ngưỡng ${PROJECT_SUBCONTRACT_ADVISOR_STALE_DAYS} ngày).`,
          affectedAmount: cert.netPayable,
        });
      }

      if (cert.periodFrom === null || cert.periodTo === null || cert.workSummary.trim().length === 0) {
        addFinding({
          severity: 'info',
          flagCode: 'INCOMPLETE_CERT_PERIOD',
          subcontractId: pkg.id,
          subcontractCode: pkg.code,
          certificateId: cert.id,
          certNo: cert.certNo,
          title:
            locale === 'en'
              ? `${ref}: missing acceptance period dates or work summary`
              : `${ref}: thiếu kỳ nghiệm thu hoặc mô tả khối lượng`,
          detail:
            locale === 'en'
              ? `Certificate ${ref} is missing period start/end dates or a work summary. Complete acceptance metadata for clean audit records.`
              : `Biên bản ${ref} còn thiếu ngày kỳ nghiệm thu hoặc mô tả khối lượng hoàn thành. Nên bổ sung đầy đủ để lưu hồ sơ kiểm toán.`,
          affectedAmount: null,
        });
      }
    }

    // Sort findings by severity (critical -> warn -> info), then code & certNo
    findings.sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        a.subcontractCode.localeCompare(b.subcontractCode) ||
        (a.certNo ?? 0) - (b.certNo ?? 0) ||
        a.flagCode.localeCompare(b.flagCode),
    );
    const boundedFindings = findings
      .slice(0, PROJECT_SUBCONTRACT_ADVISOR_FINDINGS_MAX)
      .map((f, idx) => ({ ...f, id: `finding-${idx + 1}` }));

    if (packages.length === 0) {
      flagSet.add('NO_SUBCONTRACTS');
    } else if (pendingCerts.length === 0) {
      flagSet.add('NO_PENDING_CERTS');
    }
    const verifiedFlagCodes = [...flagSet];

    // Financial totals via decimal.js
    let totalContractedDec = ZERO;
    let totalCertifiedDec = ZERO;
    let totalRemainingDec = ZERO;
    for (const pkg of packages) {
      if (pkg.status !== 'terminated') {
        totalContractedDec = totalContractedDec.plus(money(pkg.contractAmount));
        totalRemainingDec = totalRemainingDec.plus(money(pkg.remainingBalance));
      }
      totalCertifiedDec = totalCertifiedDec.plus(money(pkg.cumulativeCertified));
    }

    let totalPendingGrossDec = ZERO;
    let totalPendingNetDec = ZERO;
    for (const cert of pendingCerts) {
      const certDec = money(cert.certifiedAmount);
      totalPendingGrossDec = totalPendingGrossDec.plus(
        certDec.greaterThan(ZERO) ? certDec : money(cert.claimedAmount),
      );
      totalPendingNetDec = totalPendingNetDec.plus(money(cert.netPayable));
    }

    const stats: ProjectSubcontractAdvisorStats = {
      currency: packages[0]?.currency ?? projectCurrency,
      scannedPackageCount: packages.length,
      scannedCertCount: certs.length,
      pendingCertCount: pendingCerts.length,
      totalContracted: formatMoney2(totalContractedDec),
      totalCertified: formatMoney2(totalCertifiedDec),
      totalPendingGross: formatMoney2(totalPendingGrossDec),
      totalPendingNetPayable: formatMoney2(totalPendingNetDec),
      totalRemaining: formatMoney2(totalRemainingDec),
      criticalCount: findings.filter((f) => f.severity === 'critical').length,
      warnCount: findings.filter((f) => f.severity === 'warn').length,
      infoCount: findings.filter((f) => f.severity === 'info').length,
      missingEvidenceCertCount: missingEvidenceCertIds.size,
      overContractCertCount: overContractCertIds.size,
      retentionAnomalyCertCount: retentionAnomalyCertIds.size,
      boqRiskCount,
      staleCertCount: staleCertIds.size,
    };

    const deterministicSummary = buildDeterministicSummary({ locale, stats });
    const deterministicHighlights = buildDeterministicHighlights({
      locale,
      stats,
      packagesTruncated,
      certsTruncated,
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
    });

    return {
      projectId: project.id,
      projectName: cleanProjectName,
      displayProjectName,
      subcontractId: scopedSubcontractId,
      certificateId: scopedCertificateId,
      asOfDate,
      locale,
      packages,
      certs,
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
    };
  },
});

export const projectSubcontractApplyProposal = defineCommand({
  name: 'projects.subcontract.apply_proposal',
  input: zProjectSubcontractApplyProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectSubcontractApplyProposalResult> => {
    const userId = userOf(ctx.actor);

    // Manager-only RBAC + non-archived enforcement. Strictly non-financial: NEVER mutates
    // project_subcontract, NEVER mutates project_subcontract_cert, NEVER creates project_expense.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, initialProject, userId);
    assertNotArchived(initialProject);

    const initialSub = await ctx.trx
      .selectFrom('ludy_projects.project_subcontract')
      .select(['id', 'code', 'title'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', initialProject.id)
      .where('id', '=', input.subcontractId)
      .executeTakeFirst();
    if (!initialSub) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }

    const certificateId = input.certificateId ?? null;
    let certNo: number | null = null;
    if (certificateId !== null) {
      const initialCert = await ctx.trx
        .selectFrom('ludy_projects.project_subcontract_cert')
        .select(['id', 'cert_no'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', initialProject.id)
        .where('subcontract_id', '=', initialSub.id)
        .where('id', '=', certificateId)
        .executeTakeFirst();
      if (!initialCert) {
        throw new DomainError(
          'PROJECT_SUBCONTRACT_CERT_NOT_FOUND',
          404,
          'Không tìm thấy biên bản nghiệm thu này trong gói thầu phụ',
        );
      }
      certNo = Number(initialCert.cert_no);
    }

    const refParts = [
      `Subcontract: ${initialSub.code} (${initialSub.id})`,
      ...(certificateId !== null && certNo !== null
        ? [`Certificate: #${certNo} (${certificateId})`]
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

    // Always mark tasks created from @Vy subcontract audit proposals as tainted=true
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

    // Re-verify canonical locks: project -> project_subcontract -> project_subcontract_cert (FOR SHARE)
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const lockedSub = await ctx.trx
      .selectFrom('ludy_projects.project_subcontract')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.subcontractId)
      .forShare()
      .executeTakeFirst();
    if (!lockedSub) {
      throw new DomainError(
        'PROJECT_SUBCONTRACT_NOT_FOUND',
        404,
        'Không tìm thấy gói thầu phụ này trong dự án',
      );
    }

    if (certificateId !== null) {
      const lockedCert = await ctx.trx
        .selectFrom('ludy_projects.project_subcontract_cert')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('subcontract_id', '=', lockedSub.id)
        .where('id', '=', certificateId)
        .forShare()
        .executeTakeFirst();
      if (!lockedCert) {
        throw new DomainError(
          'PROJECT_SUBCONTRACT_CERT_NOT_FOUND',
          404,
          'Không tìm thấy biên bản nghiệm thu này trong gói thầu phụ',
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
      subcontractId: lockedSub.id,
      certificateId,
      taskId: created.taskId,
      kind: input.kind,
      tainted: true,
    });
    await ctx.emit('projects.task.created', {
      projectId: project.id,
      taskId: created.taskId,
      via: 'projects.subcontract_advisor_proposal',
    });
    await ctx.emit('projects.subcontract.proposal_applied', {
      projectId: project.id,
      subcontractId: lockedSub.id,
      certificateId,
      taskId: created.taskId,
      kind: input.kind,
    });

    return {
      taskId: created.taskId,
      subcontractId: lockedSub.id,
      certificateId,
      kind: input.kind,
      tainted: true,
    };
  },
});

export const projectSubcontractAdvisorCommands: CommandDef<unknown, unknown>[] = [
  projectSubcontractApplyProposal as unknown as CommandDef<unknown, unknown>,
];

export const projectSubcontractAdvisorQueries: QueryDef<unknown, unknown>[] = [
  projectSubcontractAdvisorSource as unknown as QueryDef<unknown, unknown>,
];
