// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 3 (#12367): Read-only caller-RLS source query, deterministic
// Weekly Field Progress Report & Blocker Escalation engine, and atomic human-approved
// proposal-to-task command for @Vy (gm) Daily Site Log Advisor.
// Writer/manager RBAC (access: WRITERS, caller RLS + project_visibility; archived projects
// allow read-only advisor digest while applyProposal rejects archived projects), bounded scans
// (up to 30 logs, up to 50 open tasks), PII scrubbing before LLM handoff, and strict
// client-safe update draft isolation (NEVER reading internal-only blockers or safetyNotes).
import {
  PROJECT_SITE_LOG_ADVISOR_HIGHLIGHTS_MAX,
  PROJECT_SITE_LOG_ADVISOR_LINKED_TASKS_SCAN_MAX,
  PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX,
  PROJECT_SITE_LOG_ADVISOR_LOGS_SCAN_MAX,
  PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX,
  zProjectSiteLogAdvisorInput,
  zProjectSiteLogApplyProposalInput,
  type ProjectSiteLogAdvisorFlagCode,
  type ProjectSiteLogAdvisorPriority,
  type ProjectSiteLogAdvisorProposalKind,
  type ProjectSiteLogAdvisorStats,
  type ProjectSiteLogAdvisorTaskProposal,
  type ProjectSiteLogAdvisorWindowDays,
  type ProjectSiteLogApplyProposalResult,
  type ProjectSiteLogPhotoKind,
  type ProjectSiteLogStatus,
  type ProjectSiteLogWeather,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { toDateString } from './expenses.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { WRITERS, assertNotArchived, loadProject, userOf } from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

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

export function stripSiteLogAdvisorPii(
  raw: string | null | undefined,
  maxLen: number,
  extraRedactTokens?: readonly string[],
): string {
  if (!raw) return '';
  let text = raw
    .normalize('NFC')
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

function vietnamTodayIso(): string {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return `${String(now.getUTCFullYear()).padStart(4, '0')}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [yRaw, mRaw, dRaw] = isoDate.split('-');
  const dt = new Date(Date.UTC(Number(yRaw), Number(mRaw) - 1, Number(dRaw) + deltaDays));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export interface ProjectSiteLogAdvisorLogSource {
  id: string;
  logDate: string;
  title: string;
  summary: string;
  weather: ProjectSiteLogWeather;
  crewCount: number;
  workCompleted: string;
  blockers: string;
  safetyNotes: string;
  status: ProjectSiteLogStatus;
  portalVisible: boolean;
  photoCount: number;
  portalVisiblePhotoCount: number;
  beforePhotoCount: number;
  afterPhotoCount: number;
}

export interface ProjectSiteLogAdvisorOpenTaskSource {
  id: string;
  title: string;
  status: string;
  priority: string;
}

export interface ProjectSiteLogAdvisorSource {
  projectId: string;
  projectName: string;
  // Server-only unredacted project name for UI display, strictly outside LLM prompt.
  displayProjectName: string;
  asOfDate: string;
  windowDays: ProjectSiteLogAdvisorWindowDays;
  fromDate: string;
  toDate: string;
  locale: 'vi' | 'en';
  logs: ProjectSiteLogAdvisorLogSource[];
  openTasks: ProjectSiteLogAdvisorOpenTaskSource[];
  stats: ProjectSiteLogAdvisorStats;
  verifiedFlagCodes: ProjectSiteLogAdvisorFlagCode[];
  deterministicSummary: string;
  deterministicHighlights: string[];
  deterministicWorkCompletedSummary: string;
  deterministicWeatherCrewImpact: string;
  deterministicPhotoEvidenceSummary: string;
  deterministicClientUpdateDraft: string;
  deterministicTaskProposals: ProjectSiteLogAdvisorTaskProposal[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawSiteLogAdvisorRow {
  id: string;
  log_date: Date | string;
  title: string;
  summary: string;
  weather: ProjectSiteLogWeather;
  crew_count: number;
  work_completed: string;
  blockers: string;
  safety_notes: string;
  status: ProjectSiteLogStatus;
  portal_visible: boolean;
  created_by: string;
}

interface RawSiteLogPhotoCountsRow {
  site_log_id: string;
  photo_kind: ProjectSiteLogPhotoKind;
  portal_visible: boolean;
}

interface RawOpenTaskRow {
  id: string;
  title: string;
  status: string;
  priority: string;
}

function weatherLabel(weather: ProjectSiteLogWeather, locale: 'vi' | 'en'): string {
  if (locale === 'en') {
    switch (weather) {
      case 'sunny':
        return 'sunny';
      case 'cloudy':
        return 'cloudy';
      case 'rainy':
        return 'rainy';
      case 'stormy':
        return 'stormy';
      case 'other':
        return 'mixed';
    }
  }
  switch (weather) {
    case 'sunny':
      return 'nắng';
    case 'cloudy':
      return 'nhiều mây';
    case 'rainy':
      return 'mưa';
    case 'stormy':
      return 'mưa bão';
    case 'other':
      return 'khác';
  }
}

function buildDeterministicSummary(args: {
  locale: 'vi' | 'en';
  windowDays: ProjectSiteLogAdvisorWindowDays;
  fromDate: string;
  toDate: string;
  stats: ProjectSiteLogAdvisorStats;
}): string {
  const { locale, windowDays, fromDate, toDate, stats } = args;
  if (stats.logCount === 0) {
    return locale === 'en'
      ? `No daily site logs were recorded in the last ${windowDays} days (${fromDate} to ${toDate}).`
      : `Không có nhật ký công trường nào được ghi nhận trong ${windowDays} ngày gần nhất (${fromDate} đến ${toDate}).`;
  }
  const alerts: string[] = [];
  if (stats.safetyLogCount > 0) {
    alerts.push(
      locale === 'en'
        ? `${stats.safetyLogCount} safety note log(s)`
        : `${stats.safetyLogCount} nhật ký có ghi chú an toàn`,
    );
  }
  if (stats.blockerLogCount > 0) {
    alerts.push(
      locale === 'en'
        ? `${stats.blockerLogCount} blocker log(s)`
        : `${stats.blockerLogCount} nhật ký có vướng mắc`,
    );
  }
  if (stats.severeWeatherDays > 0) {
    alerts.push(
      locale === 'en'
        ? `${stats.severeWeatherDays} rainy/stormy day(s)`
        : `${stats.severeWeatherDays} ngày mưa/bão`,
    );
  }
  const alertSuffix =
    alerts.length > 0
      ? locale === 'en'
        ? ` Attention needed: ${alerts.join(', ')}.`
        : ` Cần lưu ý: ${alerts.join(', ')}.`
      : locale === 'en'
        ? ' No blockers or safety notes reported.'
        : ' Không ghi nhận vướng mắc hay cảnh báo an toàn.';

  return sliceUtf16Safe(
    locale === 'en'
      ? `Synthesized ${stats.logCount} site log(s) (${stats.publishedCount} published, ${stats.portalVisibleCount} client-portal visible) over the last ${windowDays} days with ${stats.totalCrewManDays} crew man-days and ${stats.photoCount} photo(s).${alertSuffix}`
      : `Đã tổng hợp ${stats.logCount} nhật ký công trường (${stats.publishedCount} đã phát hành, ${stats.portalVisibleCount} hiển thị cổng khách hàng) trong ${windowDays} ngày gần nhất với ${stats.totalCrewManDays} lượt nhân công và ${stats.photoCount} ảnh hiện trường.${alertSuffix}`,
    600,
  );
}

function buildDeterministicWorkCompletedSummary(args: {
  locale: 'vi' | 'en';
  logs: readonly ProjectSiteLogAdvisorLogSource[];
}): string {
  const { locale, logs } = args;
  if (logs.length === 0) {
    return locale === 'en'
      ? 'No field work entries were logged during this period.'
      : 'Chưa có hạng mục thi công nào được ghi nhận trong kỳ này.';
  }
  const chronological = [...logs].sort((a, b) => a.logDate.localeCompare(b.logDate));
  const items: string[] = [];
  for (const log of chronological.slice(-5)) {
    const workSnippet = sliceUtf16Safe(log.workCompleted || log.summary || log.title, 130);
    items.push(`${log.logDate}: ${workSnippet}`);
  }
  return sliceUtf16Safe(
    locale === 'en'
      ? `Key completed field work across ${logs.length} log(s): ${items.join('; ')}.`
      : `Hạng mục thi công chính trên ${logs.length} nhật ký: ${items.join('; ')}.`,
    800,
  );
}

function buildDeterministicWeatherCrewImpact(args: {
  locale: 'vi' | 'en';
  stats: ProjectSiteLogAdvisorStats;
  logs: readonly ProjectSiteLogAdvisorLogSource[];
}): string {
  const { locale, stats, logs } = args;
  if (stats.logCount === 0) {
    return locale === 'en'
      ? 'No crew attendance or weather observations recorded in this window.'
      : 'Chưa ghi nhận dữ liệu nhân công hoặc thời tiết trong khoảng thời gian này.';
  }
  const counts = new Map<ProjectSiteLogWeather, number>();
  for (const log of logs) {
    counts.set(log.weather, (counts.get(log.weather) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()]
    .map(([w, c]) => `${c} ${weatherLabel(w, locale)}`)
    .join(', ');
  return sliceUtf16Safe(
    locale === 'en'
      ? `Total ${stats.totalCrewManDays} crew man-days (average ${stats.avgCrewCount}/day). Weather breakdown: ${breakdown} (${stats.severeWeatherDays} rainy/stormy day(s)).`
      : `Tổng ${stats.totalCrewManDays} lượt nhân công (trung bình ${stats.avgCrewCount} người/ngày). Thời tiết: ${breakdown} (${stats.severeWeatherDays} ngày mưa/bão).`,
    400,
  );
}

function buildDeterministicPhotoEvidenceSummary(args: {
  locale: 'vi' | 'en';
  stats: ProjectSiteLogAdvisorStats;
}): string {
  const { locale, stats } = args;
  if (stats.photoCount === 0) {
    return locale === 'en'
      ? '0 site photos attached in this window. Add before/after progress photos to strengthen field verification.'
      : 'Chưa có ảnh hiện trường nào trong khoảng thời gian này. Nên bổ sung ảnh trước/sau thi công để tăng bằng chứng tiến độ.';
  }
  return sliceUtf16Safe(
    locale === 'en'
      ? `${stats.photoCount} site photo(s) captured (${stats.beforePhotoCount} before, ${stats.afterPhotoCount} after); ${stats.portalVisiblePhotoCount} photo(s) marked client-portal visible.`
      : `Đã lưu ${stats.photoCount} ảnh hiện trường (${stats.beforePhotoCount} ảnh trước thi công, ${stats.afterPhotoCount} ảnh sau thi công), trong đó ${stats.portalVisiblePhotoCount} ảnh hiển thị trên cổng khách hàng.`,
    400,
  );
}

/**
 * STRICT CLIENT-SAFE DRAFT BUILDER:
 * Uses ONLY `logDate`, `title`, `summary`, `workCompleted`, `weather`, `crewCount`, and
 * `portalVisiblePhotoCount`. NEVER reads `blockers` or `safetyNotes`.
 */
function buildDeterministicClientUpdateDraft(args: {
  locale: 'vi' | 'en';
  projectName: string;
  fromDate: string;
  toDate: string;
  stats: ProjectSiteLogAdvisorStats;
  logs: readonly ProjectSiteLogAdvisorLogSource[];
}): string {
  const { locale, projectName, fromDate, toDate, stats, logs } = args;
  if (stats.logCount === 0) {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Progress update for ${projectName} (${fromDate} to ${toDate}): No new field progress entries were recorded during this period. Our team will share the next update once field milestones are logged.`
        : `Cập nhật tiến độ dự án ${projectName} (${fromDate} đến ${toDate}): Chưa có nhật ký tiến độ hiện trường mới trong kỳ này. Đội ngũ sẽ gửi cập nhật ngay khi ghi nhận hạng mục tiếp theo.`,
      1600,
    );
  }

  // Strictly build the client-safe update draft ONLY from published, portal-visible logs.
  // Never fall back to unpublished drafts or internal-only (portalVisible=false) logs.
  const portalLogs = logs.filter((l) => l.status === 'published' && l.portalVisible);
  if (portalLogs.length === 0) {
    return sliceUtf16Safe(
      locale === 'en'
        ? `Progress update for ${projectName} (${fromDate} to ${toDate}): No client-visible field progress updates have been published during this period yet. Our team will share an update once milestones are published to the client portal.`
        : `Cập nhật tiến độ dự án ${projectName} (${fromDate} đến ${toDate}): Hiện chưa có nhật ký tiến độ công trường nào được phát hành chia sẻ trên cổng khách hàng trong kỳ này. Đội ngũ sẽ gửi cập nhật ngay khi các hạng mục được phát hành.`,
      1600,
    );
  }

  const selectedLogs = portalLogs
    .slice()
    .sort((a, b) => a.logDate.localeCompare(b.logDate))
    .slice(-5);
  const sharedCrewManDays = portalLogs.reduce((acc, l) => acc + l.crewCount, 0);
  const sharedAvgCrew = Math.round(sharedCrewManDays / portalLogs.length);
  const sharedPortalPhotos = portalLogs.reduce((acc, l) => acc + l.portalVisiblePhotoCount, 0);

  const progressLines = selectedLogs.map((l) => {
    const publicDetail = sliceUtf16Safe(l.workCompleted || l.summary || l.title, 150);
    return `${l.logDate} (${weatherLabel(l.weather, locale)}, ${l.crewCount}): ${publicDetail}`;
  });

  if (locale === 'en') {
    const photoLine =
      sharedPortalPhotos > 0
        ? ` ${sharedPortalPhotos} progress photo(s) are available on the client portal.`
        : '';
    return sliceUtf16Safe(
      `Field progress update for ${projectName} (${fromDate} to ${toDate}): Shared ${portalLogs.length} published site log day(s) with ${sharedCrewManDays} crew man-days (average ${sharedAvgCrew}/day). Highlights: ${progressLines.join('; ')}.${photoLine} Thank you for following project progress with our team.`,
      1600,
    );
  }

  const photoLine =
    sharedPortalPhotos > 0
      ? ` Hiện có ${sharedPortalPhotos} ảnh tiến độ hiển thị trên cổng khách hàng.`
      : '';
  return sliceUtf16Safe(
    `Cập nhật tiến độ hiện trường dự án ${projectName} (${fromDate} đến ${toDate}): Ghi nhận ${portalLogs.length} ngày thi công đã phát hành với ${sharedCrewManDays} lượt nhân công (trung bình ${sharedAvgCrew} người/ngày). Hạng mục nổi bật: ${progressLines.join('; ')}.${photoLine} Cảm ơn Quý khách đã đồng hành theo dõi tiến độ dự án.`,
    1600,
  );
}

