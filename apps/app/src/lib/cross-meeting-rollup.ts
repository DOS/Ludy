// SPDX-License-Identifier: AGPL-3.0-only
// Pure cross-meeting synthesis engine for Contact (party), Deal, and Project cards (#12686).
// 100% deterministic and AI-off compatible: merges published decisions and open action items,
// enforces ADR-0047 published-only boundaries (never leaks draft decisions or draft items),
// evaluates overdue and >14-day stalled follow-up risk on Vietnam UTC+7 calendar days,
// builds exact /$slug/meetings/record prefill search params, and owns VI/EN copy.
import {
  vietnamDate,
  vietnamToday,
  type DecisionRegister,
  type DecisionRegisterRow,
  type MeetingContextHistory,
  type MeetingResults,
  type OpenActionItemRow,
  type OpenActionItemsResponse,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';

export type CrossMeetingTargetKind = 'party' | 'deal' | 'project';
export type CrossMeetingRollupTab = 'actions' | 'decisions' | 'all';
export type CrossMeetingRollupLocale = 'vi' | 'en';
export type CrossMeetingStalledReason = 'overdue' | 'stale_open' | 'both' | null;

export const CROSS_MEETING_VISIBLE_LIMIT = 10;
export const CROSS_MEETING_STALLED_DAYS = 14;
export const CROSS_MEETING_DECISIONS_FETCH_LIMIT = 15;
export const CROSS_MEETING_OPEN_ACTIONS_FETCH_LIMIT = 30;
export const CROSS_MEETING_RECORD_TITLE_MAX = 200;
export const CROSS_MEETING_PROJECT_CAP = 20;
export const CROSS_MEETING_TARGET_CAP = 50;

export const CROSS_MEETING_TABS: readonly CrossMeetingRollupTab[] = ['actions', 'decisions', 'all'] as const;

export const WRITABLE_ROLLUP_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'member']);

export interface CrossMeetingLinkedSummary {
  readonly meetingId: string;
  readonly title: string;
  readonly startedAt: string | null;
  readonly decisions?: number | undefined;
  readonly openItems?: number | undefined;
}

export interface FollowUpRecordSearch {
  readonly partyId?: string;
  readonly dealId?: string;
  readonly projectId?: string;
  readonly title?: string;
}

export interface RollupOrgMember {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
}

export interface RollupActionEntry {
  readonly kind: 'action';
  readonly id: string;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly heldAt: string | null;
  readonly heldDay: string | null;
  readonly text: string;
  readonly who: string;
  readonly whoUserId: string | null;
  readonly assigneeSeat: string | null;
  readonly owner: string | null;
  readonly dueLabel: string | null;
  readonly dueDate: string | null;
  readonly overdue: boolean;
  readonly assigned: boolean;
  readonly taskStatus: SeriesOpenItem['taskStatus'];
  readonly taskHidden: boolean;
}

export interface RollupDecisionEntry {
  readonly kind: 'decision';
  readonly id: string;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly heldAt: string | null;
  readonly heldDay: string | null;
  readonly text: string;
  readonly position: number;
}

export type CrossMeetingTimelineEntry = RollupActionEntry | RollupDecisionEntry;

export interface CrossMeetingRollupMetrics {
  readonly linkedMeetingsCount: number;
  readonly linkedMeetingsCapped: boolean;
  readonly publishedDecisionsCount: number;
  readonly totalOpen: number;
  readonly overdueCount: number;
  readonly newestMeeting: CrossMeetingLinkedSummary | null;
  readonly newestMeetingDay: string | null;
  readonly daysSinceNewestMeeting: number | null;
  readonly isStalled: boolean;
  readonly stalledReason: CrossMeetingStalledReason;
}

export interface CrossMeetingRollupResult {
  readonly metrics: CrossMeetingRollupMetrics;
  readonly actions: readonly RollupActionEntry[];
  readonly decisions: readonly RollupDecisionEntry[];
  readonly actionsHasMore: boolean;
  readonly decisionsHasMore: boolean;
}

export interface SynthesizeCrossMeetingRollupInput {
  readonly kind: CrossMeetingTargetKind;
  readonly targetId: string;
  readonly meetings: readonly CrossMeetingLinkedSummary[];
  readonly members?: readonly RollupOrgMember[] | undefined;
  readonly openActions?: OpenActionItemsResponse | null | undefined;
  readonly decisionsRegister?: DecisionRegister | null | undefined;
  readonly partyContextHistory?: MeetingContextHistory | null | undefined;
  readonly newestMeetingResults?: MeetingResults | null | undefined;
  readonly now?: Date | undefined;
}

