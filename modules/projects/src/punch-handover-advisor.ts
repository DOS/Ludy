// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 3 (#12815): Read-only caller-RLS source query, deterministic
// Handover Readiness & Snag Triage Engine (authoritative server-side readiness verdict and
// metrics across open critical snags, missing verification photos, overdue punch items,
// unassigned snags, ready-for-verify backlog, and unsigned/stale/incomplete client handovers),
// and atomic manager-gated human-approved proposal command (create_remediation_task |
// add_punch_item_draft) for @Vy (gm) Punch & Handover Advisor.
// Strict RBAC (WRITERS on advisor_source; assertCanManage + assertNotArchived on apply_proposal),
// PII scrubbing before LLM handoff (never leaks clientContact/emails/phones/UUIDs), strict
// non-destructive action allowlist (NEVER signs/voids/marks ready handovers, NEVER deletes/
// verifies/waives punch items, NEVER mutates money/expenses).
import { sql } from 'kysely';
import {
  PROJECT_PUNCH_HANDOVER_ADVISOR_FINDINGS_MAX,
  PROJECT_PUNCH_HANDOVER_ADVISOR_HANDOVERS_SCAN_MAX,
  PROJECT_PUNCH_HANDOVER_ADVISOR_HIGHLIGHTS_MAX,
  PROJECT_PUNCH_HANDOVER_ADVISOR_PROPOSALS_MAX,
  PROJECT_PUNCH_HANDOVER_ADVISOR_PUNCH_ITEMS_SCAN_MAX,
  PROJECT_PUNCH_HANDOVER_ADVISOR_STALE_READY_DAYS,
  vietnamToday,
  zProjectPunchHandoverAdvisorInput,
  zProjectPunchHandoverApplyProposalInput,
  type ProjectHandoverStatusContract,
  type ProjectPunchHandoverAdvisorFinding,
  type ProjectPunchHandoverAdvisorFlagCode,
  type ProjectPunchHandoverAdvisorPriority,
  type ProjectPunchHandoverAdvisorProposal,
  type ProjectPunchHandoverAdvisorProposalKind,
  type ProjectPunchHandoverAdvisorSeverity,
  type ProjectPunchHandoverAdvisorStats,
  type ProjectPunchHandoverAdvisorVerdict,
  type ProjectPunchHandoverApplyProposalResult,
  type ProjectPunchItemSeverityContract,
  type ProjectPunchItemStatusContract,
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
  WRITERS,
  assertCanManage,
  assertNotArchived,
  loadProject,
  userOf,
  type Trx,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const PUNCH_BOUND_FLAGS = new Set<ProjectPunchHandoverAdvisorFlagCode>([
  'OPEN_CRITICAL_SNAGS',
  'MISSING_VERIFICATION_PHOTO',
  'OVERDUE_PUNCH_ITEMS',
  'UNASSIGNED_OPEN_SNAG',
  'READY_FOR_VERIFY_BACKLOG',
]);

const HANDOVER_BOUND_FLAGS = new Set<ProjectPunchHandoverAdvisorFlagCode>([
  'UNSIGNED_READY_HANDOVER',
  'HANDOVER_READY_WITH_OPEN_CRITICAL',
  'HANDOVER_MISSING_CLIENT_DETAILS',
  'STALE_READY_HANDOVER',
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

export function stripPunchHandoverAdvisorPii(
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

function severityRank(severity: ProjectPunchHandoverAdvisorSeverity): number {
  if (severity === 'critical') return 0;
  if (severity === 'warn') return 1;
  return 2;
}

async function nextAutoPunchCode(trx: Trx, orgId: string, projectId: string): Promise<string> {
  const { rows } = await sql<{ max_no: string | null }>`
    SELECT MAX(substring(code FROM '^PL-([0-9]{1,9})$')::integer)::text AS max_no
    FROM ludy_projects.project_punch_items
    WHERE org_id = ${orgId}::uuid
      AND project_id = ${projectId}::uuid
      AND code ~ '^PL-[0-9]{1,9}$'`.execute(trx);
  const next = Number(rows[0]?.max_no ?? 0) + 1;
  return `PL-${String(next).padStart(3, '0')}`;
}

export interface ProjectPunchHandoverAdvisorPunchItemSource {
  id: string;
  code: string;
  title: string;
  description: string;
  location: string;
  severity: ProjectPunchItemSeverityContract;
  status: ProjectPunchItemStatusContract;
  hasAssignee: boolean;
  hasLinkedTask: boolean;
  dueDate: string | null;
  isOverdue: boolean;
  daysOverdue: number;
  beforePhotoCount: number;
  afterPhotoCount: number;
  verificationPhotoCount: number;
  totalPhotoCount: number;
  photoCaptions: string[];
  resolutionNote: string;
}

export interface ProjectPunchHandoverAdvisorHandoverSource {
  id: string;
  handoverNumber: string;
  title: string;
  handoverDate: string;
  status: ProjectHandoverStatusContract;
  scopeSummary: string;
  clientName: string;
  portalVisible: boolean;
  openCriticalAcknowledged: boolean;
  hasSignEnvelope: boolean;
  daysWaiting: number;
}

export interface ProjectPunchHandoverAdvisorSource {
  projectId: string;
  projectName: string;
  displayProjectName: string;
  punchItemId: string | null;
  handoverId: string | null;
  asOfDate: string;
  locale: 'vi' | 'en';
  verdict: ProjectPunchHandoverAdvisorVerdict;
  punchItems: ProjectPunchHandoverAdvisorPunchItemSource[];
  handovers: ProjectPunchHandoverAdvisorHandoverSource[];
  stats: ProjectPunchHandoverAdvisorStats;
  verifiedFlagCodes: ProjectPunchHandoverAdvisorFlagCode[];
  deterministicSummary: string;
  deterministicHighlights: string[];
  deterministicFindings: ProjectPunchHandoverAdvisorFinding[];
  deterministicHandoverChecklist: string;
  deterministicProposals: ProjectPunchHandoverAdvisorProposal[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawPunchAdvisorRow {
  id: string;
  code: string;
  title: string;
  description: string;
  location: string;
  severity: ProjectPunchItemSeverityContract;
  status: ProjectPunchItemStatusContract;
  assignee_member_id: string | null;
  task_id: string | null;
  due_date: Date | string | null;
  resolution_note: string;
  created_by: string;
  before_photo_count: number;
  after_photo_count: number;
  verification_photo_count: number;
  total_photo_count: number;
}

interface RawHandoverAdvisorRow {
  id: string;
  handover_number: string;
  title: string;
  handover_date: Date | string;
  status: ProjectHandoverStatusContract;
  scope_summary: string;
  client_name: string;
  client_contact: string;
  portal_visible: boolean;
  open_critical_acknowledged: boolean;
  sign_envelope_id: string | null;
  created_by: string;
  updated_at: Date | string;
}

function buildDeterministicSummary(args: {
  locale: 'vi' | 'en';
  verdict: ProjectPunchHandoverAdvisorVerdict;
  stats: ProjectPunchHandoverAdvisorStats;
}): string {
  const { locale, verdict, stats } = args;
  if (stats.totalPunchItems === 0 && stats.totalHandoverCount === 0) {
    return locale === 'en'
      ? 'No punch items or client handover records found in this scope yet.'
      : 'Chưa có hạng mục lỗi nghiệm thu hoặc biên bản bàn giao nào trong phạm vi này.';
  }
  if (verdict === 'ready') {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Handover readiness is clear: 0 open critical snags, 0 missing verification photos, and 0 overdue items across ${stats.totalPunchItems} punch item(s) and ${stats.totalHandoverCount} handover(s). Final client sign-off remains a human manager action.`
        : `Trạng thái sẵn sàng bàn giao đạt yêu cầu: 0 lỗi nghiêm trọng đang mở, 0 hạng mục thiếu ảnh nghiệm thu và 0 hạng mục quá hạn trên ${stats.totalPunchItems} hạng mục lỗi và ${stats.totalHandoverCount} biên bản bàn giao. Việc xác nhận bàn giao khách hàng luôn do quản lý thực hiện.`,
      600,
    );
  }
  if (verdict === 'blocked') {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Handover is blocked: ${stats.openCriticalCount} open critical snag(s), ${stats.missingVerificationPhotoCount} item(s) missing verification photos, and ${stats.overdueSnagCount} overdue snag(s) across ${stats.totalPunchItems} punch item(s). Resolve critical blockers before human handover sign-off.`
        : `Bàn giao đang bị chặn: còn ${stats.openCriticalCount} lỗi nghiêm trọng đang mở, ${stats.missingVerificationPhotoCount} hạng mục thiếu ảnh nghiệm thu và ${stats.overdueSnagCount} hạng mục quá hạn trên ${stats.totalPunchItems} hạng mục lỗi. Cần xử lý dứt điểm trước khi quản lý xác nhận bàn giao.`,
      600,
    );
  }
  return sliceUtf16Safe(
    locale === 'en'
      ? `Handover needs review: ${stats.openPunchCount} open snag(s), ${stats.readyForVerifyCount} awaiting verification, ${stats.missingVerificationPhotoCount} missing verification photos, ${stats.overdueSnagCount} overdue, and ${stats.unsignedReadyHandoverCount} ready handover(s) awaiting client signature.`
      : `Cần rà soát trước khi bàn giao: còn ${stats.openPunchCount} lỗi đang xử lý, ${stats.readyForVerifyCount} mục chờ nghiệm thu, ${stats.missingVerificationPhotoCount} mục thiếu ảnh nghiệm thu, ${stats.overdueSnagCount} mục quá hạn và ${stats.unsignedReadyHandoverCount} biên bản sẵn sàng chờ khách ký.`,
    600,
  );
}

function buildDeterministicHighlights(args: {
  locale: 'vi' | 'en';
  stats: ProjectPunchHandoverAdvisorStats;
  punchTruncated: boolean;
  handoverTruncated: boolean;
}): string[] {
  const { locale, stats, punchTruncated, handoverTruncated } = args;
  const out: string[] = [];
  if (locale === 'en') {
    if (stats.totalPunchItems === 0 && stats.totalHandoverCount === 0) {
      return ['0 punch items and 0 client handover records in the selected scope.'];
    }
    out.push(
      `Punch list: ${stats.totalPunchItems} total (${stats.verifiedCount} verified, ${stats.waivedCount} waived, ${stats.openCriticalCount} open critical, ${stats.readyForVerifyCount} ready for verify).`,
    );
    if (stats.missingVerificationPhotoCount > 0) {
      out.push(
        `${stats.missingVerificationPhotoCount} snag(s) lack required after/verification site photos.`,
      );
    }
    if (stats.overdueSnagCount > 0) {
      out.push(`${stats.overdueSnagCount} unclosed snag(s) are past their due date.`);
    }
    if (stats.unsignedReadyHandoverCount > 0) {
      out.push(
        `${stats.unsignedReadyHandoverCount} handover record(s) are marked ready and waiting for client signature.`,
      );
    }
    if (stats.unassignedOpenCount > 0) {
      out.push(
        `${stats.unassignedOpenCount} open critical or major snag(s) have no assigned owner.`,
      );
    }
    if (punchTruncated || handoverTruncated) {
      out.push(
        'Bounded scan applied to detailed findings; summary metrics reflect all rows in this scope.',
      );
    }
  } else {
    if (stats.totalPunchItems === 0 && stats.totalHandoverCount === 0) {
      return ['Chưa có hạng mục lỗi hoặc biên bản bàn giao nào trong phạm vi rà soát.'];
    }
    out.push(
      `Danh sách lỗi: tổng ${stats.totalPunchItems} mục (${stats.verifiedCount} đã nghiệm thu, ${stats.waivedCount} miễn trừ, ${stats.openCriticalCount} lỗi nghiêm trọng đang mở, ${stats.readyForVerifyCount} chờ nghiệm thu).`,
    );
    if (stats.missingVerificationPhotoCount > 0) {
      out.push(
        `Có ${stats.missingVerificationPhotoCount} hạng mục lỗi còn thiếu ảnh sau khắc phục hoặc ảnh nghiệm thu.`,
      );
    }
    if (stats.overdueSnagCount > 0) {
      out.push(`Có ${stats.overdueSnagCount} hạng mục chưa đóng đã quá hạn xử lý.`);
    }
    if (stats.unsignedReadyHandoverCount > 0) {
      out.push(
        `Có ${stats.unsignedReadyHandoverCount} biên bản bàn giao ở trạng thái sẵn sàng đang chờ khách hàng ký.`,
      );
    }
    if (stats.unassignedOpenCount > 0) {
      out.push(
        `Có ${stats.unassignedOpenCount} lỗi nghiêm trọng hoặc lớn đang mở chưa có người phụ trách.`,
      );
    }
    if (punchTruncated || handoverTruncated) {
      out.push(
        'Danh sách chi tiết được giới hạn theo ngưỡng quét; chỉ số tổng hợp vẫn tính đầy đủ toàn phạm vi.',
      );
    }
  }
  return out.slice(0, PROJECT_PUNCH_HANDOVER_ADVISOR_HIGHLIGHTS_MAX);
}

function buildDeterministicHandoverChecklist(args: {
  locale: 'vi' | 'en';
  projectName: string;
  asOfDate: string;
  verdict: ProjectPunchHandoverAdvisorVerdict;
  findings: readonly ProjectPunchHandoverAdvisorFinding[];
}): string {
  const { locale, projectName, asOfDate, verdict, findings } = args;
  if (findings.length === 0) {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Pre-handover readiness checklist for ${projectName} (${asOfDate}, verdict: ${verdict}): No open blockers detected. Confirm final site walkthrough photos and client sign-off details in the Handovers tab.`
        : `Danh mục kiểm tra bàn giao dự án ${projectName} (${asOfDate}, trạng thái: ${verdict}): Không có điểm chặn mở. Quản lý rà soát lại bộ ảnh hiện trường và thông tin ký biên bản tại mục Bàn giao.`,
      1600,
    );
  }
  const items = findings.slice(0, 8).map((f, idx) => {
    const ref = f.punchItemCode ?? f.handoverNumber ?? 'PROJECT';
    return `${idx + 1}. [${ref}] ${f.title}`;
  });
  const header =
    locale === 'en'
      ? `Pre-handover readiness checklist for ${projectName} (${asOfDate}, verdict: ${verdict}): Resolve the following items before client sign-off:`
      : `Danh mục rà soát trước khi bàn giao dự án ${projectName} (${asOfDate}, trạng thái: ${verdict}): Cần hoàn tất các mục sau trước khi xác nhận bàn giao khách hàng:`;
  return sliceUtf16Safe(`${header} ${items.join(' ')}`, 1600);
}

function buildDeterministicProposals(args: {
  locale: 'vi' | 'en';
  findings: readonly ProjectPunchHandoverAdvisorFinding[];
  punchLocationById: ReadonlyMap<string, string>;
  punchSeverityById: ReadonlyMap<string, ProjectPunchItemSeverityContract>;
}): ProjectPunchHandoverAdvisorProposal[] {
  const { locale, findings, punchLocationById, punchSeverityById } = args;
  if (findings.length === 0) return [];

  const groups = new Map<
    string,
    {
      punchItemId: string | null;
      punchItemCode: string | null;
      handoverId: string | null;
      handoverNumber: string | null;
      findings: ProjectPunchHandoverAdvisorFinding[];
    }
  >();

  for (const f of findings) {
    if (f.punchItemId === null && f.handoverId === null) continue;
    const key =
      f.punchItemId !== null ? `punch:${f.punchItemId}` : `handover:${f.handoverId ?? 'none'}`;
    const bucket = groups.get(key) ?? {
      punchItemId: f.punchItemId,
      punchItemCode: f.punchItemCode,
      handoverId: f.handoverId,
      handoverNumber: f.handoverNumber,
      findings: [],
    };
    bucket.findings.push(f);
    groups.set(key, bucket);
  }

  const orderedGroups = [...groups.values()].sort((a, b) => {
    const aMin = Math.min(...a.findings.map((f) => severityRank(f.severity)));
    const bMin = Math.min(...b.findings.map((f) => severityRank(f.severity)));
    if (aMin !== bMin) return aMin - bMin;
    const aRef = a.punchItemCode ?? a.handoverNumber ?? '';
    const bRef = b.punchItemCode ?? b.handoverNumber ?? '';
    return aRef.localeCompare(bRef);
  });

  const proposals: ProjectPunchHandoverAdvisorProposal[] = [];

  for (const group of orderedGroups) {
    if (proposals.length >= PROJECT_PUNCH_HANDOVER_ADVISOR_PROPOSALS_MAX) break;
    const flagCodes = [...new Set(group.findings.map((f) => f.flagCode))].slice(0, 6);
    const hasCritical = group.findings.some((f) => f.severity === 'critical');
    const hasWarn = group.findings.some((f) => f.severity === 'warn');
    const priority: ProjectPunchHandoverAdvisorPriority = hasCritical
      ? 'high'
      : hasWarn
        ? 'medium'
        : 'low';

    const isHandoverCheckOnly =
      group.punchItemId === null &&
      group.handoverId !== null &&
      flagCodes.some((fc) => fc === 'HANDOVER_MISSING_CLIENT_DETAILS' || fc === 'STALE_READY_HANDOVER') &&
      !flagCodes.includes('HANDOVER_READY_WITH_OPEN_CRITICAL');

    const kind: ProjectPunchHandoverAdvisorProposalKind = isHandoverCheckOnly
      ? 'add_punch_item_draft'
      : 'create_remediation_task';

    const refLabel = group.punchItemCode ?? group.handoverNumber ?? 'PROJECT';
    const summaryList = group.findings
      .slice(0, 4)
      .map((f) => f.title)
      .join('; ');
    const detailList = group.findings
      .slice(0, 4)
      .map((f) => f.detail)
      .join(' ');

    const location = group.punchItemId ? (punchLocationById.get(group.punchItemId) ?? '') : '';
    const severity: ProjectPunchItemSeverityContract = group.punchItemId
      ? (punchSeverityById.get(group.punchItemId) ?? (hasCritical ? 'critical' : 'major'))
      : hasCritical
        ? 'critical'
        : 'major';

    const title = sliceUtf16Safe(
      locale === 'en'
        ? kind === 'create_remediation_task'
          ? `[Remediate ${refLabel}] Resolve ${group.findings.length} handover blocker(s)`
          : `[Pre-handover check ${refLabel}] Log verification item before client sign-off`
        : kind === 'create_remediation_task'
          ? `[Khắc phục ${refLabel}] Xử lý ${group.findings.length} điểm cần hoàn tất trước bàn giao`
          : `[Kiểm tra bàn giao ${refLabel}] Tạo mục rà soát trước khi trình khách ký`,
      200,
    );

    const description = sliceUtf16Safe(
      locale === 'en'
        ? `Handover readiness follow-up for ${refLabel}: ${detailList} Human manager verification and client sign-off remain required in Punch & Handover.`
        : `Hạng mục cần xử lý trước khi bàn giao ${refLabel}: ${detailList} Việc nghiệm thu lỗi và ký biên bản bàn giao luôn do quản lý xác nhận trực tiếp.`,
      800,
    );

    const rationale = sliceUtf16Safe(
      locale === 'en'
        ? `Flagged during readiness review: ${summaryList}`
        : `Phát hiện khi rà soát sẵn sàng bàn giao: ${summaryList}`,
      260,
    );

    proposals.push({
      id: `proposal-${proposals.length + 1}`,
      kind,
      priority,
      punchItemId: group.punchItemId,
      punchItemCode: group.punchItemCode,
      handoverId: group.handoverId,
      handoverNumber: group.handoverNumber,
      title,
      description,
      rationale,
      location,
      severity,
      flagCodes,
      tainted: true,
      humanApprovalRequired: true,
    });
  }

  return proposals;
}

export const projectPunchHandoverAdvisorSource = defineQuery({
  name: 'projects.punch_handover.advisor_source',
  input: zProjectPunchHandoverAdvisorInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectPunchHandoverAdvisorSource> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const asOfDate = vietnamToday(new Date());

    const scopedPunchItemId: string | null = input.punchItemId ?? null;
    const scopedHandoverId: string | null = input.handoverId ?? null;

    if (scopedPunchItemId !== null) {
      const punchCheck = await ctx.trx
        .selectFrom('ludy_projects.project_punch_items')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', scopedPunchItemId)
        .executeTakeFirst();
      if (!punchCheck) {
        throw new DomainError(
          'PROJECT_PUNCH_ITEM_NOT_FOUND',
          404,
          'Không tìm thấy hạng mục lỗi cần khắc phục này trong dự án',
        );
      }
    }

    if (scopedHandoverId !== null) {
      const hoCheck = await ctx.trx
        .selectFrom('ludy_projects.project_handovers')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', scopedHandoverId)
        .executeTakeFirst();
      if (!hoCheck) {
        throw new DomainError(
          'PROJECT_HANDOVER_NOT_FOUND',
          404,
          'Không tìm thấy biên bản bàn giao này trong dự án',
        );
      }
    }

    const punchFilterSql =
      scopedPunchItemId !== null ? sql`pi.id = ${scopedPunchItemId}::uuid` : sql`TRUE`;
    const handoverFilterSql =
      scopedHandoverId !== null ? sql`h.id = ${scopedHandoverId}::uuid` : sql`TRUE`;

    const [
      { rows: punchStatsRows },
      { rows: handoverStatsRows },
      { rows: rawPunchFetched },
      { rows: rawHandoversFetched },
      aiAccess,
      aiMeta,
    ] = await Promise.all([
      // Exact uncapped deterministic punch readiness metrics across the requested scope
      sql<{
        total: string;
        open_punch_count: string;
        open_critical_count: string;
        open_major_count: string;
        open_minor_count: string;
        ready_for_verify_count: string;
        verified_count: string;
        waived_count: string;
        missing_verification_photo_count: string;
        overdue_snag_count: string;
        unassigned_open_count: string;
      }>`
        SELECT
          pg_catalog.count(*)::text AS total,
          pg_catalog.count(*) FILTER (WHERE pi.status IN ('open', 'in_progress'))::text AS open_punch_count,
          pg_catalog.count(*) FILTER (
            WHERE pi.severity = 'critical' AND pi.status IN ('open', 'in_progress', 'ready_for_verify')
          )::text AS open_critical_count,
          pg_catalog.count(*) FILTER (
            WHERE pi.severity = 'major' AND pi.status IN ('open', 'in_progress', 'ready_for_verify')
          )::text AS open_major_count,
          pg_catalog.count(*) FILTER (
            WHERE pi.severity = 'minor' AND pi.status IN ('open', 'in_progress', 'ready_for_verify')
          )::text AS open_minor_count,
          pg_catalog.count(*) FILTER (WHERE pi.status = 'ready_for_verify')::text AS ready_for_verify_count,
          pg_catalog.count(*) FILTER (WHERE pi.status = 'verified')::text AS verified_count,
          pg_catalog.count(*) FILTER (WHERE pi.status = 'waived')::text AS waived_count,
          pg_catalog.count(*) FILTER (
            WHERE (
              pi.status = 'ready_for_verify'
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_projects.project_punch_item_photos p
                WHERE p.org_id = pi.org_id
                  AND p.project_id = pi.project_id
                  AND p.punch_item_id = pi.id
                  AND p.kind IN ('after', 'verification')
              )
            ) OR (
              pi.severity = 'critical'
              AND pi.status IN ('open', 'in_progress')
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_projects.project_punch_item_photos p
                WHERE p.org_id = pi.org_id
                  AND p.project_id = pi.project_id
                  AND p.punch_item_id = pi.id
              )
            )
          )::text AS missing_verification_photo_count,
          pg_catalog.count(*) FILTER (
            WHERE pi.status IN ('open', 'in_progress', 'ready_for_verify')
              AND pi.due_date IS NOT NULL
              AND pi.due_date < ${asOfDate}::date
          )::text AS overdue_snag_count,
          pg_catalog.count(*) FILTER (
            WHERE pi.status IN ('open', 'in_progress')
              AND pi.severity IN ('critical', 'major')
              AND pi.assignee_member_id IS NULL
          )::text AS unassigned_open_count
        FROM ludy_projects.project_punch_items pi
        WHERE pi.org_id = ${ctx.orgId}::uuid
          AND pi.project_id = ${project.id}::uuid
          AND ${punchFilterSql}`.execute(ctx.trx),
      // Exact uncapped deterministic handover readiness metrics across the requested scope
      sql<{
        total_handover_count: string;
        draft_handover_count: string;
        unsigned_ready_handover_count: string;
        signed_handover_count: string;
        missing_details_handover_count: string;
      }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE h.status <> 'voided')::text AS total_handover_count,
          pg_catalog.count(*) FILTER (WHERE h.status = 'draft')::text AS draft_handover_count,
          pg_catalog.count(*) FILTER (WHERE h.status = 'ready')::text AS unsigned_ready_handover_count,
          pg_catalog.count(*) FILTER (WHERE h.status = 'signed')::text AS signed_handover_count,
          pg_catalog.count(*) FILTER (
            WHERE h.status IN ('draft', 'ready')
              AND (
                pg_catalog.btrim(COALESCE(h.client_name, '')) = ''
                OR pg_catalog.btrim(COALESCE(h.scope_summary, '')) = ''
              )
          )::text AS missing_details_handover_count
        FROM ludy_projects.project_handovers h
        WHERE h.org_id = ${ctx.orgId}::uuid
          AND h.project_id = ${project.id}::uuid
          AND ${handoverFilterSql}`.execute(ctx.trx),
      // Bounded scan of punch items prioritizing open critical -> overdue -> ready_for_verify -> rest
      sql<RawPunchAdvisorRow>`
        SELECT
          pi.id::text AS id,
          pi.code,
          pi.title,
          pi.description,
          pi.location,
          pi.severity::text AS severity,
          pi.status::text AS status,
          pi.assignee_member_id::text AS assignee_member_id,
          pi.task_id::text AS task_id,
          pi.due_date::text AS due_date,
          pi.resolution_note,
          pi.created_by::text AS created_by,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_punch_item_photos p
              WHERE p.org_id = pi.org_id
                AND p.project_id = pi.project_id
                AND p.punch_item_id = pi.id
                AND p.kind = 'before'
            ),
            0
          )::int AS before_photo_count,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_punch_item_photos p
              WHERE p.org_id = pi.org_id
                AND p.project_id = pi.project_id
                AND p.punch_item_id = pi.id
                AND p.kind = 'after'
            ),
            0
          )::int AS after_photo_count,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_punch_item_photos p
              WHERE p.org_id = pi.org_id
                AND p.project_id = pi.project_id
                AND p.punch_item_id = pi.id
                AND p.kind = 'verification'
            ),
            0
          )::int AS verification_photo_count,
          COALESCE(
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_punch_item_photos p
              WHERE p.org_id = pi.org_id
                AND p.project_id = pi.project_id
                AND p.punch_item_id = pi.id
            ),
            0
          )::int AS total_photo_count
        FROM ludy_projects.project_punch_items pi
        WHERE pi.org_id = ${ctx.orgId}::uuid
          AND pi.project_id = ${project.id}::uuid
          AND ${punchFilterSql}
        ORDER BY
          CASE
            WHEN pi.status IN ('open', 'in_progress', 'ready_for_verify') AND pi.severity = 'critical' THEN 0
            WHEN pi.status IN ('open', 'in_progress', 'ready_for_verify') AND pi.due_date IS NOT NULL AND pi.due_date < ${asOfDate}::date THEN 1
            WHEN pi.status = 'ready_for_verify' THEN 2
            WHEN pi.status IN ('open', 'in_progress') THEN 3
            ELSE 4
          END ASC,
          pi.due_date ASC NULLS LAST,
          pi.updated_at DESC,
          pi.id DESC
        LIMIT ${PROJECT_PUNCH_HANDOVER_ADVISOR_PUNCH_ITEMS_SCAN_MAX + 1}`.execute(ctx.trx),
      // Bounded scan of non-voided client handovers prioritizing ready -> draft -> signed
      sql<RawHandoverAdvisorRow>`
        SELECT
          h.id::text AS id,
          h.handover_number,
          h.title,
          h.handover_date::text AS handover_date,
          h.status::text AS status,
          h.scope_summary,
          h.client_name,
          h.client_contact,
          h.portal_visible,
          h.open_critical_acknowledged,
          h.sign_envelope_id::text AS sign_envelope_id,
          h.created_by::text AS created_by,
          h.updated_at::text AS updated_at
        FROM ludy_projects.project_handovers h
        WHERE h.org_id = ${ctx.orgId}::uuid
          AND h.project_id = ${project.id}::uuid
          AND h.status <> 'voided'
          AND ${handoverFilterSql}
        ORDER BY
          CASE
            WHEN h.status = 'ready' THEN 0
            WHEN h.status = 'draft' AND (
              pg_catalog.btrim(COALESCE(h.client_name, '')) = ''
              OR pg_catalog.btrim(COALESCE(h.scope_summary, '')) = ''
            ) THEN 1
            WHEN h.status = 'draft' THEN 2
            ELSE 3
          END ASC,
          h.handover_date DESC,
          h.updated_at DESC,
          h.id DESC
        LIMIT ${PROJECT_PUNCH_HANDOVER_ADVISOR_HANDOVERS_SCAN_MAX + 1}`.execute(ctx.trx),
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const punchTruncated =
      rawPunchFetched.length > PROJECT_PUNCH_HANDOVER_ADVISOR_PUNCH_ITEMS_SCAN_MAX;
    const rawPunchRows = punchTruncated
      ? rawPunchFetched.slice(0, PROJECT_PUNCH_HANDOVER_ADVISOR_PUNCH_ITEMS_SCAN_MAX)
      : rawPunchFetched;

    const handoverTruncated =
      rawHandoversFetched.length > PROJECT_PUNCH_HANDOVER_ADVISOR_HANDOVERS_SCAN_MAX;
    const rawHandoverRows = handoverTruncated
      ? rawHandoversFetched.slice(0, PROJECT_PUNCH_HANDOVER_ADVISOR_HANDOVERS_SCAN_MAX)
      : rawHandoversFetched;

    // Fetch bounded photo captions for scanned punch items and member profiles for PII redaction
    const punchIds = rawPunchRows.map((r) => r.id);
    const userIdsForRedaction = [
      ...new Set(
        [
          project.owner_user_id,
          ...rawPunchRows.flatMap((r) =>
            [r.created_by, r.assignee_member_id].filter((id): id is string => Boolean(id)),
          ),
          ...rawHandoverRows.map((h) => h.created_by),
        ].filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];

    const [photoCaptionRows, memberProfileRows] = await Promise.all([
      punchIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.project_punch_item_photos')
            .select(['punch_item_id', 'caption'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('punch_item_id', 'in', punchIds)
            .where('caption', '<>', '')
            .orderBy('created_at', 'desc')
            .limit(300)
            .execute()
        : Promise.resolve([] as Array<{ punch_item_id: string; caption: string }>),
      userIdsForRedaction.length > 0
        ? sql<{ user_id: string; display_name: string | null; email: string | null }>`
            SELECT user_id, display_name, email
            FROM ludy_kernel.member_profiles(${userIdsForRedaction}::uuid[])
          `
            .execute(ctx.trx)
            .then((r) => r.rows)
        : Promise.resolve([] as Array<{ user_id: string; display_name: string | null; email: string | null }>),
    ]);

    const dynamicRedactTokens: string[] = [];
    for (const mp of memberProfileRows) {
      const cleanName = mp.display_name?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanName && cleanName.length >= 3) dynamicRedactTokens.push(cleanName);
      const cleanEmail = mp.email?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanEmail && cleanEmail.length >= 3) dynamicRedactTokens.push(cleanEmail);
    }
    // Redact internal clientContact tokens if they appear anywhere in free-text fields
    for (const h of rawHandoverRows) {
      const contact = h.client_contact?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (contact && contact.length >= 3) dynamicRedactTokens.push(contact);
    }

    const captionsByPunchId = new Map<string, string[]>();
    for (const pc of photoCaptionRows) {
      const list = captionsByPunchId.get(pc.punch_item_id) ?? [];
      if (list.length < 5) {
        const cleanCap = stripPunchHandoverAdvisorPii(pc.caption, 120, dynamicRedactTokens);
        if (cleanCap) list.push(cleanCap);
        captionsByPunchId.set(pc.punch_item_id, list);
      }
    }

    const cleanProjectName =
      stripPunchHandoverAdvisorPii(project.name, 160, dynamicRedactTokens) || 'Project';
    const displayProjectName = sliceUtf16Safe(
      project.name.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Project',
      200,
    );

    const punchItems: ProjectPunchHandoverAdvisorPunchItemSource[] = rawPunchRows.map((row) => {
      const dueDateIso = row.due_date ? toDateString(row.due_date) : null;
      const isOpen =
        row.status === 'open' || row.status === 'in_progress' || row.status === 'ready_for_verify';
      const isOverdue = isOpen && dueDateIso !== null && dueDateIso < asOfDate;
      const daysOverdue = isOverdue && dueDateIso ? diffIsoDays(dueDateIso, asOfDate) : 0;

      return {
        id: row.id,
        code: row.code,
        title: stripPunchHandoverAdvisorPii(row.title, 160, dynamicRedactTokens) || row.code,
        description: stripPunchHandoverAdvisorPii(row.description, 240, dynamicRedactTokens),
        location: stripPunchHandoverAdvisorPii(row.location, 160, dynamicRedactTokens),
        severity: row.severity,
        status: row.status,
        hasAssignee: row.assignee_member_id !== null,
        hasLinkedTask: row.task_id !== null,
        dueDate: dueDateIso,
        isOverdue,
        daysOverdue,
        beforePhotoCount: Number(row.before_photo_count ?? 0),
        afterPhotoCount: Number(row.after_photo_count ?? 0),
        verificationPhotoCount: Number(row.verification_photo_count ?? 0),
        totalPhotoCount: Number(row.total_photo_count ?? 0),
        photoCaptions: captionsByPunchId.get(row.id) ?? [],
        resolutionNote: stripPunchHandoverAdvisorPii(row.resolution_note, 200, dynamicRedactTokens),
      };
    });

    const handovers: ProjectPunchHandoverAdvisorHandoverSource[] = rawHandoverRows.map((row) => {
      const updatedIso = toVietnamDateIso(row.updated_at);
      const daysWaiting = row.status === 'ready' ? diffIsoDays(updatedIso, asOfDate) : 0;
      return {
        id: row.id,
        handoverNumber: row.handover_number,
        title:
          stripPunchHandoverAdvisorPii(row.title, 160, dynamicRedactTokens) || row.handover_number,
        handoverDate: toDateString(row.handover_date),
        status: row.status,
        scopeSummary: stripPunchHandoverAdvisorPii(row.scope_summary, 240, dynamicRedactTokens),
        clientName: stripPunchHandoverAdvisorPii(row.client_name, 140, dynamicRedactTokens),
        portalVisible: Boolean(row.portal_visible),
        openCriticalAcknowledged: Boolean(row.open_critical_acknowledged),
        hasSignEnvelope: row.sign_envelope_id !== null,
        daysWaiting,
      };
    });

    const pStat = punchStatsRows[0];
    const hStat = handoverStatsRows[0];
    const totalPunchItems = Number(pStat?.total ?? 0);
    const openPunchCount = Number(pStat?.open_punch_count ?? 0);
    const openCriticalCount = Number(pStat?.open_critical_count ?? 0);
    const openMajorCount = Number(pStat?.open_major_count ?? 0);
    const openMinorCount = Number(pStat?.open_minor_count ?? 0);
    const readyForVerifyCount = Number(pStat?.ready_for_verify_count ?? 0);
    const verifiedCount = Number(pStat?.verified_count ?? 0);
    const waivedCount = Number(pStat?.waived_count ?? 0);
    const missingVerificationPhotoCount = Number(pStat?.missing_verification_photo_count ?? 0);
    const overdueSnagCount = Number(pStat?.overdue_snag_count ?? 0);
    const unassignedOpenCount = Number(pStat?.unassigned_open_count ?? 0);
    const totalHandoverCount = Number(hStat?.total_handover_count ?? 0);
    const draftHandoverCount = Number(hStat?.draft_handover_count ?? 0);
    const unsignedReadyHandoverCount = Number(hStat?.unsigned_ready_handover_count ?? 0);
    const signedHandoverCount = Number(hStat?.signed_handover_count ?? 0);
    const missingDetailsHandoverCount = Number(hStat?.missing_details_handover_count ?? 0);

    // -------------------------------------------------------------------------
    // Deterministic Handover Readiness & Snag Triage Engine
    // -------------------------------------------------------------------------
    const findings: ProjectPunchHandoverAdvisorFinding[] = [];
    const flagSet = new Set<ProjectPunchHandoverAdvisorFlagCode>();

    const addFinding = (item: Omit<ProjectPunchHandoverAdvisorFinding, 'id'>) => {
      flagSet.add(item.flagCode);
      findings.push({
        id: `finding-${findings.length + 1}`,
        ...item,
      });
    };

    const punchLocationById = new Map<string, string>();
    const punchSeverityById = new Map<string, ProjectPunchItemSeverityContract>();

    for (const item of punchItems) {
      punchLocationById.set(item.id, item.location);
      punchSeverityById.set(item.id, item.severity);
      if (item.status === 'verified' || item.status === 'waived') continue;

      if (item.severity === 'critical') {
        addFinding({
          severity: 'critical',
          flagCode: 'OPEN_CRITICAL_SNAGS',
          punchItemId: item.id,
          punchItemCode: item.code,
          handoverId: null,
          handoverNumber: null,
          title:
            locale === 'en'
              ? `${item.code}: open critical snag blocks client handover`
              : `${item.code}: lỗi nghiêm trọng đang mở chặn bàn giao khách hàng`,
          detail:
            locale === 'en'
              ? `Critical snag ${item.code} (${item.title}) is currently ${item.status} and must be remediated and verified by a manager before clean handover sign-off.`
              : `Lỗi nghiêm trọng ${item.code} (${item.title}) đang ở trạng thái ${item.status}, cần khắc phục và quản lý nghiệm thu trước khi bàn giao hoàn chỉnh.`,
        });
      }

      const missingAfterOrVerify =
        item.status === 'ready_for_verify' &&
        item.afterPhotoCount + item.verificationPhotoCount === 0;
      const criticalMissingAnyPhoto =
        item.severity === 'critical' &&
        (item.status === 'open' || item.status === 'in_progress') &&
        item.totalPhotoCount === 0;
      if (missingAfterOrVerify || criticalMissingAnyPhoto) {
        addFinding({
          severity: item.severity === 'critical' ? 'critical' : 'warn',
          flagCode: 'MISSING_VERIFICATION_PHOTO',
          punchItemId: item.id,
          punchItemCode: item.code,
          handoverId: null,
          handoverNumber: null,
          title:
            locale === 'en'
              ? `${item.code}: missing site verification photo evidence`
              : `${item.code}: thiếu ảnh minh chứng khắc phục hoặc nghiệm thu`,
          detail:
            locale === 'en'
              ? missingAfterOrVerify
                ? `Snag ${item.code} is marked ready for verification but has 0 after or verification photos attached. Upload site proof before manager verification.`
                : `Critical snag ${item.code} has 0 site photos attached. Attach before/after photos to document remediation clearly.`
              : missingAfterOrVerify
                ? `Hạng mục ${item.code} đang chờ nghiệm thu nhưng có 0 ảnh sau khắc phục hoặc ảnh nghiệm thu. Cần tải lên ảnh hiện trường trước khi quản lý duyệt.`
                : `Lỗi nghiêm trọng ${item.code} hiện có 0 ảnh hiện trường. Cần bổ sung ảnh trước và sau khắc phục để đối chiếu khi bàn giao.`,
        });
      }

      if (item.isOverdue) {
        addFinding({
          severity: item.severity === 'critical' ? 'critical' : 'warn',
          flagCode: 'OVERDUE_PUNCH_ITEMS',
          punchItemId: item.id,
          punchItemCode: item.code,
          handoverId: null,
          handoverNumber: null,
          title:
            locale === 'en'
              ? `${item.code}: snag overdue by ${item.daysOverdue} day(s) (due ${item.dueDate ?? ''})`
              : `${item.code}: quá hạn khắc phục ${item.daysOverdue} ngày (hạn ${item.dueDate ?? ''})`,
          detail:
            locale === 'en'
              ? `Unclosed ${item.severity} snag ${item.code} (${item.title}) passed its due date ${item.dueDate ?? ''} by ${item.daysOverdue} day(s). Escalate remediation immediately.`
              : `Hạng mục lỗi ${item.code} (${item.title}) mức ${item.severity} đã quá hạn ${item.dueDate ?? ''} được ${item.daysOverdue} ngày. Cần đôn đốc khắc phục ngay.`,
        });
      }

      if (
        (item.status === 'open' || item.status === 'in_progress') &&
        (item.severity === 'critical' || item.severity === 'major') &&
        !item.hasAssignee
      ) {
        addFinding({
          severity: item.severity === 'critical' ? 'warn' : 'info',
          flagCode: 'UNASSIGNED_OPEN_SNAG',
          punchItemId: item.id,
          punchItemCode: item.code,
          handoverId: null,
          handoverNumber: null,
          title:
            locale === 'en'
              ? `${item.code}: open ${item.severity} snag has no assignee`
              : `${item.code}: lỗi mức ${item.severity} đang mở chưa gán người phụ trách`,
          detail:
            locale === 'en'
              ? `Snag ${item.code} (${item.title}) has no responsible member assigned, risking schedule slippage before handover.`
              : `Hạng mục lỗi ${item.code} (${item.title}) chưa có người phụ trách rõ ràng, dễ làm trễ tiến độ bàn giao.`,
        });
      }

      if (item.status === 'ready_for_verify' && !missingAfterOrVerify) {
        addFinding({
          severity: 'info',
          flagCode: 'READY_FOR_VERIFY_BACKLOG',
          punchItemId: item.id,
          punchItemCode: item.code,
          handoverId: null,
          handoverNumber: null,
          title:
            locale === 'en'
              ? `${item.code}: waiting for manager site verification`
              : `${item.code}: đã có ảnh khắc phục, chờ quản lý nghiệm thu`,
          detail:
            locale === 'en'
              ? `Snag ${item.code} has ${item.afterPhotoCount + item.verificationPhotoCount} verification/after photo(s) ready for human manager inspection.`
              : `Hạng mục ${item.code} đã có ${item.afterPhotoCount + item.verificationPhotoCount} ảnh sau khắc phục hoặc nghiệm thu để quản lý kiểm tra xác nhận.`,
        });
      }
    }

    for (const ho of handovers) {
      if (ho.status === 'signed' || ho.status === 'voided') continue;

      if (openCriticalCount > 0) {
        addFinding({
          severity: 'critical',
          flagCode: 'HANDOVER_READY_WITH_OPEN_CRITICAL',
          punchItemId: null,
          punchItemCode: null,
          handoverId: ho.id,
          handoverNumber: ho.handoverNumber,
          title:
            locale === 'en'
              ? `${ho.handoverNumber}: ${openCriticalCount} open critical snag(s) block clean handover`
              : `${ho.handoverNumber}: còn ${openCriticalCount} lỗi nghiêm trọng đang mở chặn bàn giao`,
          detail:
            locale === 'en'
              ? `Handover ${ho.handoverNumber} (${ho.status}) cannot be signed cleanly while ${openCriticalCount} critical punch item(s) remain unverified.`
              : `Biên bản bàn giao ${ho.handoverNumber} (${ho.status}) chưa thể nghiệm thu sạch khi còn ${openCriticalCount} lỗi nghiêm trọng chưa được xác nhận hoàn tất.`,
        });
      }

      if (ho.status === 'ready') {
        addFinding({
          severity: 'warn',
          flagCode: 'UNSIGNED_READY_HANDOVER',
          punchItemId: null,
          punchItemCode: null,
          handoverId: ho.id,
          handoverNumber: ho.handoverNumber,
          title:
            locale === 'en'
              ? `${ho.handoverNumber}: ready handover awaiting client signature`
              : `${ho.handoverNumber}: biên bản sẵn sàng đang chờ khách hàng ký xác nhận`,
          detail:
            locale === 'en'
              ? `Handover ${ho.handoverNumber} (${ho.title}) is in ready status (${ho.daysWaiting} day(s) waiting). Confirm site readiness and collect human client sign-off.`
              : `Biên bản ${ho.handoverNumber} (${ho.title}) đang ở trạng thái sẵn sàng (chờ ${ho.daysWaiting} ngày). Quản lý cần xác nhận điều kiện bàn giao và hoàn tất ký với khách hàng.`,
        });

        if (ho.daysWaiting > PROJECT_PUNCH_HANDOVER_ADVISOR_STALE_READY_DAYS) {
          addFinding({
            severity: 'warn',
            flagCode: 'STALE_READY_HANDOVER',
            punchItemId: null,
            punchItemCode: null,
            handoverId: ho.id,
            handoverNumber: ho.handoverNumber,
            title:
              locale === 'en'
                ? `${ho.handoverNumber}: ready handover waiting ${ho.daysWaiting} days without signature`
                : `${ho.handoverNumber}: biên bản sẵn sàng chờ ký quá ${ho.daysWaiting} ngày`,
            detail:
              locale === 'en'
                ? `Handover ${ho.handoverNumber} has remained unsigned for ${ho.daysWaiting} days (> ${PROJECT_PUNCH_HANDOVER_ADVISOR_STALE_READY_DAYS} days threshold). Schedule final client walkthrough.`
                : `Biên bản ${ho.handoverNumber} đã chờ chữ ký khách hàng ${ho.daysWaiting} ngày (vượt ngưỡng ${PROJECT_PUNCH_HANDOVER_ADVISOR_STALE_READY_DAYS} ngày). Cần hẹn lịch nghiệm thu trực tiếp.`,
          });
        }
      }

      if (ho.clientName.trim().length === 0 || ho.scopeSummary.trim().length === 0) {
        addFinding({
          severity: 'warn',
          flagCode: 'HANDOVER_MISSING_CLIENT_DETAILS',
          punchItemId: null,
          punchItemCode: null,
          handoverId: ho.id,
          handoverNumber: ho.handoverNumber,
          title:
            locale === 'en'
              ? `${ho.handoverNumber}: missing client name or handover scope summary`
              : `${ho.handoverNumber}: thiếu tên khách hàng hoặc tóm tắt phạm vi bàn giao`,
          detail:
            locale === 'en'
              ? `Handover ${ho.handoverNumber} is missing client name or scope summary. Complete acceptance details before marking ready or sharing on Client Portal.`
              : `Biên bản ${ho.handoverNumber} còn thiếu tên khách hàng hoặc mô tả phạm vi bàn giao. Cần bổ sung đầy đủ trước khi trình ký hoặc chia sẻ cổng khách hàng.`,
        });
      }
    }

    if (missingDetailsHandoverCount > 0 && !flagSet.has('HANDOVER_MISSING_CLIENT_DETAILS')) {
      addFinding({
        severity: 'warn',
        flagCode: 'HANDOVER_MISSING_CLIENT_DETAILS',
        punchItemId: null,
        punchItemCode: null,
        handoverId: null,
        handoverNumber: null,
        title:
          locale === 'en'
            ? `${missingDetailsHandoverCount} handover draft(s) missing client name or scope summary`
            : `${missingDetailsHandoverCount} biên bản bàn giao thiếu tên khách hàng hoặc phạm vi`,
        detail:
          locale === 'en'
            ? `${missingDetailsHandoverCount} active handover record(s) in this scope are missing client name or scope summary. Complete acceptance details before marking ready or sharing on Client Portal.`
            : `Có ${missingDetailsHandoverCount} biên bản bàn giao đang mở trong phạm vi còn thiếu tên khách hàng hoặc mô tả phạm vi bàn giao. Cần bổ sung đầy đủ trước khi trình ký hoặc chia sẻ cổng khách hàng.`,
      });
    }

    if (
      totalPunchItems > 0 &&
      totalHandoverCount === 0 &&
      scopedPunchItemId === null &&
      scopedHandoverId === null
    ) {
      addFinding({
        severity: 'info',
        flagCode: 'NO_HANDOVER_DRAFT',
        punchItemId: null,
        punchItemCode: null,
        handoverId: null,
        handoverNumber: null,
        title:
          locale === 'en'
            ? 'No client handover draft prepared yet'
            : 'Chưa tạo biên bản bàn giao khách hàng',
        detail:
          locale === 'en'
            ? `Project has ${totalPunchItems} punch item(s) tracked (${verifiedCount} verified) but 0 client handover records created yet.`
            : `Dự án đã ghi nhận ${totalPunchItems} hạng mục lỗi (${verifiedCount} đã nghiệm thu) nhưng chưa có biên bản bàn giao nào được lập.`,
      });
    }

    findings.sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        (a.punchItemCode ?? a.handoverNumber ?? '').localeCompare(
          b.punchItemCode ?? b.handoverNumber ?? '',
        ) ||
        a.flagCode.localeCompare(b.flagCode),
    );
    const boundedFindings = findings
      .slice(0, PROJECT_PUNCH_HANDOVER_ADVISOR_FINDINGS_MAX)
      .map((f, idx) => ({ ...f, id: `finding-${idx + 1}` }));

    const criticalCount = findings.filter((f) => f.severity === 'critical').length;
    const warnCount = findings.filter((f) => f.severity === 'warn').length;
    const infoCount = findings.filter((f) => f.severity === 'info').length;

    let verdict: ProjectPunchHandoverAdvisorVerdict;
    if (openCriticalCount > 0 || criticalCount > 0) {
      verdict = 'blocked';
    } else if (
      (totalPunchItems > 0 || totalHandoverCount > 0) &&
      missingVerificationPhotoCount === 0 &&
      overdueSnagCount === 0 &&
      openMajorCount === 0 &&
      readyForVerifyCount === 0 &&
      unsignedReadyHandoverCount === 0 &&
      missingDetailsHandoverCount === 0 &&
      warnCount === 0
    ) {
      verdict = 'ready';
    } else {
      verdict = 'caution';
    }

    if (totalPunchItems === 0 && totalHandoverCount === 0) {
      flagSet.add('NO_PUNCH_OR_HANDOVERS');
    } else if (verdict === 'ready') {
      flagSet.add('READY_FOR_SIGN_OFF');
    }
    const verifiedFlagCodes = [...flagSet];

    const stats: ProjectPunchHandoverAdvisorStats = {
      totalPunchItems,
      openPunchCount,
      openCriticalCount,
      openMajorCount,
      openMinorCount,
      readyForVerifyCount,
      verifiedCount,
      waivedCount,
      missingVerificationPhotoCount,
      overdueSnagCount,
      unassignedOpenCount,
      totalHandoverCount,
      draftHandoverCount,
      unsignedReadyHandoverCount,
      signedHandoverCount,
      criticalCount,
      warnCount,
      infoCount,
    };

    const deterministicSummary = buildDeterministicSummary({ locale, verdict, stats });
    const deterministicHighlights = buildDeterministicHighlights({
      locale,
      stats,
      punchTruncated,
      handoverTruncated,
    });
    const deterministicHandoverChecklist = buildDeterministicHandoverChecklist({
      locale,
      projectName: cleanProjectName,
      asOfDate,
      verdict,
      findings: boundedFindings,
    });
    const deterministicProposals = buildDeterministicProposals({
      locale,
      findings: boundedFindings,
      punchLocationById,
      punchSeverityById,
    });

    return {
      projectId: project.id,
      projectName: cleanProjectName,
      displayProjectName,
      punchItemId: scopedPunchItemId,
      handoverId: scopedHandoverId,
      asOfDate,
      locale,
      verdict,
      punchItems,
      handovers,
      stats,
      verifiedFlagCodes,
      deterministicSummary,
      deterministicHighlights,
      deterministicFindings: boundedFindings,
      deterministicHandoverChecklist,
      deterministicProposals,
      aiAllowed: aiAccess.reason !== 'forbidden',
      aiStopped: aiAccess.reason === 'paused' || aiMeta.aiStopped,
      aiBudgetSpent: aiAccess.reason === 'budget' || aiMeta.aiBudgetSpent,
    };
  },
});

export const projectPunchHandoverApplyProposal = defineCommand({
  name: 'projects.punch_handover.apply_proposal',
  input: zProjectPunchHandoverApplyProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectPunchHandoverApplyProposalResult> => {
    const userId = userOf(ctx.actor);

    const punchItemId = input.punchItemId ?? null;
    const handoverId = input.handoverId ?? null;
    if (punchItemId === null && handoverId === null) {
      throw new DomainError(
        'PROJECT_PUNCH_HANDOVER_TARGET_REQUIRED',
        422,
        'Đề xuất rà soát bàn giao phải gắn ít nhất một hạng mục lỗi hoặc biên bản bàn giao',
      );
    }

    if (input.flagCodes && input.flagCodes.length > 0) {
      for (const flag of input.flagCodes) {
        if (PUNCH_BOUND_FLAGS.has(flag) && punchItemId === null) {
          throw new DomainError(
            'PROJECT_PUNCH_HANDOVER_TARGET_MISMATCH',
            422,
            'Cờ rủi ro hạng mục lỗi yêu cầu chỉ định hạng mục lỗi tương ứng',
          );
        }
        if (HANDOVER_BOUND_FLAGS.has(flag) && handoverId === null) {
          throw new DomainError(
            'PROJECT_PUNCH_HANDOVER_TARGET_MISMATCH',
            422,
            'Cờ rủi ro biên bản bàn giao yêu cầu chỉ định biên bản bàn giao tương ứng',
          );
        }
      }
    }

    // Strict manager-only RBAC + non-archived enforcement.
    // Strict non-destructive allowlist: ONLY create_remediation_task or add_punch_item_draft.
    // NEVER signs/voids/marks ready handovers, NEVER deletes/verifies/waives punch items,
    // NEVER mutates money or project expenses.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, initialProject, userId);
    assertNotArchived(initialProject);

    let punchItemCode: string | null = null;
    if (punchItemId !== null) {
      const initialPunch = await ctx.trx
        .selectFrom('ludy_projects.project_punch_items')
        .select(['id', 'code'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', initialProject.id)
        .where('id', '=', punchItemId)
        .executeTakeFirst();
      if (!initialPunch) {
        throw new DomainError(
          'PROJECT_PUNCH_ITEM_NOT_FOUND',
          404,
          'Không tìm thấy hạng mục lỗi cần khắc phục này trong dự án',
        );
      }
      punchItemCode = initialPunch.code;
    }

    let handoverNumber: string | null = null;
    if (handoverId !== null) {
      const initialHandover = await ctx.trx
        .selectFrom('ludy_projects.project_handovers')
        .select(['id', 'handover_number'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', initialProject.id)
        .where('id', '=', handoverId)
        .executeTakeFirst();
      if (!initialHandover) {
        throw new DomainError(
          'PROJECT_HANDOVER_NOT_FOUND',
          404,
          'Không tìm thấy biên bản bàn giao này trong dự án',
        );
      }
      handoverNumber = initialHandover.handover_number;
    }

    const refParts = [
      ...(punchItemId !== null && punchItemCode !== null
        ? [`Punch Item: ${punchItemCode} (${punchItemId})`]
        : []),
      ...(handoverId !== null && handoverNumber !== null
        ? [`Handover: ${handoverNumber} (${handoverId})`]
        : []),
      `Action: ${input.kind}`,
    ];
    const refFooter = refParts.join(' | ');
    const baseDescription = input.description?.trim() ?? '';
    const maxDescLen = input.kind === 'add_punch_item_draft' ? 4000 : 10_000;
    const maxBaseLen = Math.max(0, maxDescLen - refFooter.length - 2);
    const trimmedBase = baseDescription ? sliceUtf16Safe(baseDescription, maxBaseLen) : '';
    const finalDescription = trimmedBase
      ? `${trimmedBase}\n\n${refFooter}`
      : sliceUtf16Safe(refFooter, maxDescLen);

    if (input.kind === 'add_punch_item_draft') {
      // Canonical lock order: project -> project_punch_items -> project_handovers
      const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);

      if (punchItemId !== null) {
        const lockedPunch = await ctx.trx
          .selectFrom('ludy_projects.project_punch_items')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', punchItemId)
          .forShare()
          .executeTakeFirst();
        if (!lockedPunch) {
          throw new DomainError(
            'PROJECT_PUNCH_ITEM_NOT_FOUND',
            404,
            'Không tìm thấy hạng mục lỗi cần khắc phục này trong dự án',
          );
        }
      }

      if (handoverId !== null) {
        const lockedHandover = await ctx.trx
          .selectFrom('ludy_projects.project_handovers')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', handoverId)
          .forShare()
          .executeTakeFirst();
        if (!lockedHandover) {
          throw new DomainError(
            'PROJECT_HANDOVER_NOT_FOUND',
            404,
            'Không tìm thấy biên bản bàn giao này trong dự án',
          );
        }
      }

      const code = await nextAutoPunchCode(ctx.trx, ctx.orgId, project.id);
      const inserted = await ctx.trx
        .insertInto('ludy_projects.project_punch_items')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          code,
          title: sliceUtf16Safe(input.title, 200),
          description: finalDescription,
          location: sliceUtf16Safe(input.location?.trim() ?? '', 200),
          severity: input.severity,
          status: 'open',
          assignee_member_id: null,
          subcontract_id: null,
          task_id: null,
          due_date: null,
          verified_by: null,
          verified_at: null,
          resolution_note: '',
          tainted: true,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'code'])
        .executeTakeFirstOrThrow();

      ctx.audit({
        projectId: project.id,
        punchItemId,
        handoverId,
        createdPunchItemId: inserted.id,
        createdPunchItemCode: inserted.code,
        kind: input.kind,
        tainted: true,
      });
      await ctx.emit('projects.punch_item.created', {
        projectId: project.id,
        punchItemId: inserted.id,
        severity: input.severity,
        via: 'projects.punch_handover_advisor_proposal',
      });
      await ctx.emit('projects.punch_handover.proposal_applied', {
        projectId: project.id,
        punchItemId,
        handoverId,
        createdPunchItemId: inserted.id,
        kind: input.kind,
      });

      return {
        taskId: null,
        createdPunchItemId: inserted.id,
        createdPunchItemCode: inserted.code,
        punchItemId,
        handoverId,
        kind: input.kind,
        tainted: true,
      };
    }

    // kind === 'create_remediation_task'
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

    // Re-verify canonical locks: project -> project_punch_items -> project_handovers
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (punchItemId !== null) {
      const lockedPunch = await ctx.trx
        .selectFrom('ludy_projects.project_punch_items')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', punchItemId)
        .forShare()
        .executeTakeFirst();
      if (!lockedPunch) {
        throw new DomainError(
          'PROJECT_PUNCH_ITEM_NOT_FOUND',
          404,
          'Không tìm thấy hạng mục lỗi cần khắc phục này trong dự án',
        );
      }
    }

    if (handoverId !== null) {
      const lockedHandover = await ctx.trx
        .selectFrom('ludy_projects.project_handovers')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', handoverId)
        .forShare()
        .executeTakeFirst();
      if (!lockedHandover) {
        throw new DomainError(
          'PROJECT_HANDOVER_NOT_FOUND',
          404,
          'Không tìm thấy biên bản bàn giao này trong dự án',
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
      punchItemId,
      handoverId,
      taskId: created.taskId,
      kind: input.kind,
      tainted: true,
    });
    await ctx.emit('projects.task.created', {
      projectId: project.id,
      taskId: created.taskId,
      via: 'projects.punch_handover_advisor_proposal',
    });
    await ctx.emit('projects.punch_handover.proposal_applied', {
      projectId: project.id,
      punchItemId,
      handoverId,
      taskId: created.taskId,
      kind: input.kind,
    });

    return {
      taskId: created.taskId,
      createdPunchItemId: null,
      createdPunchItemCode: null,
      punchItemId,
      handoverId,
      kind: input.kind,
      tainted: true,
    };
  },
});

export const projectPunchHandoverAdvisorCommands: CommandDef<unknown, unknown>[] = [
  projectPunchHandoverApplyProposal as unknown as CommandDef<unknown, unknown>,
];

export const projectPunchHandoverAdvisorQueries: QueryDef<unknown, unknown>[] = [
  projectPunchHandoverAdvisorSource as unknown as QueryDef<unknown, unknown>,
];