function buildDeterministicHighlights(args: {
  locale: 'vi' | 'en';
  stats: ProjectSiteLogAdvisorStats;
  flags: readonly ProjectSiteLogAdvisorFlagCode[];
  proposalCount: number;
}): string[] {
  const { locale, stats, flags, proposalCount } = args;
  const out: string[] = [];
  if (locale === 'en') {
    if (stats.logCount === 0) {
      out.push(`0 daily site logs recorded over the last ${stats.windowDays} days.`);
      return out;
    }
    out.push(
      `${stats.logCount} site log(s) recorded (${stats.publishedCount} published, ${stats.portalVisibleCount} portal-visible) with ${stats.totalCrewManDays} crew man-days.`,
    );
    if (stats.safetyLogCount > 0) {
      out.push(
        `${stats.safetyLogCount} log(s) contain internal safety notes requiring immediate verification.`,
      );
    }
    if (stats.blockerLogCount > 0) {
      out.push(
        `${stats.blockerLogCount} log(s) report internal blockers; ${proposalCount} follow-up task proposal(s) prepared for approval.`,
      );
    }
    if (stats.severeWeatherDays > 0) {
      out.push(
        `${stats.severeWeatherDays} rainy/stormy day(s) recorded in the selected window.`,
      );
    }
    if (flags.includes('UNPUBLISHED_DRAFTS')) {
      const drafts = Math.max(0, stats.logCount - stats.publishedCount);
      out.push(`${drafts} draft site log(s) remain unpublished and need manager review.`);
    }
    if (flags.includes('MISSING_PHOTO_EVIDENCE')) {
      out.push('No progress photos attached in this window.');
    }
  } else {
    if (stats.logCount === 0) {
      out.push(`Chưa có nhật ký công trường nào trong ${stats.windowDays} ngày gần nhất.`);
      return out;
    }
    out.push(
      `Ghi nhận ${stats.logCount} nhật ký (${stats.publishedCount} đã phát hành, ${stats.portalVisibleCount} hiển thị cổng khách hàng) với ${stats.totalCrewManDays} lượt nhân công.`,
    );
    if (stats.safetyLogCount > 0) {
      out.push(
        `Có ${stats.safetyLogCount} nhật ký chứa ghi chú an toàn nội bộ cần kiểm tra xử lý ngay.`,
      );
    }
    if (stats.blockerLogCount > 0) {
      out.push(
        `Có ${stats.blockerLogCount} nhật ký báo cáo vướng mắc nội bộ; đã lập ${proposalCount} đề xuất công việc chờ duyệt.`,
      );
    }
    if (stats.severeWeatherDays > 0) {
      out.push(
        `Ghi nhận ${stats.severeWeatherDays} ngày thời tiết mưa/bão trong kỳ báo cáo.`,
      );
    }
    if (flags.includes('UNPUBLISHED_DRAFTS')) {
      const drafts = Math.max(0, stats.logCount - stats.publishedCount);
      out.push(`Còn ${drafts} nhật ký nháp chưa phát hành cần quản lý rà soát.`);
    }
    if (flags.includes('MISSING_PHOTO_EVIDENCE')) {
      out.push('Chưa có ảnh hiện trường nào được đính kèm trong kỳ này.');
    }
  }
  return out.slice(0, PROJECT_SITE_LOG_ADVISOR_HIGHLIGHTS_MAX);
}