export interface CrossMeetingTabSelection {
  readonly visible: readonly CrossMeetingTimelineEntry[];
  readonly totalCount: number;
  readonly hasMore: boolean;
}

export interface CrossMeetingRollupCopy {
  readonly heading: string;
  readonly recordFollowUp: string;
  readonly kpiMeetings: (count: number, capped?: boolean) => string;
  readonly kpiDecisions: (count: number) => string;
  readonly kpiOpenActions: (count: number) => string;
  readonly kpiOverdue: (count: number) => string;
  readonly stalledBadge: string;
  readonly stalledReasonOverdue: (overdueCount: number) => string;
  readonly stalledReasonStale: (days: number, openCount: number) => string;
  readonly stalledReasonBoth: (overdueCount: number, days: number) => string;
  readonly tabListLabel: string;
  readonly tabs: Readonly<Record<CrossMeetingRollupTab, string>>;
  readonly itemKindAction: string;
  readonly itemKindDecision: string;
  readonly overdueBadge: string;
  readonly unassignedBadge: string;
  readonly taskHiddenBadge: string;
  readonly taskStatus: Readonly<Record<NonNullable<SeriesOpenItem['taskStatus']>, string>>;
  readonly ownerPrefix: string;
  readonly duePrefix: string;
  readonly sourceMeetingPrefix: string;
  readonly openMeetingAriaPrefix: string;
  readonly viewAllLink: string;
  readonly showingCount: (shown: number, total: number) => string;
  readonly loading: string;
  readonly emptyTab: Readonly<Record<CrossMeetingRollupTab, string>>;
  readonly decisionsOutsideWindowNotice: (count: number) => string;
  readonly partialNotice: string;
}

const DAY_MS = 86_400_000;
const EN_LOCALE_RE = /^en(?:-|$)/i;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UNSAFE_ROUTE_SEGMENT_RE = /[/?#\\\s\p{Cc}]/u;
const LINE_BREAK_OR_SPACE_CTRL_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/gu;
const UNSAFE_DISPLAY_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F)/gu;
const VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const WHITESPACE_RUN_RE = /\s+/gu;

