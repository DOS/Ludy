// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 3 (#13100): Read-only caller-RLS source query and
// deterministic Drawing Revision Readiness & Outdated/Unapproved IFC Engine for
// @Vy (gm) Drawing Advisor.
// Strictly read-only (zero DB writes, zero mutations to drawings, revisions, IFC status,
// or portal visibility). Enforces WRITERS RBAC (viewers 403, non-members on private
// projects 404, template projects 404, cross-org 404). Archived projects remain readable
// deterministically without burning org AI budget. Omits storage_key, sha256, review_note,
// and file bytes at the SQL boundary and scrubs PII before LLM handoff.
import { sql } from 'kysely';
import {
  PROJECT_DRAWING_ADVISOR_CHURN_SUPERSEDED_MIN,
  PROJECT_DRAWING_ADVISOR_FINDINGS_MAX,
  PROJECT_DRAWING_ADVISOR_HIGHLIGHTS_MAX,
  PROJECT_DRAWING_ADVISOR_RECOMMENDATIONS_MAX,
  PROJECT_DRAWING_ADVISOR_SCAN_MAX,
  PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS,
  vietnamToday,
  zProjectDrawingAdvisorAnalyzeInput,
  type ProjectDrawingAdvisorDisciplineCoverage,
  type ProjectDrawingAdvisorFinding,
  type ProjectDrawingAdvisorIssueCategory,
  type ProjectDrawingAdvisorPriority,
  type ProjectDrawingAdvisorRecommendation,
  type ProjectDrawingAdvisorSeverity,
  type ProjectDrawingAdvisorStats,
  type ProjectDrawingAdvisorVerdict,
  type ProjectDrawingDisciplineContract,
  type ProjectDrawingRevisionStatusContract,
  type ProjectDrawingStatusContract,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryDef } from '@ludy/kernel-runtime';