function buildDeterministicTaskProposals(args: {
  locale: 'vi' | 'en';
  logs: readonly ProjectSiteLogAdvisorLogSource[];
}): ProjectSiteLogAdvisorTaskProposal[] {
  const { locale, logs } = args;
  if (logs.length === 0) return [];

  const proposals: ProjectSiteLogAdvisorTaskProposal[] = [];
  const pushProposal = (item: Omit<ProjectSiteLogAdvisorTaskProposal, 'id'>) => {
    if (proposals.length >= PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX) return;
    proposals.push({
      id: `proposal-${proposals.length + 1}`,
      ...item,
    });
  };

  // 1. Safety notes (highest priority; budget at most 3 individual + 1 grouped overflow when
  //    blockers are also present so blocker proposals are never starved out of the 8-proposal cap)
  const safetyLogs = logs.filter((l) => l.safetyNotes.trim().length > 0);
  const blockerLogs = logs.filter((l) => l.blockers.trim().length > 0);
  const safetySlots =
    blockerLogs.length > 0 ? Math.min(4, PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX) : PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX;

  const emitGroupedEscalation = (
    kind: 'safety' | 'blocker',
    group: readonly ProjectSiteLogAdvisorLogSource[],
  ) => {
    const ordered = [...group]
      .sort((a, b) => a.logDate.localeCompare(b.logDate) || a.id.localeCompare(b.id))
      .slice(0, PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX);
    const dates = [...new Set(ordered.map((l) => l.logDate))];
    const snippets = ordered
      .slice(0, 3)
      .map((l) => `${l.logDate}: ${sliceUtf16Safe(kind === 'safety' ? l.safetyNotes : l.blockers, 110)}`)
      .join('; ');
    if (kind === 'safety') {
      pushProposal({
        title: sliceUtf16Safe(
          locale === 'en'
            ? `[Safety] Follow up ${ordered.length} site log safety notes (${dates[0]}..${dates[dates.length - 1]})`
            : `[An toàn] Xử lý ${ordered.length} ghi chú an toàn công trường (${dates[0]}..${dates[dates.length - 1]})`,
          200,
        ),
        description: sliceUtf16Safe(
          locale === 'en'
            ? `Grouped safety follow-up across ${ordered.length} site logs: ${snippets}`
            : `Tổng hợp xử lý ghi chú an toàn trên ${ordered.length} nhật ký công trường: ${snippets}`,
          600,
        ),
        kind: 'safety',
        priority: 'high',
        siteLogIds: ordered.map((l) => l.id),
        logDates: dates,
        rationale: sliceUtf16Safe(
          locale === 'en'
            ? `${ordered.length} safety notes recorded in this window require verification and closure.`
            : `Có ${ordered.length} ghi chú an toàn trong kỳ cần kiểm tra và khắc phục kịp thời.`,
          260,
        ),
      });
    } else {
      pushProposal({
        title: sliceUtf16Safe(
          locale === 'en'
            ? `[Blocker] Resolve ${ordered.length} site log blockers (${dates[0]}..${dates[dates.length - 1]})`
            : `[Vướng mắc] Tháo gỡ ${ordered.length} vướng mắc công trường (${dates[0]}..${dates[dates.length - 1]})`,
          200,
        ),
        description: sliceUtf16Safe(
          locale === 'en'
            ? `Grouped blocker escalation across ${ordered.length} site logs: ${snippets}`
            : `Tổng hợp tháo gỡ vướng mắc trên ${ordered.length} nhật ký công trường: ${snippets}`,
          600,
        ),
        kind: 'blocker',
        priority: 'high',
        siteLogIds: ordered.map((l) => l.id),
        logDates: dates,
        rationale: sliceUtf16Safe(
          locale === 'en'
            ? `${ordered.length} internal blockers logged in this window may impact schedule if unresolved.`
            : `Có ${ordered.length} vướng mắc nội bộ trong kỳ cần đầu mối xử lý để giữ tiến độ.`,
          260,
        ),
      });
    }
  };

  if (safetyLogs.length <= safetySlots) {
    for (const log of safetyLogs) {
      if (proposals.length >= PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX) break;
      const snippet = sliceUtf16Safe(log.safetyNotes, 120);
      pushProposal({
        title: sliceUtf16Safe(
          locale === 'en'
            ? `[Safety ${log.logDate}] Follow up: ${snippet}`
            : `[An toàn ${log.logDate}] Xử lý: ${snippet}`,
          200,
        ),
        description: sliceUtf16Safe(
          locale === 'en'
            ? `Safety follow-up from site log ${log.logDate} (${log.title}): ${log.safetyNotes}`
            : `Công việc xử lý ghi chú an toàn từ nhật ký ngày ${log.logDate} (${log.title}): ${log.safetyNotes}`,
          600,
        ),
        kind: 'safety',
        priority: 'high',
        siteLogIds: [log.id],
        logDates: [log.logDate],
        rationale: sliceUtf16Safe(
          locale === 'en'
            ? `Safety note recorded on ${log.logDate} requires verification and closure.`
            : `Ghi chú an toàn ngày ${log.logDate} cần kiểm tra và khắc phục kịp thời.`,
          260,
        ),
      });
    }
  } else {
    const individualCount = Math.max(0, safetySlots - 1);
    for (const log of safetyLogs.slice(0, individualCount)) {
      const snippet = sliceUtf16Safe(log.safetyNotes, 120);
      pushProposal({
        title: sliceUtf16Safe(
          locale === 'en'
            ? `[Safety ${log.logDate}] Follow up: ${snippet}`
            : `[An toàn ${log.logDate}] Xử lý: ${snippet}`,
          200,
        ),
        description: sliceUtf16Safe(
          locale === 'en'
            ? `Safety follow-up from site log ${log.logDate} (${log.title}): ${log.safetyNotes}`
            : `Công việc xử lý ghi chú an toàn từ nhật ký ngày ${log.logDate} (${log.title}): ${log.safetyNotes}`,
          600,
        ),
        kind: 'safety',
        priority: 'high',
        siteLogIds: [log.id],
        logDates: [log.logDate],
        rationale: sliceUtf16Safe(
          locale === 'en'
            ? `Safety note recorded on ${log.logDate} requires verification and closure.`
            : `Ghi chú an toàn ngày ${log.logDate} cần kiểm tra và khắc phục kịp thời.`,
          260,
        ),
      });
    }
    emitGroupedEscalation('safety', safetyLogs.slice(individualCount));
  }

  // 2. Blockers (guaranteed fair slots; overflow grouped up to 10 logs per proposal)
  const blockerSlots = Math.max(0, PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX - proposals.length);
  if (blockerLogs.length <= blockerSlots) {
    for (const log of blockerLogs) {
      if (proposals.length >= PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX) break;
      const snippet = sliceUtf16Safe(log.blockers, 120);
      pushProposal({
        title: sliceUtf16Safe(
          locale === 'en'
            ? `[Blocker ${log.logDate}] Resolve: ${snippet}`
            : `[Vướng mắc ${log.logDate}] Tháo gỡ: ${snippet}`,
          200,
        ),
        description: sliceUtf16Safe(
          locale === 'en'
            ? `Blocker escalation from site log ${log.logDate} (${log.title}): ${log.blockers}`
            : `Công việc tháo gỡ vướng mắc từ nhật ký ngày ${log.logDate} (${log.title}): ${log.blockers}`,
          600,
        ),
        kind: 'blocker',
        priority: 'high',
        siteLogIds: [log.id],
        logDates: [log.logDate],
        rationale: sliceUtf16Safe(
          locale === 'en'
            ? `Internal blocker logged on ${log.logDate} may impact schedule if unresolved.`
            : `Vướng mắc ghi nhận ngày ${log.logDate} cần đầu mối xử lý để giữ tiến độ.`,
          260,
        ),
      });
    }
  } else if (blockerSlots > 0) {
    const individualCount = Math.max(0, blockerSlots - 1);
    for (const log of blockerLogs.slice(0, individualCount)) {
      const snippet = sliceUtf16Safe(log.blockers, 120);
      pushProposal({
        title: sliceUtf16Safe(
          locale === 'en'
            ? `[Blocker ${log.logDate}] Resolve: ${snippet}`
            : `[Vướng mắc ${log.logDate}] Tháo gỡ: ${snippet}`,
          200,
        ),
        description: sliceUtf16Safe(
          locale === 'en'
            ? `Blocker escalation from site log ${log.logDate} (${log.title}): ${log.blockers}`
            : `Công việc tháo gỡ vướng mắc từ nhật ký ngày ${log.logDate} (${log.title}): ${log.blockers}`,
          600,
        ),
        kind: 'blocker',
        priority: 'high',
        siteLogIds: [log.id],
        logDates: [log.logDate],
        rationale: sliceUtf16Safe(
          locale === 'en'
            ? `Internal blocker logged on ${log.logDate} may impact schedule if unresolved.`
            : `Vướng mắc ghi nhận ngày ${log.logDate} cần đầu mối xử lý để giữ tiến độ.`,
          260,
        ),
      });
    }
    emitGroupedEscalation('blocker', blockerLogs.slice(individualCount));
  }

  // 3. Severe weather delay mitigation
  const severeLogs = logs
    .filter((l) => l.weather === 'stormy' || l.weather === 'rainy')
    .slice(0, PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX);
  if (severeLogs.length > 0 && proposals.length < PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX) {
    const hasStorm = severeLogs.some((l) => l.weather === 'stormy');
    const ordered = [...severeLogs].sort((a, b) => a.logDate.localeCompare(b.logDate));
    const dates = [...new Set(ordered.map((l) => l.logDate))];
    const prio: ProjectSiteLogAdvisorPriority = hasStorm ? 'high' : 'medium';
    pushProposal({
      title: sliceUtf16Safe(
        locale === 'en'
          ? `Review schedule recovery after ${severeLogs.length} rainy/stormy day(s)`
          : `Rà soát kế hoạch bù tiến độ sau ${severeLogs.length} ngày mưa/bão`,
        200,
      ),
      description: sliceUtf16Safe(
        locale === 'en'
          ? `Assess outdoor work impact and recovery plan for rainy/stormy site logs on ${dates.join(', ')}.`
          : `Đánh giá ảnh hưởng thời tiết mưa/bão và phương án bù tiến độ cho các ngày ${dates.join(', ')}.`,
        600,
      ),
      kind: 'weather_delay',
      priority: prio,
      siteLogIds: ordered.map((l) => l.id),
      logDates: dates,
      rationale: sliceUtf16Safe(
        locale === 'en'
          ? `${severeLogs.length} rainy/stormy day(s) recorded; confirm schedule recovery steps.`
          : `Ghi nhận ${severeLogs.length} ngày mưa/bão cần xác nhận phương án bù tiến độ.`,
        260,
      ),
    });
  }

  // 4. Draft publish / photo evidence follow-up
  const draftLogs = logs
    .filter((l) => l.status === 'draft')
    .slice(0, PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX);
  if (draftLogs.length > 0 && proposals.length < PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX) {
    const ordered = [...draftLogs].sort((a, b) => a.logDate.localeCompare(b.logDate));
    const dates = [...new Set(ordered.map((l) => l.logDate))];
    const kind: ProjectSiteLogAdvisorProposalKind = 'follow_up';
    pushProposal({
      title: sliceUtf16Safe(
        locale === 'en'
          ? `Review and publish ${draftLogs.length} pending draft site log(s)`
          : `Rà soát và phát hành ${draftLogs.length} nhật ký công trường ở trạng thái nháp`,
        200,
      ),
      description: sliceUtf16Safe(
        locale === 'en'
          ? `Review draft site logs (${dates.join(', ')}) and confirm whether they should be published for reporting.`
          : `Kiểm tra các nhật ký nháp (${dates.join(', ')}) và xác nhận phát hành khi đầy đủ thông tin.`,
        600,
      ),
      kind,
      priority: 'low',
      siteLogIds: ordered.map((l) => l.id),
      logDates: dates,
      rationale: sliceUtf16Safe(
        locale === 'en'
          ? `${draftLogs.length} site log(s) remain in draft status.`
          : `Còn ${draftLogs.length} nhật ký công trường chưa phát hành.`,
        260,
      ),
    });
  }

  return proposals;
}