export const CROSS_MEETING_ROLLUP_COPY: Readonly<Record<CrossMeetingRollupLocale, CrossMeetingRollupCopy>> = {
  vi: {
    heading: 'Tổng hợp xuyên suốt các cuộc họp',
    recordFollowUp: 'Ghi cuộc họp tiếp theo',
    kpiMeetings: (count, capped = false) =>
      capped ? `${count} cuộc họp gần nhất` : `${count} cuộc họp`,
    kpiDecisions: (count) => `${count} quyết định`,
    kpiOpenActions: (count) => `${count} cam kết mở`,
    kpiOverdue: (count) => `${count} quá hạn`,
    stalledBadge: 'Nguy cơ chậm theo sát',
    stalledReasonOverdue: (overdueCount) => `Có ${overdueCount} cam kết đã quá hạn cần xử lý.`,
    stalledReasonStale: (days, openCount) => `Còn ${openCount} cam kết mở nhưng đã ${days} ngày chưa họp tiếp.`,
    stalledReasonBoth: (overdueCount, days) => `Có ${overdueCount} cam kết quá hạn và đã ${days} ngày chưa họp tiếp.`,
    tabListLabel: 'Bộ lọc tổng hợp cuộc họp',
    tabs: {
      actions: 'Cam kết mở',
      decisions: 'Quyết định',
      all: 'Tất cả',
    },
    itemKindAction: 'Cam kết',
    itemKindDecision: 'Quyết định',
    overdueBadge: 'Quá hạn',
    unassignedBadge: 'Chưa giao',
    taskHiddenBadge: 'Việc hạn chế quyền xem',
    taskStatus: {
      todo: 'Cần làm',
      in_progress: 'Đang làm',
      waiting: 'Đang chờ',
      in_review: 'Chờ duyệt',
    },
    ownerPrefix: 'Phụ trách:',
    duePrefix: 'Hạn:',
    sourceMeetingPrefix: 'Từ cuộc họp:',
    openMeetingAriaPrefix: 'Mở cuộc họp',
    viewAllLink: 'Xem tất cả',
    showingCount: (shown, total) => `Hiển thị ${shown}/${total} mục`,
    loading: 'Đang tổng hợp quyết định và cam kết mở...',
    emptyTab: {
      actions: 'Chưa có cam kết mở nào đã công bố.',
      decisions: 'Chưa có quyết định nào đã công bố.',
      all: 'Chưa có quyết định hoặc cam kết mở nào đã công bố.',
    },
    decisionsOutsideWindowNotice: (count) =>
      `Có ${count} quyết định đã công bố ở các cuộc họp cũ hơn chưa hiển thị trong khung tóm tắt này. Mở từng cuộc họp bên dưới để xem chi tiết.`,
    partialNotice: 'Một phần dữ liệu tổng hợp tạm thời chưa tải được.',
  },
  en: {
    heading: 'Cross-meeting synthesis',
    recordFollowUp: 'Record follow-up meeting',
    kpiMeetings: (count, capped = false) =>
      capped ? `Latest ${count} meetings` : count === 1 ? '1 meeting' : `${count} meetings`,
    kpiDecisions: (count) => (count === 1 ? '1 decision' : `${count} decisions`),
    kpiOpenActions: (count) => (count === 1 ? '1 open commitment' : `${count} open commitments`),
    kpiOverdue: (count) => `${count} overdue`,
    stalledBadge: 'Stalled follow-up risk',
    stalledReasonOverdue: (overdueCount) => `${overdueCount} open commitment(s) are overdue.`,
    stalledReasonStale: (days, openCount) => `${openCount} open commitment(s) with no follow-up meeting in ${days} days.`,
    stalledReasonBoth: (overdueCount, days) => `${overdueCount} overdue commitment(s) and ${days} days since the last meeting.`,
    tabListLabel: 'Cross-meeting synthesis filters',
    tabs: {
      actions: 'Open commitments',
      decisions: 'Decisions',
      all: 'All',
    },
    itemKindAction: 'Commitment',
    itemKindDecision: 'Decision',
    overdueBadge: 'Overdue',
    unassignedBadge: 'Unassigned',
    taskHiddenBadge: 'Restricted task',
    taskStatus: {
      todo: 'To do',
      in_progress: 'In progress',
      waiting: 'Waiting',
      in_review: 'In review',
    },
    ownerPrefix: 'Owner:',
    duePrefix: 'Due:',
    sourceMeetingPrefix: 'From:',
    openMeetingAriaPrefix: 'Open meeting',
    viewAllLink: 'View all',
    showingCount: (shown, total) => `Showing ${shown} of ${total}`,
    loading: 'Loading published decisions and open commitments...',
    emptyTab: {
      actions: 'No published open commitments yet.',
      decisions: 'No published decisions yet.',
      all: 'No published decisions or open commitments yet.',
    },
    decisionsOutsideWindowNotice: (count) =>
      `${count} published decision(s) exist in earlier meetings outside this recent summary window. Open individual meetings below to inspect them.`,
    partialNotice: 'Some synthesis data could not be loaded right now.',
  },
};

export function resolveCrossMeetingRollupLocale(locale: string | null | undefined): CrossMeetingRollupLocale {
  return typeof locale === 'string' && EN_LOCALE_RE.test(locale.trim()) ? 'en' : 'vi';
}

export function getCrossMeetingRollupCopy(locale: CrossMeetingRollupLocale): CrossMeetingRollupCopy {
  return CROSS_MEETING_ROLLUP_COPY[locale];
}

/** Explicit allowlist gate for reading rollup queries (excludes viewers and unknown roles). */
export function canReadCrossMeetingRollup(orgRole: string | null | undefined): boolean {
  return typeof orgRole === 'string' && WRITABLE_ROLLUP_ROLES.has(orgRole.trim());
}

/** Explicit allowlist gate for showing the 1-click "Record follow-up meeting" CTA (respects archived projects). */
export function canRecordFollowUpMeeting(
  orgRole: string | null | undefined,
  canRecordNew: boolean | undefined = true,
): boolean {
  return canReadCrossMeetingRollup(orgRole) && canRecordNew !== false;
}

function sliceCodePoints(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  const limit = Math.floor(maxChars);
  if (text.length <= limit) return text;
  let out = '';
  let count = 0;
  for (const ch of text) {
    if (count >= limit || out.length + ch.length > limit) break;
    out += ch;
    count += 1;
  }
  return out.trimEnd();
}

/** Strips BiDi overrides, control characters, invisible format chars, and collapses whitespace. */
export function sanitizeRollupText(raw: string | null | undefined, maxChars?: number): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LINE_BREAK_OR_SPACE_CTRL_RE, ' ')
    .replace(UNSAFE_DISPLAY_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  if (cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '') return '';
  return maxChars !== undefined ? sliceCodePoints(cleaned, maxChars) : cleaned;
}