import { loadProjectsAiMeta } from './roadmap.ts';
import { WRITERS, loadProject, userOf } from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const STEALTH_RE = /(?![\t\n\r])\p{Cc}|\p{Cf}|[\u{E0000}-\u{E007F}]/gu;
const EM_EN_DASH_RE = /[\u2013\u2014]/g;
const STORAGE_KEY_RE =
  /projects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SHA256_RE = /\b[0-9a-f]{64}\b/gi;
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
  /(?<![\p{L}\p{N}])(?:[Nn]gười\s+[Dd]uyệt|[Nn]guoi\s+[Dd]uyet|[Nn]gười\s+[Tt]ạo|[Nn]guoi\s+[Tt]ao|[Nn]gười\s+[Ll]iên\s+[Hh]ệ|[Nn]guoi\s+[Ll]ien\s+[Hh]e|[Ll]iên\s+[Hh]ệ|[Ll]ien\s+[Hh]e|[Aa]pprover|[Rr]eviewer|[Cc]ontact|[Aa]uthor|[Aa]rchitect|[Ee]ngineer)\s*[:-]\s*[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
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

export function stripDrawingAdvisorPii(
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
    .replace(STORAGE_KEY_RE, '[redacted-key]')
    .replace(SHA256_RE, '[redacted-hash]')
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

function severityRank(severity: ProjectDrawingAdvisorSeverity): number {
  if (severity === 'critical') return 0;
  if (severity === 'warn') return 1;
  return 2;
}

function disciplineDisplayName(
  discipline: ProjectDrawingDisciplineContract,
  locale: 'vi' | 'en',
): string {
  if (locale === 'en') {
    switch (discipline) {
      case 'architectural':
        return 'Architectural';
      case 'structural':
        return 'Structural';
      case 'mep':
        return 'MEP';
      case 'interior':
        return 'Interior';
      case 'civil':
        return 'Civil';
      case 'shop_drawing':
        return 'Shop drawing';
      case 'other':
        return 'Other';
    }
  }
  switch (discipline) {
    case 'architectural':
      return 'Kiến trúc';
    case 'structural':
      return 'Kết cấu';
    case 'mep':
      return 'Cơ điện (MEP)';
    case 'interior':
      return 'Nội thất';
    case 'civil':
      return 'Hạ tầng';
    case 'shop_drawing':
      return 'Bản vẽ thi công';
    case 'other':
      return 'Bộ môn khác';
  }
}

export interface ProjectDrawingAdvisorDrawingSource {
  id: string;
  drawingNumber: string;
  title: string;
  discipline: ProjectDrawingDisciplineContract;
  status: ProjectDrawingStatusContract;
  portalVisible: boolean;
  revisionCount: number;
  supersededCount: number;
  pendingDraftCount: number;
  pendingInReviewCount: number;
  stalePendingCount: number;
  oldestPendingAgeDays: number;
  oldestInReviewAgeDays: number;
  oldestDraftAgeDays: number;
  inReviewAfterIfcCount: number;
  inReviewBeforeIfcCount: number;
  currentIfcCode: string | null;
  currentIfcApprovedDate: string | null;
  latestRevisionId: string | null;
  latestRevisionCode: string | null;
  latestRevisionStatus: ProjectDrawingRevisionStatusContract | null;
  latestRevisionDate: string | null;
  latestChangeSummary: string;
}

export interface ProjectDrawingAdvisorSource {
  projectId: string;
  projectName: string;
  displayProjectName: string;
  drawingId: string | null;
  asOfDate: string;
  locale: 'vi' | 'en';
  verdict: ProjectDrawingAdvisorVerdict;
  drawings: ProjectDrawingAdvisorDrawingSource[];
  stats: ProjectDrawingAdvisorStats;
  disciplineCoverage: ProjectDrawingAdvisorDisciplineCoverage[];
  verifiedCategories: ProjectDrawingAdvisorIssueCategory[];
  deterministicSummary: string;
  deterministicHighlights: string[];
  deterministicFindings: ProjectDrawingAdvisorFinding[];
  deterministicChecklistDraft: string;
  deterministicRecommendations: ProjectDrawingAdvisorRecommendation[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawDrawingAdvisorRow {
  id: string;
  drawing_number: string;
  title: string;
  discipline: ProjectDrawingDisciplineContract;
  status: ProjectDrawingStatusContract;
  portal_visible: boolean;
  created_by: string;
  updated_at: Date | string;
  revision_count: number;
  superseded_count: number;
  pending_draft_count: number;
  pending_in_review_count: number;
  stale_pending_count: number;
  oldest_pending_created_at: Date | string | null;
  oldest_in_review_id: string | null;
  oldest_in_review_code: string | null;
  oldest_in_review_created_at: Date | string | null;
  oldest_draft_id: string | null;
  oldest_draft_code: string | null;
  oldest_draft_created_at: Date | string | null;
  in_review_after_ifc_count: number;
  in_review_before_ifc_count: number;
  current_ifc_code: string | null;
  current_ifc_approved_at: Date | string | null;
  current_ifc_approved_by: string | null;
  latest_revision_id: string | null;
  latest_revision_code: string | null;
  latest_revision_status: ProjectDrawingRevisionStatusContract | null;
  latest_revision_created_at: Date | string | null;
  latest_revision_created_by: string | null;
  latest_change_summary: string | null;
}

function buildDeterministicSummary(args: {
  locale: 'vi' | 'en';
  verdict: ProjectDrawingAdvisorVerdict;
  stats: ProjectDrawingAdvisorStats;
}): string {
  const { locale, verdict, stats } = args;
  if (stats.activeDrawings === 0) {
    return locale === 'en'
      ? 'No active drawings found in this scope yet. Add drawings and upload IFC revisions to track readiness.'
      : 'Chưa có bản vẽ đang hoạt động nào trong phạm vi này. Hãy tạo bản vẽ và tải phiên bản IFC để theo dõi sẵn sàng thi công.';
  }

  if (verdict === 'ready') {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Drawing register is IFC-ready: all ${stats.activeDrawings} active drawing(s) have a current approved IFC revision, 0 portal-visible IFC gaps, and 0 pending review revisions.`
        : `Hồ sơ bản vẽ đã sẵn sàng IFC: toàn bộ ${stats.activeDrawings} bản vẽ đang hoạt động đều có phiên bản IFC hiện hành, 0 bản vẽ bật cổng khách hàng thiếu IFC và 0 phiên bản chờ duyệt.`,
      600,
    );
  }

  if (verdict === 'critical') {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Drawing IFC readiness needs urgent review: ${stats.portalVisibleMissingIfc} portal-visible drawing(s) have no approved IFC, ${stats.missingIfc} active drawing(s) lack current IFC, and ${stats.pendingInReviewRevisions} revision(s) await approval. All IFC approvals remain manual human actions.`
        : `Hồ sơ bản vẽ cần rà soát gấp trước thi công: ${stats.portalVisibleMissingIfc} bản vẽ bật cổng khách hàng chưa có IFC, ${stats.missingIfc} bản vẽ thiếu IFC hiện hành và ${stats.pendingInReviewRevisions} phiên bản đang chờ duyệt. Mọi thao tác duyệt IFC đều do quản lý thực hiện thủ công.`,
      600,
    );
  }

  return sliceUtf16Safe(
    locale === 'en'
      ? `Drawing register needs review: ${stats.withCurrentIfc}/${stats.activeDrawings} active drawings have current IFC, ${stats.missingIfc} missing IFC, ${stats.pendingInReviewRevisions} in review, ${stats.pendingDraftRevisions} draft, and ${stats.highChurnDrawings} high-churn drawing(s).`
      : `Cần rà soát hồ sơ bản vẽ: ${stats.withCurrentIfc}/${stats.activeDrawings} bản vẽ đang hoạt động có IFC hiện hành, ${stats.missingIfc} thiếu IFC, ${stats.pendingInReviewRevisions} chờ duyệt, ${stats.pendingDraftRevisions} bản nháp và ${stats.highChurnDrawings} bản vẽ thay đổi nhiều lần.`,
    600,
  );
}

function buildDeterministicHighlights(args: {
  locale: 'vi' | 'en';
  stats: ProjectDrawingAdvisorStats;
  drawingsTruncated: boolean;
  findingsTruncated: boolean;
}): string[] {
  const { locale, stats, drawingsTruncated, findingsTruncated } = args;
  const out: string[] = [];
  if (locale === 'en') {
    out.push(
      `IFC coverage: ${stats.withCurrentIfc}/${stats.activeDrawings} active drawings have current IFC (${stats.disciplinesFullyReady}/${stats.disciplinesTotal} disciplines fully ready).`,
    );
    if (stats.portalVisibleMissingIfc > 0) {
      out.push(
        `${stats.portalVisibleMissingIfc} portal-visible drawing(s) lack a current approved IFC sheet, so clients cannot see them yet.`,
      );
    }
    if (stats.pendingInReviewRevisions > 0 || stats.pendingDraftRevisions > 0) {
      out.push(
        `${stats.pendingInReviewRevisions} in-review and ${stats.pendingDraftRevisions} draft revision(s) are pending (${stats.stalePendingRevisions} aged ${PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS}+ days).`,
      );
    }
    if (stats.highChurnDrawings > 0) {
      out.push(
        `${stats.highChurnDrawings} active drawing(s) have ${PROJECT_DRAWING_ADVISOR_CHURN_SUPERSEDED_MIN}+ superseded revisions; verify site crews hold only the latest IFC sheet.`,
      );
    }
    if (drawingsTruncated) {
      out.push(
        'Bounded 200-drawing scan applied to detailed findings; summary totals reflect all drawings in this scope.',
      );
    }
    if (findingsTruncated) {
      out.push(
        `Showing top ${PROJECT_DRAWING_ADVISOR_FINDINGS_MAX} highest-severity findings; severity counts reflect all detected findings.`,
      );
    }
  } else {
    out.push(
      `Độ phủ IFC: ${stats.withCurrentIfc}/${stats.activeDrawings} bản vẽ đang hoạt động có IFC hiện hành (${stats.disciplinesFullyReady}/${stats.disciplinesTotal} bộ môn đủ IFC).`,
    );
    if (stats.portalVisibleMissingIfc > 0) {
      out.push(
        `${stats.portalVisibleMissingIfc} bản vẽ đang bật cổng khách hàng nhưng chưa có IFC được duyệt nên khách hàng chưa thể thấy tệp.`,
      );
    }
    if (stats.pendingInReviewRevisions > 0 || stats.pendingDraftRevisions > 0) {
      out.push(
        `${stats.pendingInReviewRevisions} phiên bản đang chờ duyệt và ${stats.pendingDraftRevisions} bản nháp chưa chốt (${stats.stalePendingRevisions} phiên bản quá ${PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS} ngày).`,
      );
    }
    if (stats.highChurnDrawings > 0) {
      out.push(
        `${stats.highChurnDrawings} bản vẽ có từ ${PROJECT_DRAWING_ADVISOR_CHURN_SUPERSEDED_MIN} phiên bản bị thay thế trở lên; cần kiểm tra để tránh công trường dùng nhầm bản cũ.`,
      );
    }
    if (drawingsTruncated) {
      out.push(
        'Đã giới hạn quét chi tiết 200 bản vẽ ưu tiên rủi ro cao; các chỉ số tổng hợp vẫn tính trên toàn bộ dự án.',
      );
    }
    if (findingsTruncated) {
      out.push(
        `Chỉ hiển thị ${PROJECT_DRAWING_ADVISOR_FINDINGS_MAX} cảnh báo nghiêm trọng nhất; bộ đếm mức độ phản ánh toàn bộ cảnh báo đã phát hiện.`,
      );
    }
  }
  return out.slice(0, PROJECT_DRAWING_ADVISOR_HIGHLIGHTS_MAX);
}

function buildDeterministicChecklistDraft(args: {
  locale: 'vi' | 'en';
  projectName: string;
  asOfDate: string;
  stats: ProjectDrawingAdvisorStats;
  findings: ProjectDrawingAdvisorFinding[];
}): string {
  const { locale, projectName, asOfDate, stats, findings } = args;
  const topLines = findings.slice(0, 6).map((f, idx) => `${idx + 1}. ${f.title}`);
  if (locale === 'en') {
    const header = `Drawing IFC readiness checklist for ${projectName} (${asOfDate}): ${stats.withCurrentIfc}/${stats.activeDrawings} active drawings with current IFC, ${stats.portalVisibleMissingIfc} portal-visible without IFC, ${stats.pendingInReviewRevisions} in-review, ${stats.pendingDraftRevisions} draft.`;
    const body =
      topLines.length > 0
        ? `Priority items: ${topLines.join(' ')}`
        : 'All active drawings in this scope currently have an approved IFC revision with no pending items.';
    const footer =
      'Review each flagged drawing in the Drawing Studio before manually approving IFC or updating client portal visibility.';
    return sliceUtf16Safe(`${header} ${body} ${footer}`, 1600);
  }
  const header = `Danh mục kiểm tra sẵn sàng bản vẽ IFC cho ${projectName} (${asOfDate}): ${stats.withCurrentIfc}/${stats.activeDrawings} bản vẽ có IFC hiện hành, ${stats.portalVisibleMissingIfc} bản vẽ bật cổng khách hàng thiếu IFC, ${stats.pendingInReviewRevisions} chờ duyệt, ${stats.pendingDraftRevisions} bản nháp.`;
  const body =
    topLines.length > 0
      ? `Hạng mục ưu tiên: ${topLines.join(' ')}`
      : 'Toàn bộ bản vẽ đang hoạt động trong phạm vi này đều đã có IFC hiện hành và không có phiên bản tồn đọng.';
  const footer =
    'Hãy mở từng bản vẽ được đánh dấu để kiểm tra trực tiếp trước khi duyệt IFC hoặc bật/tắt cổng khách hàng.';
  return sliceUtf16Safe(`${header} ${body} ${footer}`, 1600);
}

function buildDeterministicRecommendations(args: {
  locale: 'vi' | 'en';
  drawings: ProjectDrawingAdvisorDrawingSource[];
  findings: ProjectDrawingAdvisorFinding[];
}): ProjectDrawingAdvisorRecommendation[] {
  const { locale, drawings, findings } = args;
  const drawingById = new Map(drawings.map((d) => [d.id, d]));

  interface Group {
    drawing: ProjectDrawingAdvisorDrawingSource;
    findings: ProjectDrawingAdvisorFinding[];
    categories: Set<ProjectDrawingAdvisorIssueCategory>;
    topSeverity: ProjectDrawingAdvisorSeverity;
  }

  const groups = new Map<string, Group>();
  for (const f of findings) {
    if (!f.drawingId) continue;
    const drawing = drawingById.get(f.drawingId);
    if (!drawing) continue;
    let group = groups.get(drawing.id);
    if (!group) {
      group = {
        drawing,
        findings: [],
        categories: new Set(),
        topSeverity: f.severity,
      };
      groups.set(drawing.id, group);
    }
    group.findings.push(f);
    group.categories.add(f.category);
    if (severityRank(f.severity) < severityRank(group.topSeverity)) {
      group.topSeverity = f.severity;
    }
  }

  const orderedGroups = [...groups.values()].sort(
    (a, b) =>
      severityRank(a.topSeverity) - severityRank(b.topSeverity) ||
      b.findings.length - a.findings.length ||
      a.drawing.drawingNumber.localeCompare(b.drawing.drawingNumber),
  );

  const recommendations: ProjectDrawingAdvisorRecommendation[] = [];
  for (const group of orderedGroups.slice(0, PROJECT_DRAWING_ADVISOR_RECOMMENDATIONS_MAX)) {
    const d = group.drawing;
    const categories = [...group.categories].slice(0, 6);
    const priority: ProjectDrawingAdvisorPriority =
      group.topSeverity === 'critical'
        ? 'high'
        : group.topSeverity === 'warn'
          ? 'medium'
          : 'low';

    let title: string;
    let actionHint: string;
    if (group.categories.has('portal_visible_missing_ifc')) {
      title =
        locale === 'en'
          ? `[${d.drawingNumber}] Approve IFC or pause portal visibility`
          : `[${d.drawingNumber}] Duyệt IFC hoặc tạm tắt cổng khách hàng`;
      actionHint =
        locale === 'en'
          ? `Open ${d.drawingNumber} (${d.title}): client portal visibility is enabled with no approved IFC revision. Review the latest sheet and approve IFC manually, or pause portal visibility until ready.`
          : `Mở bản vẽ ${d.drawingNumber} (${d.title}): đang bật hiển thị cổng khách hàng nhưng chưa có bản IFC được duyệt. Hãy kiểm tra phiên bản mới nhất để duyệt IFC hoặc tạm tắt chia sẻ cổng khách hàng.`;
    } else if (group.categories.has('missing_ifc')) {
      title =
        locale === 'en'
          ? `[${d.drawingNumber}] Issue current IFC revision`
          : `[${d.drawingNumber}] Chốt phiên bản IFC hiện hành`;
      actionHint =
        locale === 'en'
          ? `Open ${d.drawingNumber} (${d.title}): ${d.revisionCount > 0 ? `${d.revisionCount} revision(s) uploaded but none approved as IFC.` : 'no revisions uploaded yet.'} Upload or verify the final sheet and approve IFC manually.`
          : `Mở bản vẽ ${d.drawingNumber} (${d.title}): ${d.revisionCount > 0 ? `đã có ${d.revisionCount} phiên bản nhưng chưa chốt IFC.` : 'chưa có tệp phiên bản nào.'} Hãy tải hoặc rà soát tệp cuối cùng để duyệt IFC thủ công.`;
    } else if (group.categories.has('pending_review_revision')) {
      if (d.currentIfcCode !== null && d.inReviewAfterIfcCount === 0) {
        title =
          locale === 'en'
            ? `[${d.drawingNumber}] Clean up outdated in-review revision(s)`
            : `[${d.drawingNumber}] Dọn dẹp phiên bản chờ duyệt cũ hơn IFC`;
        actionHint =
          locale === 'en'
            ? `Open ${d.drawingNumber} (${d.title}): ${d.pendingInReviewCount} in-review revision(s) predate current IFC ${d.currentIfcCode}. Confirm they are obsolete and supersede or remove them instead of approving.`
            : `Mở bản vẽ ${d.drawingNumber} (${d.title}): có ${d.pendingInReviewCount} phiên bản chờ duyệt cũ hơn bản IFC hiện hành ${d.currentIfcCode}. Hãy xác nhận đã lỗi thời để đánh dấu thay thế hoặc gỡ bỏ thay vì duyệt đè bản IFC mới.`;
      } else if (d.currentIfcCode !== null && d.inReviewBeforeIfcCount > 0) {
        title =
          locale === 'en'
            ? `[${d.drawingNumber}] Complete pending revision review`
            : `[${d.drawingNumber}] Hoàn tất duyệt phiên bản chờ phê duyệt`;
        actionHint =
          locale === 'en'
            ? `Open ${d.drawingNumber} (${d.title}): ${d.inReviewAfterIfcCount} in-review revision(s) are newer than current IFC ${d.currentIfcCode} and ${d.inReviewBeforeIfcCount} predate it. Review newer changes for IFC approval and supersede obsolete revisions manually.`
            : `Mở bản vẽ ${d.drawingNumber} (${d.title}): có ${d.inReviewAfterIfcCount} phiên bản chờ duyệt mới hơn IFC hiện hành ${d.currentIfcCode} và ${d.inReviewBeforeIfcCount} bản cũ hơn. Hãy rà soát bản mới để duyệt IFC và đánh dấu thay thế bản cũ.`;
      } else {
        title =
          locale === 'en'
            ? `[${d.drawingNumber}] Complete pending revision review`
            : `[${d.drawingNumber}] Hoàn tất duyệt phiên bản chờ phê duyệt`;
        actionHint =
          locale === 'en'
            ? `Open ${d.drawingNumber} (${d.title}): ${d.pendingInReviewCount} revision(s) are waiting in review${d.currentIfcCode ? ` while current IFC is ${d.currentIfcCode}` : ''}. Compare changes and approve or supersede manually.`
            : `Mở bản vẽ ${d.drawingNumber} (${d.title}): có ${d.pendingInReviewCount} phiên bản đang chờ duyệt${d.currentIfcCode ? ` trong khi IFC hiện hành là ${d.currentIfcCode}` : ''}. Hãy đối chiếu thay đổi rồi tự duyệt IFC hoặc thay thế.`;
      }
    } else if (group.categories.has('stale_draft_revision')) {
      title =
        locale === 'en'
          ? `[${d.drawingNumber}] Follow up draft revision`
          : `[${d.drawingNumber}] Xử lý bản nháp tồn đọng`;
      actionHint =
        locale === 'en'
          ? `Open ${d.drawingNumber} (${d.title}): ${d.pendingDraftCount} draft revision(s) remain unsubmitted. Confirm whether the draft should move to review or be cleaned up.`
          : `Mở bản vẽ ${d.drawingNumber} (${d.title}): còn ${d.pendingDraftCount} bản nháp chưa chuyển duyệt. Hãy kiểm tra để chốt gửi duyệt hoặc dọn bỏ bản nháp cũ.`;
    } else {
      title =
        locale === 'en'
          ? `[${d.drawingNumber}] Confirm latest IFC on site (${d.supersededCount} superseded)`
          : `[${d.drawingNumber}] Đối chiếu bản IFC mới nhất (${d.supersededCount} bản đã thay thế)`;
      actionHint =
        locale === 'en'
          ? `Open ${d.drawingNumber} (${d.title}): ${d.supersededCount} superseded revisions detected. Confirm site teams are using only ${d.currentIfcCode ?? 'the latest approved IFC sheet'}.`
          : `Mở bản vẽ ${d.drawingNumber} (${d.title}): đã có ${d.supersededCount} phiên bản bị thay thế. Hãy xác nhận đội thi công chỉ dùng đúng ${d.currentIfcCode ?? 'bản IFC hiện hành'}.`;
    }

    const summaryList = group.findings
      .slice(0, 3)
      .map((f) => f.title)
      .join('; ');
    const rationale = sliceUtf16Safe(
      locale === 'en'
        ? `Flagged in IFC readiness check: ${summaryList}`
        : `Phát hiện khi rà soát sẵn sàng IFC: ${summaryList}`,
      260,
    );

    recommendations.push({
      id: `rec-${recommendations.length + 1}`,
      priority,
      drawingId: d.id,
      drawingNumber: d.drawingNumber,
      discipline: d.discipline,
      title: sliceUtf16Safe(title, 200),
      actionHint: sliceUtf16Safe(actionHint, 400),
      rationale,
      categories,
      tainted: true,
      humanApprovalRequired: true,
    });
  }

  return recommendations;
}

export const projectDrawingAdvisorSource = defineQuery({
  name: 'projects.drawing_advisor.source',
  input: zProjectDrawingAdvisorAnalyzeInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectDrawingAdvisorSource> => {
    void userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const now = new Date();
    const asOfDate = vietnamToday(now);
    const scopedDrawingId: string | null = input.drawingId ?? null;

    if (scopedDrawingId !== null) {
      const drawingExists = await ctx.trx
        .selectFrom('ludy_projects.project_drawings')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', scopedDrawingId)
        .executeTakeFirst();
      if (!drawingExists) {
        throw new DomainError(
          'PROJECT_DRAWING_NOT_FOUND',
          404,
          'Không tìm thấy bản vẽ này trong dự án',
        );
      }
    }

    const drawingScopeSql =
      scopedDrawingId !== null ? sql`d.id = ${scopedDrawingId}::uuid` : sql`TRUE`;

    const [
      { rows: statsRows },
      { rows: disciplineRows },
      { rows: rawDrawingsFetched },
      aiAccess,
      aiMeta,
    ] = await Promise.all([
      sql<{
        total_drawings: string;
        active_drawings: string;
        archived_drawings: string;
        with_current_ifc: string;
        missing_ifc: string;
        portal_visible_count: string;
        portal_visible_missing_ifc: string;
        pending_draft_revisions: string;
        pending_in_review_revisions: string;
        stale_pending_revisions: string;
        high_churn_drawings: string;
        scope_critical_drawings: string;
      }>`
        WITH curr_ifc AS (
          SELECT DISTINCT ON (r.drawing_id)
            r.drawing_id,
            r.id,
            r.created_at
          FROM ludy_projects.project_drawing_revisions r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
            AND r.is_current = TRUE
            AND r.status = 'approved_ifc'
          ORDER BY r.drawing_id, r.approved_at DESC NULLS LAST, r.created_at DESC, r.id DESC
        ),
        rev_agg AS (
          SELECT
            r.drawing_id,
            BOOL_OR(r.is_current AND r.status = 'approved_ifc') AS has_current_ifc,
            pg_catalog.count(*) FILTER (WHERE r.status = 'draft')::int AS draft_cnt,
            pg_catalog.count(*) FILTER (WHERE r.status = 'in_review')::int AS in_review_cnt,
            pg_catalog.count(*) FILTER (
              WHERE r.status IN ('draft', 'in_review')
                AND (r.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                  <= (${asOfDate}::date - ${PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS}::int)
            )::int AS stale_pending_cnt,
            pg_catalog.count(*) FILTER (
              WHERE r.status = 'in_review'
                AND (
                  ci.id IS NULL
                  OR (r.created_at, r.id) > (ci.created_at, ci.id)
                )
                AND (r.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                  <= (${asOfDate}::date - ${PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS}::int)
            )::int AS stale_in_review_after_ifc_cnt,
            pg_catalog.count(*) FILTER (WHERE r.status = 'superseded')::int AS superseded_cnt
          FROM ludy_projects.project_drawing_revisions r
          LEFT JOIN curr_ifc ci ON ci.drawing_id = r.drawing_id
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
          GROUP BY r.drawing_id
        )
        SELECT
          pg_catalog.count(*)::text AS total_drawings,
          pg_catalog.count(*) FILTER (WHERE d.status = 'active')::text AS active_drawings,
          pg_catalog.count(*) FILTER (WHERE d.status = 'archived')::text AS archived_drawings,
          pg_catalog.count(*) FILTER (
            WHERE d.status = 'active' AND COALESCE(ra.has_current_ifc, FALSE)
          )::text AS with_current_ifc,
          pg_catalog.count(*) FILTER (
            WHERE d.status = 'active' AND NOT COALESCE(ra.has_current_ifc, FALSE)
          )::text AS missing_ifc,
          pg_catalog.count(*) FILTER (
            WHERE d.status = 'active' AND d.portal_visible
          )::text AS portal_visible_count,
          pg_catalog.count(*) FILTER (
            WHERE d.status = 'active'
              AND d.portal_visible
              AND NOT COALESCE(ra.has_current_ifc, FALSE)
          )::text AS portal_visible_missing_ifc,
          COALESCE(SUM(CASE WHEN d.status = 'active' THEN COALESCE(ra.draft_cnt, 0) ELSE 0 END), 0)::text AS pending_draft_revisions,
          COALESCE(SUM(CASE WHEN d.status = 'active' THEN COALESCE(ra.in_review_cnt, 0) ELSE 0 END), 0)::text AS pending_in_review_revisions,
          COALESCE(SUM(CASE WHEN d.status = 'active' THEN COALESCE(ra.stale_pending_cnt, 0) ELSE 0 END), 0)::text AS stale_pending_revisions,
          pg_catalog.count(*) FILTER (
            WHERE d.status = 'active'
              AND COALESCE(ra.superseded_cnt, 0) >= ${PROJECT_DRAWING_ADVISOR_CHURN_SUPERSEDED_MIN}::int
          )::text AS high_churn_drawings,
          pg_catalog.count(*) FILTER (
            WHERE d.status = 'active'
              AND (
                (d.portal_visible AND NOT COALESCE(ra.has_current_ifc, FALSE))
                OR (NOT COALESCE(ra.has_current_ifc, FALSE) AND COALESCE(ra.in_review_cnt, 0) > 0)
                OR COALESCE(ra.stale_in_review_after_ifc_cnt, 0) > 0
              )
          )::text AS scope_critical_drawings
        FROM ludy_projects.project_drawings d
        LEFT JOIN rev_agg ra ON ra.drawing_id = d.id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.project_id = ${project.id}::uuid
          AND ${drawingScopeSql}`.execute(ctx.trx),
      sql<{
        discipline: ProjectDrawingDisciplineContract;
        active_drawings: string;
        with_current_ifc: string;
        missing_ifc: string;
        pending_revisions: string;
        portal_visible_missing_ifc: string;
      }>`
        WITH rev_agg AS (
          SELECT
            r.drawing_id,
            BOOL_OR(r.is_current AND r.status = 'approved_ifc') AS has_current_ifc,
            pg_catalog.count(*) FILTER (WHERE r.status IN ('draft', 'in_review'))::int AS pending_cnt
          FROM ludy_projects.project_drawing_revisions r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
          GROUP BY r.drawing_id
        )
        SELECT
          d.discipline::text AS discipline,
          pg_catalog.count(*)::text AS active_drawings,
          pg_catalog.count(*) FILTER (WHERE COALESCE(ra.has_current_ifc, FALSE))::text AS with_current_ifc,
          pg_catalog.count(*) FILTER (WHERE NOT COALESCE(ra.has_current_ifc, FALSE))::text AS missing_ifc,
          COALESCE(SUM(COALESCE(ra.pending_cnt, 0)), 0)::text AS pending_revisions,
          pg_catalog.count(*) FILTER (
            WHERE d.portal_visible AND NOT COALESCE(ra.has_current_ifc, FALSE)
          )::text AS portal_visible_missing_ifc
        FROM ludy_projects.project_drawings d
        LEFT JOIN rev_agg ra ON ra.drawing_id = d.id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.project_id = ${project.id}::uuid
          AND d.status = 'active'
          AND ${drawingScopeSql}
        GROUP BY d.discipline
        ORDER BY d.discipline ASC`.execute(ctx.trx),
      // Strictly omit storage_key, sha256, review_note, and description from SQL projection.
      sql<RawDrawingAdvisorRow>`
        WITH rev_agg AS (
          SELECT
            r.drawing_id,
            pg_catalog.count(*)::int AS revision_count,
            pg_catalog.count(*) FILTER (WHERE r.status = 'superseded')::int AS superseded_count,
            pg_catalog.count(*) FILTER (WHERE r.status = 'draft')::int AS pending_draft_count,
            pg_catalog.count(*) FILTER (WHERE r.status = 'in_review')::int AS pending_in_review_count,
            pg_catalog.count(*) FILTER (
              WHERE r.status IN ('draft', 'in_review')
                AND (r.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                  <= (${asOfDate}::date - ${PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS}::int)
            )::int AS stale_pending_count,
            MIN(r.created_at) FILTER (WHERE r.status IN ('draft', 'in_review')) AS oldest_pending_created_at
          FROM ludy_projects.project_drawing_revisions r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
          GROUP BY r.drawing_id
        ),
        curr_ifc AS (
          SELECT DISTINCT ON (r.drawing_id)
            r.drawing_id,
            r.id,
            r.revision_code,
            r.created_at,
            r.approved_at,
            r.approved_by
          FROM ludy_projects.project_drawing_revisions r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
            AND r.is_current = TRUE
            AND r.status = 'approved_ifc'
          ORDER BY r.drawing_id, r.approved_at DESC NULLS LAST, r.created_at DESC, r.id DESC
        ),
        pending_vs_ifc AS (
          SELECT
            r.drawing_id,
            pg_catalog.count(*) FILTER (
              WHERE r.status = 'in_review'
                AND (
                  ci.id IS NULL
                  OR (r.created_at, r.id) > (ci.created_at, ci.id)
                )
            )::int AS in_review_after_ifc_count,
            pg_catalog.count(*) FILTER (
              WHERE r.status = 'in_review'
                AND ci.id IS NOT NULL
                AND (r.created_at, r.id) <= (ci.created_at, ci.id)
            )::int AS in_review_before_ifc_count,
            pg_catalog.count(*) FILTER (
              WHERE r.status = 'in_review'
                AND (
                  ci.id IS NULL
                  OR (r.created_at, r.id) > (ci.created_at, ci.id)
                )
                AND (r.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                  <= (${asOfDate}::date - ${PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS}::int)
            )::int AS stale_in_review_after_ifc_count
          FROM ludy_projects.project_drawing_revisions r
          LEFT JOIN curr_ifc ci ON ci.drawing_id = r.drawing_id
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
          GROUP BY r.drawing_id
        ),
        latest_rev AS (
          SELECT DISTINCT ON (r.drawing_id)
            r.drawing_id,
            r.id,
            r.revision_code,
            r.status,
            r.created_at,
            r.created_by,
            r.change_summary
          FROM ludy_projects.project_drawing_revisions r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
          ORDER BY r.drawing_id, r.created_at DESC, r.id DESC
        ),
        oldest_in_review AS (
          SELECT DISTINCT ON (r.drawing_id)
            r.drawing_id,
            r.id,
            r.revision_code,
            r.created_at
          FROM ludy_projects.project_drawing_revisions r
          LEFT JOIN curr_ifc ci ON ci.drawing_id = r.drawing_id
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
            AND r.status = 'in_review'
          ORDER BY
            r.drawing_id,
            CASE
              WHEN ci.id IS NULL OR (r.created_at, r.id) > (ci.created_at, ci.id) THEN 0
              ELSE 1
            END ASC,
            r.created_at ASC,
            r.id ASC
        ),
        oldest_draft AS (
          SELECT DISTINCT ON (r.drawing_id)
            r.drawing_id,
            r.id,
            r.revision_code,
            r.created_at
          FROM ludy_projects.project_drawing_revisions r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.project_id = ${project.id}::uuid
            AND r.status = 'draft'
          ORDER BY r.drawing_id, r.created_at ASC, r.id ASC
        )
        SELECT
          d.id::text AS id,
          d.drawing_number,
          d.title,
          d.discipline::text AS discipline,
          d.status::text AS status,
          d.portal_visible,
          d.created_by::text AS created_by,
          d.updated_at,
          COALESCE(ra.revision_count, 0)::int AS revision_count,
          COALESCE(ra.superseded_count, 0)::int AS superseded_count,
          COALESCE(ra.pending_draft_count, 0)::int AS pending_draft_count,
          COALESCE(ra.pending_in_review_count, 0)::int AS pending_in_review_count,
          COALESCE(ra.stale_pending_count, 0)::int AS stale_pending_count,
          ra.oldest_pending_created_at,
          oir.id::text AS oldest_in_review_id,
          oir.revision_code AS oldest_in_review_code,
          oir.created_at AS oldest_in_review_created_at,
          od.id::text AS oldest_draft_id,
          od.revision_code AS oldest_draft_code,
          od.created_at AS oldest_draft_created_at,
          COALESCE(pvi.in_review_after_ifc_count, 0)::int AS in_review_after_ifc_count,
          COALESCE(pvi.in_review_before_ifc_count, 0)::int AS in_review_before_ifc_count,
          ci.revision_code AS current_ifc_code,
          ci.approved_at AS current_ifc_approved_at,
          ci.approved_by::text AS current_ifc_approved_by,
          lr.id::text AS latest_revision_id,
          lr.revision_code AS latest_revision_code,
          lr.status::text AS latest_revision_status,
          lr.created_at AS latest_revision_created_at,
          lr.created_by::text AS latest_revision_created_by,
          lr.change_summary AS latest_change_summary
        FROM ludy_projects.project_drawings d
        LEFT JOIN rev_agg ra ON ra.drawing_id = d.id
        LEFT JOIN curr_ifc ci ON ci.drawing_id = d.id
        LEFT JOIN pending_vs_ifc pvi ON pvi.drawing_id = d.id
        LEFT JOIN latest_rev lr ON lr.drawing_id = d.id
        LEFT JOIN oldest_in_review oir ON oir.drawing_id = d.id
        LEFT JOIN oldest_draft od ON od.drawing_id = d.id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.project_id = ${project.id}::uuid
          AND (d.status = 'active' OR ${scopedDrawingId !== null ? sql`TRUE` : sql`FALSE`})
          AND ${drawingScopeSql}
        ORDER BY
          CASE
            WHEN d.status = 'active' AND d.portal_visible AND ci.revision_code IS NULL THEN 0
            WHEN d.status = 'active' AND ci.revision_code IS NULL AND COALESCE(ra.pending_in_review_count, 0) > 0 THEN 1
            WHEN d.status = 'active' AND COALESCE(pvi.stale_in_review_after_ifc_count, 0) > 0 THEN 2
            WHEN d.status = 'active' AND ci.revision_code IS NULL THEN 3
            WHEN d.status = 'active' AND COALESCE(ra.stale_pending_count, 0) > 0 THEN 4
            WHEN d.status = 'active' AND COALESCE(ra.pending_in_review_count, 0) > 0 THEN 5
            WHEN d.status = 'active' AND COALESCE(ra.pending_draft_count, 0) > 0 THEN 6
            WHEN d.status = 'active' AND COALESCE(ra.superseded_count, 0) >= ${PROJECT_DRAWING_ADVISOR_CHURN_SUPERSEDED_MIN}::int THEN 7
            ELSE 8
          END ASC,
          d.drawing_number ASC,
          d.id ASC
        LIMIT ${PROJECT_DRAWING_ADVISOR_SCAN_MAX + 1}`.execute(ctx.trx),
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const drawingsTruncated = rawDrawingsFetched.length > PROJECT_DRAWING_ADVISOR_SCAN_MAX;
    const rawDrawingRows = drawingsTruncated
      ? rawDrawingsFetched.slice(0, PROJECT_DRAWING_ADVISOR_SCAN_MAX)
      : rawDrawingsFetched;

    // Collect member names & emails for dynamic PII redaction across drawing titles/change summaries.
    const userIdsForRedaction = [
      ...new Set(
        [
          project.owner_user_id,
          ...rawDrawingRows.flatMap((r) =>
            [r.created_by, r.current_ifc_approved_by, r.latest_revision_created_by].filter(
              (id): id is string => Boolean(id),
            ),
          ),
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

    const cleanProjectName =
      stripDrawingAdvisorPii(project.name, 160, dynamicRedactTokens) || 'Project';
    const displayProjectName = sliceUtf16Safe(
      project.name.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Project',
      200,
    );

    const pendingMetaByDrawing = new Map<
      string,
      {
        oldestInReviewId: string | null;
        oldestInReviewCode: string | null;
        oldestInReviewAgeDays: number;
        oldestDraftId: string | null;
        oldestDraftCode: string | null;
        oldestDraftAgeDays: number;
      }
    >();

    const drawings: ProjectDrawingAdvisorDrawingSource[] = rawDrawingRows.map((row) => {
      const oldestPendingDate = row.oldest_pending_created_at
        ? toVietnamDateIso(row.oldest_pending_created_at)
        : null;
      const oldestPendingAgeDays = oldestPendingDate ? diffIsoDays(oldestPendingDate, asOfDate) : 0;
      const oldestInReviewDate = row.oldest_in_review_created_at
        ? toVietnamDateIso(row.oldest_in_review_created_at)
        : null;
      const oldestDraftDate = row.oldest_draft_created_at
        ? toVietnamDateIso(row.oldest_draft_created_at)
        : null;
      const oldestInReviewAgeDays = oldestInReviewDate
        ? diffIsoDays(oldestInReviewDate, asOfDate)
        : 0;
      const oldestDraftAgeDays = oldestDraftDate ? diffIsoDays(oldestDraftDate, asOfDate) : 0;
      pendingMetaByDrawing.set(row.id, {
        oldestInReviewId: row.oldest_in_review_id ?? null,
        oldestInReviewCode: row.oldest_in_review_code ?? null,
        oldestInReviewAgeDays,
        oldestDraftId: row.oldest_draft_id ?? null,
        oldestDraftCode: row.oldest_draft_code ?? null,
        oldestDraftAgeDays,
      });
      return {
        id: row.id,
        drawingNumber: row.drawing_number,
        title:
          stripDrawingAdvisorPii(row.title, 140, dynamicRedactTokens) || row.drawing_number,
        discipline: row.discipline,
        status: row.status,
        portalVisible: Boolean(row.portal_visible),
        revisionCount: Number(row.revision_count ?? 0),
        supersededCount: Number(row.superseded_count ?? 0),
        pendingDraftCount: Number(row.pending_draft_count ?? 0),
        pendingInReviewCount: Number(row.pending_in_review_count ?? 0),
        stalePendingCount: Number(row.stale_pending_count ?? 0),
        oldestPendingAgeDays,
        oldestInReviewAgeDays,
        oldestDraftAgeDays,
        inReviewAfterIfcCount: Number(row.in_review_after_ifc_count ?? 0),
        inReviewBeforeIfcCount: Number(row.in_review_before_ifc_count ?? 0),
        currentIfcCode: row.current_ifc_code ?? null,
        currentIfcApprovedDate: row.current_ifc_approved_at
          ? toVietnamDateIso(row.current_ifc_approved_at)
          : null,
        latestRevisionId: row.latest_revision_id ?? null,
        latestRevisionCode: row.latest_revision_code ?? null,
        latestRevisionStatus: row.latest_revision_status ?? null,
        latestRevisionDate: row.latest_revision_created_at
          ? toVietnamDateIso(row.latest_revision_created_at)
          : null,
        latestChangeSummary: stripDrawingAdvisorPii(
          row.latest_change_summary,
          120,
          dynamicRedactTokens,
        ),
      };
    });

    const disciplineCoverage: ProjectDrawingAdvisorDisciplineCoverage[] = disciplineRows.map(
      (r) => ({
        discipline: r.discipline,
        activeDrawings: Number(r.active_drawings ?? 0),
        withCurrentIfc: Number(r.with_current_ifc ?? 0),
        missingIfc: Number(r.missing_ifc ?? 0),
        pendingRevisions: Number(r.pending_revisions ?? 0),
        portalVisibleMissingIfc: Number(r.portal_visible_missing_ifc ?? 0),
      }),
    );

    // -------------------------------------------------------------------------
    // Deterministic Drawing Revision Readiness & Outdated/Unapproved IFC Engine
    // -------------------------------------------------------------------------
    const rawFindings: Array<Omit<ProjectDrawingAdvisorFinding, 'id'>> = [];

    const pushFinding = (item: Omit<ProjectDrawingAdvisorFinding, 'id'>) => {
      rawFindings.push(item);
    };

    for (const d of drawings) {
      if (d.status !== 'active') continue;
      const hasCurrentIfc = d.currentIfcCode !== null;

      if (d.portalVisible && !hasCurrentIfc) {
        pushFinding({
          severity: 'critical',
          category: 'portal_visible_missing_ifc',
          drawingId: d.id,
          drawingNumber: d.drawingNumber,
          revisionId: d.latestRevisionId,
          revisionCode: d.latestRevisionCode,
          discipline: d.discipline,
          title: sliceUtf16Safe(
            locale === 'en'
              ? `${d.drawingNumber}: portal-visible with no approved IFC`
              : `${d.drawingNumber}: bật cổng khách hàng nhưng chưa có IFC`,
            200,
          ),
          detail: sliceUtf16Safe(
            locale === 'en'
              ? `${d.drawingNumber} (${d.title}) has client portal visibility enabled, but the portal only publishes current approved IFC sheets. Approve an IFC revision or pause portal sharing manually.`
              : `${d.drawingNumber} (${d.title}) đang bật chia sẻ cổng khách hàng, nhưng cổng khách hàng chỉ hiển thị phiên bản IFC đã duyệt. Hãy duyệt IFC hoặc tạm tắt chia sẻ thủ công.`,
            500,
          ),
        });
      }

      if (!hasCurrentIfc) {
        const isCritical = d.portalVisible || d.pendingInReviewCount > 0;
        pushFinding({
          severity: isCritical ? 'critical' : 'warn',
          category: 'missing_ifc',
          drawingId: d.id,
          drawingNumber: d.drawingNumber,
          revisionId: d.latestRevisionId,
          revisionCode: d.latestRevisionCode,
          discipline: d.discipline,
          title: sliceUtf16Safe(
            locale === 'en'
              ? `${d.drawingNumber}: active drawing missing current IFC`
              : `${d.drawingNumber}: bản vẽ đang hoạt động thiếu IFC hiện hành`,
            200,
          ),
          detail: sliceUtf16Safe(
            locale === 'en'
              ? `${d.drawingNumber} (${d.title}) has ${d.revisionCount} uploaded revision(s) and no current approved IFC sheet for construction.`
              : `${d.drawingNumber} (${d.title}) hiện có ${d.revisionCount} phiên bản đã tải lên nhưng chưa có bản IFC hiện hành để thi công.`,
            500,
          ),
        });
      }

      if (d.pendingInReviewCount > 0) {
        const pendingMeta = pendingMetaByDrawing.get(d.id);
        const inReviewAgeDays = pendingMeta?.oldestInReviewAgeDays ?? 0;
        const isStale = inReviewAgeDays >= PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS;
        const allPredateCurrentIfc = hasCurrentIfc && d.inReviewAfterIfcCount === 0;
        const hasMixedRelativeToIfc =
          hasCurrentIfc && d.inReviewAfterIfcCount > 0 && d.inReviewBeforeIfcCount > 0;
        const findingTitle = allPredateCurrentIfc
          ? locale === 'en'
            ? `${d.drawingNumber}: ${d.pendingInReviewCount} outdated in-review revision(s) predate IFC ${d.currentIfcCode}${isStale ? ` (${inReviewAgeDays}d)` : ''}`
            : `${d.drawingNumber}: ${d.pendingInReviewCount} phiên bản chờ duyệt cũ hơn IFC ${d.currentIfcCode}${isStale ? ` (${inReviewAgeDays} ngày)` : ''}`
          : locale === 'en'
            ? `${d.drawingNumber}: ${d.pendingInReviewCount} revision(s) awaiting IFC review${isStale ? ` (${inReviewAgeDays}d)` : ''}`
            : `${d.drawingNumber}: ${d.pendingInReviewCount} phiên bản chờ duyệt IFC${isStale ? ` (${inReviewAgeDays} ngày)` : ''}`;
        const findingDetail = allPredateCurrentIfc
          ? locale === 'en'
            ? `${d.drawingNumber} (${d.title}) has ${d.pendingInReviewCount} in-review revision(s) created before current IFC ${d.currentIfcCode}. Do not approve an outdated sheet; supersede or remove obsolete review revisions.`
            : `${d.drawingNumber} (${d.title}) có ${d.pendingInReviewCount} phiên bản chờ duyệt được tạo trước bản IFC hiện hành ${d.currentIfcCode}. Không duyệt ngược bản cũ; hãy đánh dấu thay thế hoặc gỡ bỏ phiên bản chờ duyệt đã lỗi thời.`
          : hasMixedRelativeToIfc
            ? locale === 'en'
              ? `${d.drawingNumber} (${d.title}) has ${d.inReviewAfterIfcCount} in-review revision(s) newer than current IFC ${d.currentIfcCode} and ${d.inReviewBeforeIfcCount} older revision(s) predating it. Review only newer changes for IFC approval and supersede obsolete ones.`
              : `${d.drawingNumber} (${d.title}) có ${d.inReviewAfterIfcCount} phiên bản chờ duyệt mới hơn IFC hiện hành ${d.currentIfcCode} và ${d.inReviewBeforeIfcCount} bản cũ hơn. Chỉ xem xét duyệt bản mới hơn và đánh dấu thay thế bản cũ.`
            : locale === 'en'
              ? `${d.drawingNumber} (${d.title}) has ${d.pendingInReviewCount} in-review revision(s)${d.currentIfcCode ? ` ahead of current IFC ${d.currentIfcCode}` : ''}. Review changes before approving IFC.`
              : `${d.drawingNumber} (${d.title}) có ${d.pendingInReviewCount} phiên bản đang chờ duyệt${d.currentIfcCode ? ` mới hơn bản IFC hiện hành ${d.currentIfcCode}` : ''}. Hãy kiểm tra thay đổi trước khi duyệt IFC.`;
        pushFinding({
          severity: allPredateCurrentIfc ? 'warn' : isStale ? 'critical' : 'warn',
          category: 'pending_review_revision',
          drawingId: d.id,
          drawingNumber: d.drawingNumber,
          revisionId: pendingMeta?.oldestInReviewId ?? d.latestRevisionId,
          revisionCode: pendingMeta?.oldestInReviewCode ?? d.latestRevisionCode,
          discipline: d.discipline,
          title: sliceUtf16Safe(findingTitle, 200),
          detail: sliceUtf16Safe(findingDetail, 500),
        });
      }

      if (d.pendingDraftCount > 0) {
        const pendingMeta = pendingMetaByDrawing.get(d.id);
        const draftAgeDays = pendingMeta?.oldestDraftAgeDays ?? 0;
        const isStaleOrNewer =
          draftAgeDays >= PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS || !hasCurrentIfc;
        pushFinding({
          severity: isStaleOrNewer ? 'warn' : 'info',
          category: 'stale_draft_revision',
          drawingId: d.id,
          drawingNumber: d.drawingNumber,
          revisionId: pendingMeta?.oldestDraftId ?? d.latestRevisionId,
          revisionCode: pendingMeta?.oldestDraftCode ?? d.latestRevisionCode,
          discipline: d.discipline,
          title: sliceUtf16Safe(
            locale === 'en'
              ? `${d.drawingNumber}: ${d.pendingDraftCount} draft revision(s) not yet submitted`
              : `${d.drawingNumber}: ${d.pendingDraftCount} bản nháp chưa chuyển duyệt`,
            200,
          ),
          detail: sliceUtf16Safe(
            locale === 'en'
              ? `${d.drawingNumber} (${d.title}) still has ${d.pendingDraftCount} draft revision(s)${draftAgeDays > 0 ? ` (oldest ${draftAgeDays} day(s))` : ''}. Confirm whether to review or remove.`
              : `${d.drawingNumber} (${d.title}) vẫn còn ${d.pendingDraftCount} bản nháp${draftAgeDays > 0 ? ` (lâu nhất ${draftAgeDays} ngày)` : ''}. Cần xác nhận để chuyển duyệt hoặc dọn bỏ.`,
            500,
          ),
        });
      }

      if (d.supersededCount >= PROJECT_DRAWING_ADVISOR_CHURN_SUPERSEDED_MIN) {
        pushFinding({
          severity: 'warn',
          category: 'high_revision_churn',
          drawingId: d.id,
          drawingNumber: d.drawingNumber,
          revisionId: d.latestRevisionId,
          revisionCode: d.currentIfcCode ?? d.latestRevisionCode,
          discipline: d.discipline,
          title: sliceUtf16Safe(
            locale === 'en'
              ? `${d.drawingNumber}: high revision churn (${d.supersededCount} superseded)`
              : `${d.drawingNumber}: thay đổi nhiều lần (${d.supersededCount} bản bị thay thế)`,
            200,
          ),
          detail: sliceUtf16Safe(
            locale === 'en'
              ? `${d.drawingNumber} (${d.title}) has ${d.supersededCount} superseded revisions across ${d.revisionCount} total revisions. Confirm site crews only print ${d.currentIfcCode ?? 'an approved IFC sheet'}.`
              : `${d.drawingNumber} (${d.title}) đã có ${d.supersededCount} phiên bản bị thay thế trên tổng số ${d.revisionCount} phiên bản. Hãy xác nhận công trường chỉ dùng đúng ${d.currentIfcCode ?? 'bản IFC đã duyệt'}.`,
            500,
          ),
        });
      }
    }

    if (scopedDrawingId === null) {
      for (const cov of disciplineCoverage) {
        if (cov.activeDrawings > 0 && cov.missingIfc > 0) {
          const discLabel = disciplineDisplayName(cov.discipline, locale);
          pushFinding({
            severity: cov.portalVisibleMissingIfc > 0 ? 'warn' : 'info',
            category: 'discipline_incomplete_ifc',
            drawingId: null,
            drawingNumber: null,
            revisionId: null,
            revisionCode: null,
            discipline: cov.discipline,
            title: sliceUtf16Safe(
              locale === 'en'
                ? `${discLabel} discipline: ${cov.withCurrentIfc}/${cov.activeDrawings} drawings have current IFC`
                : `Bộ môn ${discLabel}: ${cov.withCurrentIfc}/${cov.activeDrawings} bản vẽ có IFC hiện hành`,
              200,
            ),
            detail: sliceUtf16Safe(
              locale === 'en'
                ? `${cov.missingIfc} active drawing(s) in ${discLabel} still lack an approved IFC revision (${cov.pendingRevisions} pending revision(s)).`
                : `Còn ${cov.missingIfc} bản vẽ đang hoạt động thuộc bộ môn ${discLabel} chưa có IFC hiện hành (${cov.pendingRevisions} phiên bản đang chờ).`,
              500,
            ),
          });
        }
      }
    }

    rawFindings.sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        (a.drawingNumber ?? 'zzz').localeCompare(b.drawingNumber ?? 'zzz'),
    );

    const findingsTruncated = rawFindings.length > PROJECT_DRAWING_ADVISOR_FINDINGS_MAX;
    let criticalCount = 0;
    let warnCount = 0;
    let infoCount = 0;
    for (const f of rawFindings) {
      if (f.severity === 'critical') criticalCount += 1;
      else if (f.severity === 'warn') warnCount += 1;
      else infoCount += 1;
    }

    const deterministicFindings: ProjectDrawingAdvisorFinding[] = rawFindings
      .slice(0, PROJECT_DRAWING_ADVISOR_FINDINGS_MAX)
      .map((item, idx) => ({
        id: `finding-${idx + 1}`,
        ...item,
      }));

    const verifiedCategories = [...new Set(rawFindings.map((f) => f.category))];

    const st = statsRows[0];
    const disciplinesTotal = disciplineCoverage.length;
    const disciplinesFullyReady = disciplineCoverage.filter(
      (c) => c.activeDrawings > 0 && c.missingIfc === 0,
    ).length;

    const stats: ProjectDrawingAdvisorStats = {
      totalDrawings: Number(st?.total_drawings ?? 0),
      activeDrawings: Number(st?.active_drawings ?? 0),
      archivedDrawings: Number(st?.archived_drawings ?? 0),
      withCurrentIfc: Number(st?.with_current_ifc ?? 0),
      missingIfc: Number(st?.missing_ifc ?? 0),
      portalVisibleCount: Number(st?.portal_visible_count ?? 0),
      portalVisibleMissingIfc: Number(st?.portal_visible_missing_ifc ?? 0),
      pendingDraftRevisions: Number(st?.pending_draft_revisions ?? 0),
      pendingInReviewRevisions: Number(st?.pending_in_review_revisions ?? 0),
      stalePendingRevisions: Number(st?.stale_pending_revisions ?? 0),
      highChurnDrawings: Number(st?.high_churn_drawings ?? 0),
      disciplinesTotal,
      disciplinesFullyReady,
      criticalCount,
      warnCount,
      infoCount,
    };

    const scopeCriticalDrawings = Number(st?.scope_critical_drawings ?? 0);
    const verdict: ProjectDrawingAdvisorVerdict =
      stats.activeDrawings === 0
        ? 'attention'
        : stats.portalVisibleMissingIfc > 0 || scopeCriticalDrawings > 0 || criticalCount > 0
          ? 'critical'
          : stats.missingIfc > 0 ||
              stats.pendingInReviewRevisions > 0 ||
              stats.pendingDraftRevisions > 0 ||
              stats.highChurnDrawings > 0 ||
              warnCount > 0
            ? 'attention'
            : 'ready';

    const deterministicSummary = buildDeterministicSummary({ locale, verdict, stats });
    const deterministicHighlights = buildDeterministicHighlights({
      locale,
      stats,
      drawingsTruncated,
      findingsTruncated,
    });
    const deterministicChecklistDraft = buildDeterministicChecklistDraft({
      locale,
      projectName: cleanProjectName,
      asOfDate,
      stats,
      findings: deterministicFindings,
    });
    const deterministicRecommendations = buildDeterministicRecommendations({
      locale,
      drawings,
      findings: deterministicFindings,
    });

    // Archived projects or empty active scopes remain readable with 100% deterministic output without burning org AI budget.
    const aiAllowed =
      project.status !== 'archived' && stats.activeDrawings > 0 && aiAccess.reason !== 'forbidden';

    return {
      projectId: project.id,
      projectName: cleanProjectName,
      displayProjectName,
      drawingId: scopedDrawingId,
      asOfDate,
      locale,
      verdict,
      drawings,
      stats,
      disciplineCoverage,
      verifiedCategories,
      deterministicSummary,
      deterministicHighlights,
      deterministicFindings,
      deterministicChecklistDraft,
      deterministicRecommendations,
      aiAllowed,
      aiStopped: aiAccess.reason === 'paused' || aiMeta.aiStopped,
      aiBudgetSpent: aiAccess.reason === 'budget' || aiMeta.aiBudgetSpent,
    };
  },
});

export const projectDrawingAdvisorQueries = [
  projectDrawingAdvisorSource,
] as unknown as QueryDef<unknown, unknown>[];