export const projectSiteLogAdvisorSource = defineQuery({
  name: 'projects.site_log.advisor_source',
  input: zProjectSiteLogAdvisorInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectSiteLogAdvisorSource> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const windowDays: ProjectSiteLogAdvisorWindowDays = input.windowDays ?? 7;
    const asOfDate = vietnamTodayIso();
    const toDate = asOfDate;
    const fromDate = shiftIsoDate(toDate, -(windowDays - 1));

    const [rawLogs, openTaskRows, aiAccess, aiMeta] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_site_log')
        .select([
          'id',
          'log_date',
          'title',
          'summary',
          'weather',
          'crew_count',
          'work_completed',
          'blockers',
          'safety_notes',
          'status',
          'portal_visible',
          'created_by',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('log_date', '>=', fromDate)
        .where('log_date', '<=', toDate)
        .orderBy('log_date', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(PROJECT_SITE_LOG_ADVISOR_LOGS_SCAN_MAX)
        .execute() as Promise<RawSiteLogAdvisorRow[]>,
      ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) =>
          join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
        )
        .select(['t.id as id', 't.title as title', 't.status as status', 'pt.priority as priority'])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', project.id)
        .where('t.status', 'not in', ['done', 'cancelled'])
        .orderBy('pt.created_at', 'desc')
        .limit(PROJECT_SITE_LOG_ADVISOR_LINKED_TASKS_SCAN_MAX)
        .execute() as Promise<RawOpenTaskRow[]>,
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const logIds = rawLogs.map((r) => r.id);
    const userIdsForRedaction = [
      ...new Set(
        [project.owner_user_id, ...rawLogs.map((r) => r.created_by)].filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        ),
      ),
    ];

    const [photoRows, memberProfileRows] = await Promise.all([
      logIds.length > 0
        ? (ctx.trx
            .selectFrom('ludy_projects.project_site_log_photo')
            .select(['site_log_id', 'photo_kind', 'portal_visible'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('site_log_id', 'in', logIds)
            .execute() as Promise<RawSiteLogPhotoCountsRow[]>)
        : Promise.resolve([] as RawSiteLogPhotoCountsRow[]),
      userIdsForRedaction.length > 0
        ? sql<{ user_id: string; display_name: string | null; email: string | null }>`
            SELECT user_id, display_name, email
            FROM ludy_kernel.member_profiles(${userIdsForRedaction}::uuid[])
          `
            .execute(ctx.trx)
            .then((r) => r.rows)
        : Promise.resolve([]),
    ]);

    const dynamicRedactTokens: string[] = [];
    for (const mp of memberProfileRows) {
      const cleanName = mp.display_name?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanName && cleanName.length >= 3) dynamicRedactTokens.push(cleanName);
      const cleanEmail = mp.email?.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanEmail && cleanEmail.length >= 3) dynamicRedactTokens.push(cleanEmail);
    }

    const photoStatsByLog = new Map<
      string,
      { total: number; portal: number; before: number; after: number }
    >();
    for (const p of photoRows) {
      const bucket = photoStatsByLog.get(p.site_log_id) ?? {
        total: 0,
        portal: 0,
        before: 0,
        after: 0,
      };
      bucket.total += 1;
      if (p.portal_visible) bucket.portal += 1;
      if (p.photo_kind === 'before') bucket.before += 1;
      if (p.photo_kind === 'after') bucket.after += 1;
      photoStatsByLog.set(p.site_log_id, bucket);
    }

    const cleanProjectName =
      stripSiteLogAdvisorPii(project.name, 160, dynamicRedactTokens) || 'Project';
    const displayProjectName = sliceUtf16Safe(
      project.name.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Project',
      200,
    );

    const logs: ProjectSiteLogAdvisorLogSource[] = rawLogs.map((row) => {
      const logDate = toDateString(row.log_date);
      const pCounts = photoStatsByLog.get(row.id) ?? { total: 0, portal: 0, before: 0, after: 0 };
      const isLogPortalVisible = row.status === 'published' && Boolean(row.portal_visible);
      return {
        id: row.id,
        logDate,
        title:
          stripSiteLogAdvisorPii(row.title, 180, dynamicRedactTokens) ||
          (locale === 'en' ? `Site log ${logDate}` : `Nhật ký ${logDate}`),
        summary: stripSiteLogAdvisorPii(row.summary, 360, dynamicRedactTokens),
        weather: row.weather,
        crewCount: Number(row.crew_count),
        workCompleted: stripSiteLogAdvisorPii(row.work_completed, 500, dynamicRedactTokens),
        blockers: stripSiteLogAdvisorPii(row.blockers, 400, dynamicRedactTokens),
        safetyNotes: stripSiteLogAdvisorPii(row.safety_notes, 400, dynamicRedactTokens),
        status: row.status,
        portalVisible: Boolean(row.portal_visible),
        photoCount: pCounts.total,
        portalVisiblePhotoCount: isLogPortalVisible ? pCounts.portal : 0,
        beforePhotoCount: pCounts.before,
        afterPhotoCount: pCounts.after,
      };
    });

    const openTasks: ProjectSiteLogAdvisorOpenTaskSource[] = openTaskRows.map((row) => ({
      id: row.id,
      title: stripSiteLogAdvisorPii(row.title, 160, dynamicRedactTokens) || 'Task',
      status: row.status,
      priority: row.priority,
    }));

    const logCount = logs.length;
    const publishedCount = logs.filter((l) => l.status === 'published').length;
    const portalVisibleCount = logs.filter((l) => l.status === 'published' && l.portalVisible).length;
    const totalCrewManDays = logs.reduce((acc, l) => acc + l.crewCount, 0);
    const avgCrewCount = logCount > 0 ? Math.round(totalCrewManDays / logCount) : 0;
    const severeWeatherDays = logs.filter(
      (l) => l.weather === 'stormy' || l.weather === 'rainy',
    ).length;
    const blockerLogCount = logs.filter((l) => l.blockers.trim().length > 0).length;
    const safetyLogCount = logs.filter((l) => l.safetyNotes.trim().length > 0).length;
    const photoCount = logs.reduce((acc, l) => acc + l.photoCount, 0);
    const portalVisiblePhotoCount = logs.reduce((acc, l) => acc + l.portalVisiblePhotoCount, 0);
    const beforePhotoCount = logs.reduce((acc, l) => acc + l.beforePhotoCount, 0);
    const afterPhotoCount = logs.reduce((acc, l) => acc + l.afterPhotoCount, 0);

    const stats: ProjectSiteLogAdvisorStats = {
      windowDays,
      logCount,
      publishedCount,
      portalVisibleCount,
      totalCrewManDays,
      avgCrewCount,
      severeWeatherDays,
      blockerLogCount,
      safetyLogCount,
      photoCount,
      portalVisiblePhotoCount,
      beforePhotoCount,
      afterPhotoCount,
      openTaskCount: openTasks.length,
    };

    const verifiedFlagCodes: ProjectSiteLogAdvisorFlagCode[] = [];
    if (logCount === 0) {
      verifiedFlagCodes.push('NO_LOGS_IN_WINDOW');
    } else {
      if (blockerLogCount > 0) verifiedFlagCodes.push('BLOCKERS_REPORTED');
      if (safetyLogCount > 0) verifiedFlagCodes.push('SAFETY_NOTES_REPORTED');
      if (severeWeatherDays > 0) verifiedFlagCodes.push('SEVERE_WEATHER_IMPACT');
      if (logCount > publishedCount) verifiedFlagCodes.push('UNPUBLISHED_DRAFTS');
      if (portalVisibleCount === 0) verifiedFlagCodes.push('NO_PORTAL_VISIBLE_LOGS');
      if (photoCount === 0) verifiedFlagCodes.push('MISSING_PHOTO_EVIDENCE');
    }

    const deterministicTaskProposals = buildDeterministicTaskProposals({ locale, logs });
    const deterministicSummary = buildDeterministicSummary({
      locale,
      windowDays,
      fromDate,
      toDate,
      stats,
    });
    const deterministicHighlights = buildDeterministicHighlights({
      locale,
      stats,
      flags: verifiedFlagCodes,
      proposalCount: deterministicTaskProposals.length,
    });
    const deterministicWorkCompletedSummary = buildDeterministicWorkCompletedSummary({
      locale,
      logs,
    });
    const deterministicWeatherCrewImpact = buildDeterministicWeatherCrewImpact({
      locale,
      stats,
      logs,
    });
    const deterministicPhotoEvidenceSummary = buildDeterministicPhotoEvidenceSummary({
      locale,
      stats,
    });
    const deterministicClientUpdateDraft = buildDeterministicClientUpdateDraft({
      locale,
      projectName: cleanProjectName,
      fromDate,
      toDate,
      stats,
      logs,
    });

    return {
      projectId: project.id,
      projectName: cleanProjectName,
      displayProjectName,
      asOfDate,
      windowDays,
      fromDate,
      toDate,
      locale,
      logs,
      openTasks,
      stats,
      verifiedFlagCodes,
      deterministicSummary,
      deterministicHighlights,
      deterministicWorkCompletedSummary,
      deterministicWeatherCrewImpact,
      deterministicPhotoEvidenceSummary,
      deterministicClientUpdateDraft,
      deterministicTaskProposals,
      aiAllowed: aiAccess.reason !== 'forbidden',
      aiStopped: aiAccess.reason === 'paused' || aiMeta.aiStopped,
      aiBudgetSpent: aiAccess.reason === 'budget' || aiMeta.aiBudgetSpent,
    };
  },
});