function parseSafeSegment(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '..' || UNSAFE_ROUTE_SEGMENT_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/** Builds exact `/$slug/meetings/record` prefill search params for party, deal, or project. */
export function buildFollowUpRecordSearch(input: {
  readonly kind: CrossMeetingTargetKind;
  readonly targetId: string;
  readonly partyId?: string | null | undefined;
  readonly projectName?: string | null | undefined;
}): FollowUpRecordSearch | null {
  const cleanTargetId = parseSafeSegment(input.targetId);
  if (cleanTargetId === null) return null;

  if (input.kind === 'party') {
    return { partyId: cleanTargetId };
  }
  if (input.kind === 'deal') {
    const cleanPartyId = parseSafeSegment(input.partyId);
    return cleanPartyId !== null
      ? { dealId: cleanTargetId, partyId: cleanPartyId }
      : { dealId: cleanTargetId };
  }
  const cleanTitle = sanitizeRollupText(input.projectName, CROSS_MEETING_RECORD_TITLE_MAX);
  return cleanTitle !== ''
    ? { projectId: cleanTargetId, title: cleanTitle }
    : { projectId: cleanTargetId };
}

/** Validates an ISO calendar day (YYYY-MM-DD), rejecting non-existent dates like 2026-02-30. */
export function validateIsoCalendarDay(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = ISO_DAY_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return trimmed;
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const normalized = trimmed.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/** Converts an ISO timestamp or YYYY-MM-DD string into a Vietnam (UTC+7) calendar day (YYYY-MM-DD). */
export function toVietnamCalendarDay(raw: string | Date | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? vietnamToday(raw) : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (ISO_DAY_RE.test(trimmed)) {
    return validateIsoCalendarDay(trimmed);
  }
  const ms = parseTimestampMs(trimmed);
  if (ms === null) return null;
  return vietnamDate(new Date(ms));
}

/** Exact whole-day difference (`laterDay - earlierDay`) between two validated Vietnam calendar days. */
export function vietnamDaysBetween(earlierDay: string, laterDay: string): number {
  const validEarlier = validateIsoCalendarDay(earlierDay);
  const validLater = validateIsoCalendarDay(laterDay);
  if (!validEarlier || !validLater) return 0;
  const [ey, em, ed] = validEarlier.split('-').map(Number);
  const [ly, lm, ld] = validLater.split('-').map(Number);
  const eMs = Date.UTC(ey!, em! - 1, ed!);
  const lMs = Date.UTC(ly!, lm! - 1, ld!);
  return Math.round((lMs - eMs) / DAY_MS);
}

/**
 * Picks the newest linked meeting.
 * Server queries (`byTarget` and `projectCard`) order newest-first by `coalesce(started_at, created_at)`
 * while returning nullable `startedAt`. Therefore, if the leading valid row has a null `startedAt`,
 * keep it as the newest meeting (never replace a newer null-dated meeting with an older dated one);
 * only advance to a later row when BOTH rows carry valid timestamps and the later row is strictly newer.
 */
export function pickNewestLinkedMeeting(
  meetings: readonly CrossMeetingLinkedSummary[],
): CrossMeetingLinkedSummary | null {
  let newest: CrossMeetingLinkedSummary | null = null;
  let newestMs: number | null = null;
  for (const m of meetings) {
    if (typeof m.meetingId !== 'string' || m.meetingId.trim() === '') continue;
    const ms = parseTimestampMs(m.startedAt);
    if (newest === null) {
      newest = m;
      newestMs = ms;
      // Preserve server newest-first order when the leading row has no explicit startedAt.
      if (newestMs === null) return newest;
    } else if (ms !== null && newestMs !== null && ms > newestMs) {
      newest = m;
      newestMs = ms;
    }
  }
  return newest;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeDedupKey(text: string): string {
  return text.toLowerCase().replace(WHITESPACE_RUN_RE, ' ').trim();
}

const VALID_TASK_STATUSES: ReadonlySet<string> = new Set(['todo', 'in_progress', 'waiting', 'in_review']);

/**
 * Resolves the live owner label for an open action item, matching meeting-context-history and
 * meeting-open-actions: when `whoUserId` is present (current seat holder or parsed attendee),
 * prefer the live org member display name/email over the spoken `who` draft, then `assigneeSeat`,
 * then `who`. Prevents showing a stale spoken name after a task is reassigned.
 */
export function resolveRollupActionOwner(
  item: {
    readonly who: string | null | undefined;
    readonly whoUserId: string | null | undefined;
    readonly assigneeSeat: string | null | undefined;
  },
  members?: readonly RollupOrgMember[] | undefined,
): string | null {
  const whoUserId = typeof item.whoUserId === 'string' ? item.whoUserId.trim() : '';
  const assigneeSeat = sanitizeRollupText(item.assigneeSeat, 80);
  const who = sanitizeRollupText(item.who, 80);
  if (whoUserId !== '') {
    const wanted = whoUserId.toLowerCase();
    const matched = Array.isArray(members)
      ? members.find((m) => typeof m?.userId === 'string' && m.userId.trim().toLowerCase() === wanted)
      : undefined;
    if (matched) {
      const display = sanitizeRollupText(matched.displayName, 80);
      if (display !== '') return display;
      const email = sanitizeRollupText(matched.email, 80);
      if (email !== '') return email;
    }
    if (assigneeSeat !== '') return assigneeSeat;
    return who !== '' ? who : null;
  }
  if (assigneeSeat !== '') return assigneeSeat;
  return who !== '' ? who : null;
}

function normalizeActionItems(
  openActions: OpenActionItemsResponse | null | undefined,
  members?: readonly RollupOrgMember[] | undefined,
): {
  readonly entries: readonly RollupActionEntry[];
  readonly totalOpen: number | null;
  readonly overdueCount: number | null;
  readonly hasMore: boolean;
} {
  if (!isPlainRecord(openActions) || !Array.isArray(openActions.rows)) {
    return { entries: [], totalOpen: null, overdueCount: null, hasMore: false };
  }

  const seen = new Set<string>();
  const entries: RollupActionEntry[] = [];

  for (const rawRow of openActions.rows as readonly unknown[]) {
    if (!isPlainRecord(rawRow)) continue;
    // ADR-0047 published-only guard: never allow draft or dismissed items if structurally injected.
    if (rawRow.stage === 'draft' || rawRow.status === 'dismissed') continue;

    const row = rawRow as OpenActionItemRow;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const meetingId = typeof row.meetingId === 'string' ? row.meetingId.trim() : '';
    const text = sanitizeRollupText(row.title, 300);
    if (id === '' || meetingId === '' || text === '' || seen.has(id)) continue;
    seen.add(id);

    const meetingTitle = sanitizeRollupText(row.meetingTitle, 200);
    const heldAt = typeof row.heldAt === 'string' && row.heldAt.trim() !== '' ? row.heldAt.trim() : null;
    const heldDay = toVietnamCalendarDay(heldAt);
    const who = sanitizeRollupText(row.who, 80);
    const whoUserId =
      typeof row.whoUserId === 'string' && row.whoUserId.trim() !== '' ? row.whoUserId.trim() : null;
    const assigneeSeat = sanitizeRollupText(row.assigneeSeat, 80) || null;
    const owner = resolveRollupActionOwner({ who, whoUserId, assigneeSeat }, members);
    const dueDate = validateIsoCalendarDay(row.whenDate);
    const dueLabel = dueDate ?? (sanitizeRollupText(row.when, 60) || null);
    const rawStatus = typeof row.taskStatus === 'string' && VALID_TASK_STATUSES.has(row.taskStatus)
      ? (row.taskStatus as SeriesOpenItem['taskStatus'])
      : null;

    entries.push({
      kind: 'action',
      id,
      meetingId,
      meetingTitle,
      heldAt,
      heldDay,
      text,
      who,
      whoUserId,
      assigneeSeat,
      owner,
      dueLabel,
      dueDate,
      overdue: Boolean(row.overdue),
      assigned: Boolean(row.assigned),
      taskStatus: rawStatus,
      taskHidden: Boolean(row.taskHidden),
    });
  }

  entries.sort((a, b) => {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    const aMs = parseTimestampMs(a.heldAt);
    const bMs = parseTimestampMs(b.heldAt);
    if (aMs !== null && bMs !== null && aMs !== bMs) return bMs - aMs;
    if (aMs !== null && bMs === null) return -1;
    if (aMs === null && bMs !== null) return 1;
    return a.id.localeCompare(b.id);
  });

  const totalOpen =
    typeof openActions.totalOpen === 'number' && Number.isFinite(openActions.totalOpen) && openActions.totalOpen >= 0
      ? Math.max(Math.floor(openActions.totalOpen), entries.length)
      : entries.length;
  const overdueFromRows = entries.filter((e) => e.overdue).length;
  const overdueCount =
    typeof openActions.overdueCount === 'number' && Number.isFinite(openActions.overdueCount) && openActions.overdueCount >= 0
      ? Math.max(Math.floor(openActions.overdueCount), overdueFromRows)
      : overdueFromRows;

  return {
    entries,
    totalOpen,
    overdueCount,
    hasMore: Boolean(openActions.hasMore),
  };
}

function normalizeRegisterDecisions(
  register: DecisionRegister | null | undefined,
): {
  readonly entries: readonly RollupDecisionEntry[];
  readonly hasMore: boolean;
  readonly loadedComplete: boolean;
} {
  if (!isPlainRecord(register) || !Array.isArray(register.rows)) {
    return { entries: [], hasMore: false, loadedComplete: false };
  }

  const rawEntries: RollupDecisionEntry[] = [];
  for (const rawRow of register.rows as readonly unknown[]) {
    if (!isPlainRecord(rawRow)) continue;
    if (rawRow.stage === 'draft') continue;
    const row = rawRow as DecisionRegisterRow;
    const meetingId = typeof row.meetingId === 'string' ? row.meetingId.trim() : '';
    const text = sanitizeRollupText(row.text, 500);
    if (meetingId === '' || text === '') continue;
    const position =
      typeof row.position === 'number' && Number.isInteger(row.position) && row.position >= 1
        ? row.position
        : rawEntries.length + 1;
    const heldAt = typeof row.heldAt === 'string' && row.heldAt.trim() !== '' ? row.heldAt.trim() : null;
    const heldDay = validateIsoCalendarDay(row.heldOn) ?? toVietnamCalendarDay(heldAt);

    rawEntries.push({
      kind: 'decision',
      id: `${meetingId}:d:${position}`,
      meetingId,
      meetingTitle: sanitizeRollupText(row.meetingTitle, 200),
      heldAt,
      heldDay,
      text,
      position,
    });
  }

  const hasMore = Boolean(register.hasMore);
  return {
    entries: sortAndDeduplicateDecisions(rawEntries),
    hasMore,
    loadedComplete: !hasMore,
  };
}

function normalizePartyDecisions(input: {
  readonly targetId: string;
  readonly linkedMeetingsCount: number;
  readonly newestMeeting: CrossMeetingLinkedSummary | null;
  readonly partyContextHistory: MeetingContextHistory | null | undefined;
  readonly newestMeetingResults: MeetingResults | null | undefined;
}): {
  readonly entries: readonly RollupDecisionEntry[];
  readonly hasMore: boolean;
  readonly loadedComplete: boolean;
} {
  const normalizedTargetId = input.targetId.trim().toLowerCase();
  const candidates: RollupDecisionEntry[] = [];
  let hasMore = false;
  const coveredMeetingIds = new Set<string>();

  // 1. Newest meeting's PUBLISHED decisions only (ADR-0047: strictly ignore `draft`).
  const results = input.newestMeetingResults;
  const resultsLoaded = input.newestMeeting !== null && isPlainRecord(results);
  if (
    input.newestMeeting !== null &&
    isPlainRecord(results)
  ) {
    const newestId = input.newestMeeting.meetingId.trim();
    const resultsMeetingId =
      typeof results.meetingId === 'string' && results.meetingId.trim() !== ''
        ? results.meetingId.trim()
        : newestId;
    if (resultsMeetingId.toLowerCase() === newestId.toLowerCase()) {
      coveredMeetingIds.add(newestId.toLowerCase());
      if (
        isPlainRecord(results.published) &&
        results.published.stage === 'published' &&
        Array.isArray(results.published.decisions)
      ) {
        const heldAt =
          typeof input.newestMeeting.startedAt === 'string' && input.newestMeeting.startedAt.trim() !== ''
            ? input.newestMeeting.startedAt.trim()
            : null;
        const heldDay = toVietnamCalendarDay(heldAt);
        const meetingTitle = sanitizeRollupText(input.newestMeeting.title, 200);
        results.published.decisions.forEach((rawText, idx) => {
          const text = sanitizeRollupText(typeof rawText === 'string' ? rawText : '', 500);
          if (text === '') return;
          const position = idx + 1;
          candidates.push({
            kind: 'decision',
            id: `${resultsMeetingId}:d:${position}`,
            meetingId: resultsMeetingId,
            meetingTitle,
            heldAt,
            heldDay,
            text,
            position,
          });
        });
      }
    }
  }

  // 2. Earlier meetings from series.contextHistory strictly matching this party scope.
  const history = input.partyContextHistory;
  const historyLoaded = isPlainRecord(history) && Array.isArray(history.meetings);
  if (historyLoaded) {
    if (history.hasMore === true) hasMore = true;
    for (const rawMeeting of history.meetings as readonly unknown[]) {
      if (!isPlainRecord(rawMeeting)) continue;
      const matchedScopes = Array.isArray(rawMeeting.matchedScopes) ? rawMeeting.matchedScopes : [];
      const matchesParty = matchedScopes.some(
        (scope) =>
          isPlainRecord(scope) &&
          scope.kind === 'party' &&
          typeof scope.targetId === 'string' &&
          scope.targetId.trim().toLowerCase() === normalizedTargetId,
      );
      if (!matchesParty) continue;

      const meetingId = typeof rawMeeting.meetingId === 'string' ? rawMeeting.meetingId.trim() : '';
      if (meetingId === '') continue;
      coveredMeetingIds.add(meetingId.toLowerCase());
      if (rawMeeting.decisionsCut === true) hasMore = true;

      const meetingTitle = sanitizeRollupText(typeof rawMeeting.title === 'string' ? rawMeeting.title : '', 200);
      const heldAt =
        typeof rawMeeting.startedAt === 'string' && rawMeeting.startedAt.trim() !== ''
          ? rawMeeting.startedAt.trim()
          : null;
      const heldDay = toVietnamCalendarDay(heldAt);
      const decisions = Array.isArray(rawMeeting.decisions) ? rawMeeting.decisions : [];

      decisions.forEach((rawText, idx) => {
        const text = sanitizeRollupText(typeof rawText === 'string' ? rawText : '', 500);
        if (text === '') return;
        const position = idx + 1;
        candidates.push({
          kind: 'decision',
          id: `${meetingId}:d:${position}`,
          meetingId,
          meetingTitle,
          heldAt,
          heldDay,
          text,
          position,
        });
      });
    }
  }

  // Only treat party decisions as complete when both newest results and history loaded cleanly
  // without truncation and every linked meeting is covered (avoids duplicate inflation while still
  // surfacing older-meeting counts when contextHistory's 5-meeting cap hid earlier party meetings).
  const loadedComplete =
    resultsLoaded &&
    (input.linkedMeetingsCount <= 1 || (historyLoaded && !hasMore && coveredMeetingIds.size >= input.linkedMeetingsCount));

  return {
    entries: sortAndDeduplicateDecisions(candidates),
    hasMore,
    loadedComplete,
  };
}

function sortAndDeduplicateDecisions(candidates: readonly RollupDecisionEntry[]): readonly RollupDecisionEntry[] {
  const sorted = [...candidates].sort((a, b) => {
    const aMs = parseTimestampMs(a.heldAt);
    const bMs = parseTimestampMs(b.heldAt);
    if (aMs !== null && bMs !== null && aMs !== bMs) return bMs - aMs;
    if (aMs !== null && bMs === null) return -1;
    if (aMs === null && bMs !== null) return 1;
    if (a.meetingId !== b.meetingId) return a.meetingId.localeCompare(b.meetingId);
    return a.position - b.position;
  });

  const seen = new Set<string>();
  const deduped: RollupDecisionEntry[] = [];
  for (const item of sorted) {
    const key = `${item.meetingId}\u0000${normalizeDedupKey(item.text)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

/**
 * Pure synthesis engine: merges published decisions + open action items across meetings
 * linked to a Contact (`party`), Deal (`deal`), or Project (`project`), and computes
 * KPI counts and Vietnam UTC+7 stalled follow-up risk signals.
 */
export function synthesizeCrossMeetingRollup(
  input: SynthesizeCrossMeetingRollupInput,
): CrossMeetingRollupResult {
  const uniqueMeetingIds = new Set<string>();
  let sumMeetingDecisions = 0;
  let sumMeetingOpenItems = 0;

  for (const m of input.meetings) {
    const id = typeof m.meetingId === 'string' ? m.meetingId.trim() : '';
    if (id === '' || uniqueMeetingIds.has(id)) continue;
    uniqueMeetingIds.add(id);
    if (typeof m.decisions === 'number' && Number.isFinite(m.decisions) && m.decisions > 0) {
      sumMeetingDecisions += Math.floor(m.decisions);
    }
    if (typeof m.openItems === 'number' && Number.isFinite(m.openItems) && m.openItems > 0) {
      sumMeetingOpenItems += Math.floor(m.openItems);
    }
  }

  const linkedMeetingsCount = uniqueMeetingIds.size;
  const linkedMeetingsCapped =
    input.kind === 'project'
      ? linkedMeetingsCount >= CROSS_MEETING_PROJECT_CAP
      : linkedMeetingsCount >= CROSS_MEETING_TARGET_CAP;

  const newestMeeting = pickNewestLinkedMeeting(input.meetings);
  const actionsNormalized = normalizeActionItems(input.openActions, input.members);
  const decisionsNormalized =
    input.kind === 'party'
      ? normalizePartyDecisions({
          targetId: input.targetId,
          linkedMeetingsCount,
          newestMeeting,
          partyContextHistory: input.partyContextHistory,
          newestMeetingResults: input.newestMeetingResults,
        })
      : normalizeRegisterDecisions(input.decisionsRegister);

  const totalOpen =
    actionsNormalized.totalOpen !== null ? actionsNormalized.totalOpen : sumMeetingOpenItems;
  const overdueCount = actionsNormalized.overdueCount ?? 0;
  const publishedDecisionsCount = decisionsNormalized.loadedComplete
    ? decisionsNormalized.entries.length
    : Math.max(decisionsNormalized.entries.length, sumMeetingDecisions);

  const now = input.now ?? new Date();
  const todayVn = vietnamToday(now);
  const newestMeetingDay = newestMeeting ? toVietnamCalendarDay(newestMeeting.startedAt) : null;
  const daysSinceNewestMeeting =
    newestMeetingDay !== null ? vietnamDaysBetween(newestMeetingDay, todayVn) : null;

  const hasOverdue = overdueCount > 0;
  const hasStaleOpenFollowUp =
    totalOpen > 0 && daysSinceNewestMeeting !== null && daysSinceNewestMeeting > CROSS_MEETING_STALLED_DAYS;

  const stalledReason: CrossMeetingStalledReason =
    hasOverdue && hasStaleOpenFollowUp
      ? 'both'
      : hasOverdue
        ? 'overdue'
        : hasStaleOpenFollowUp
          ? 'stale_open'
          : null;

  return {
    metrics: {
      linkedMeetingsCount,
      linkedMeetingsCapped,
      publishedDecisionsCount,
      totalOpen,
      overdueCount,
      newestMeeting,
      newestMeetingDay,
      daysSinceNewestMeeting,
      isStalled: stalledReason !== null,
      stalledReason,
    },
    actions: actionsNormalized.entries,
    decisions: decisionsNormalized.entries,
    actionsHasMore: actionsNormalized.hasMore,
    decisionsHasMore: decisionsNormalized.hasMore,
  };
}

/** Selects and caps visible entries for the active filter tab (`actions` | `decisions` | `all`). */
export function selectRollupTabEntries(
  rollup: CrossMeetingRollupResult,
  tab: CrossMeetingRollupTab,
  limit: number = CROSS_MEETING_VISIBLE_LIMIT,
): CrossMeetingTabSelection {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : CROSS_MEETING_VISIBLE_LIMIT;

  if (tab === 'actions') {
    const visible = rollup.actions.slice(0, safeLimit);
    return {
      visible,
      totalCount: Math.max(rollup.metrics.totalOpen, rollup.actions.length),
      hasMore: rollup.actions.length > safeLimit || rollup.actionsHasMore || rollup.metrics.totalOpen > visible.length,
    };
  }

  if (tab === 'decisions') {
    const visible = rollup.decisions.slice(0, safeLimit);
    return {
      visible,
      totalCount: Math.max(rollup.metrics.publishedDecisionsCount, rollup.decisions.length),
      hasMore:
        rollup.decisions.length > safeLimit ||
        rollup.decisionsHasMore ||
        rollup.metrics.publishedDecisionsCount > visible.length,
    };
  }

  const combined: CrossMeetingTimelineEntry[] = [...rollup.actions, ...rollup.decisions];
  combined.sort((a, b) => {
    const aMs = parseTimestampMs(a.heldAt);
    const bMs = parseTimestampMs(b.heldAt);
    if (aMs !== null && bMs !== null && aMs !== bMs) return bMs - aMs;
    if (aMs !== null && bMs === null) return -1;
    if (aMs === null && bMs !== null) return 1;
    if (a.kind !== b.kind) return a.kind === 'action' ? -1 : 1;
    if (a.kind === 'action' && b.kind === 'action' && a.overdue !== b.overdue) {
      return a.overdue ? -1 : 1;
    }
    if (a.kind === 'decision' && b.kind === 'decision' && a.position !== b.position) {
      return a.position - b.position;
    }
    return a.id.localeCompare(b.id);
  });

  const visible = combined.slice(0, safeLimit);
  const totalCount = Math.max(
    combined.length,
    rollup.metrics.totalOpen + rollup.metrics.publishedDecisionsCount,
  );
  return {
    visible,
    totalCount,
    hasMore:
      combined.length > safeLimit ||
      rollup.actionsHasMore ||
      rollup.decisionsHasMore ||
      totalCount > visible.length,
  };
}