export const projectSiteLogApplyProposal = defineCommand({
  name: 'projects.site_log.apply_proposal',
  input: zProjectSiteLogApplyProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectSiteLogApplyProposalResult> => {
    const userId = userOf(ctx.actor);
    const uniqueSiteLogIds = [...new Set(input.siteLogIds)].sort();

    // Canonical lock order: read unlocked before nested kernel.task.create_from_template,
    // then lock project -> project_site_log (ordered by id, FOR SHARE) so any missing or
    // concurrently deleted site log rolls back atomically with zero orphan tasks.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(initialProject);

    const initialLogs = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(['id', 'log_date'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', initialProject.id)
      .where('id', 'in', uniqueSiteLogIds)
      .orderBy('id', 'asc')
      .execute()) as Array<{ id: string; log_date: Date | string }>;
    if (initialLogs.length !== uniqueSiteLogIds.length) {
      throw new DomainError(
        'PROJECT_SITE_LOG_NOT_FOUND',
        404,
        'Không tìm thấy nhật ký công trường này trong dự án',
      );
    }

    const logDates = [...new Set(initialLogs.map((l) => toDateString(l.log_date)))].sort();
    const refFooter = `Site log dates: ${logDates.join(', ')} | Site log IDs: ${uniqueSiteLogIds.join(', ')}`;
    const baseDescription = input.description?.trim() ?? '';
    const maxBaseLen = Math.max(0, 10_000 - refFooter.length - 2);
    const trimmedBase = baseDescription ? sliceUtf16Safe(baseDescription, maxBaseLen) : '';
    const finalDescription = trimmedBase
      ? `${trimmedBase}\n\n${refFooter}`
      : sliceUtf16Safe(refFooter, 10_000);

    // Always mark tasks created from @Vy site-log proposals as tainted=true so AI-authored
    // field notes never bypass tainted-run R1+ guardrails.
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

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const lockedLogs = (await ctx.trx
      .selectFrom('ludy_projects.project_site_log')
      .select(['id', 'log_date'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', 'in', uniqueSiteLogIds)
      .orderBy('id', 'asc')
      .forShare()
      .execute()) as Array<{ id: string; log_date: Date | string }>;
    if (lockedLogs.length !== uniqueSiteLogIds.length) {
      throw new DomainError(
        'PROJECT_SITE_LOG_NOT_FOUND',
        404,
        'Không tìm thấy nhật ký công trường này trong dự án',
      );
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

    const verifiedDates = [...new Set(lockedLogs.map((l) => toDateString(l.log_date)))].sort();
    ctx.audit({
      projectId: project.id,
      taskId: created.taskId,
      kind: input.kind,
      siteLogIds: uniqueSiteLogIds,
      logDates: verifiedDates,
      tainted: true,
    });
    await ctx.emit('projects.task.created', {
      projectId: project.id,
      taskId: created.taskId,
      via: 'projects.site_log_advisor_proposal',
    });
    await ctx.emit('projects.site_log.proposal_applied', {
      projectId: project.id,
      taskId: created.taskId,
      kind: input.kind,
      siteLogIds: uniqueSiteLogIds,
    });

    return {
      taskId: created.taskId,
      siteLogIds: uniqueSiteLogIds,
      tainted: true,
    };
  },
});

export const projectSiteLogAdvisorCommands: CommandDef<unknown, unknown>[] = [
  projectSiteLogApplyProposal as unknown as CommandDef<unknown, unknown>,
];

export const projectSiteLogAdvisorQueries: QueryDef<unknown, unknown>[] = [
  projectSiteLogAdvisorSource as unknown as QueryDef<unknown, unknown>,
];
