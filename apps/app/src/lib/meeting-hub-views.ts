// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side model for the Meetings Hub Smart Views bar (#12523):
// 9 deterministic O(N) smart chips, Vietnam-timezone grouping, org+user-scoped
// Saved Views storage (cap 8) with sign-out eviction, and filtered Highlight Reel selection (cap 50).
import {
  HIGHLIGHT_REEL_MEETING_IDS_MAX,
  MEETING_PLATFORMS,
  MEETING_STATUSES,
  MEETING_VISIBILITIES,
  cleanLabelText,
  labelProblem,
  vietnamDate,
  vietnamToday,
  type MeetingListItem,
  type MeetingListLink,
  type MeetingPlatform,
  type MeetingStatus,
  type MeetingVisibility,
} from '@ludy/kernel-contract';
import {
  EMPTY_MEETING_FILTER,
  type MeetingDateRangeFilter,
  type MeetingListFilter,
  type MeetingMediaFilter,
  type MeetingSort,
} from './meetings-list.ts';

export const MEETING_SMART_CHIPS = [
  'all',
  'mine',
  'open_actions',
  'high_priority_followup',
  'needs_attention',
  'linked_crm',
  'linked_project',
  'unlinked',
  'expiring_audio',
] as const;
export type MeetingSmartChip = (typeof MEETING_SMART_CHIPS)[number];

export const MEETING_HUB_GROUP_MODES = ['none', 'date_bucket', 'link_status'] as const;
export type MeetingHubGroupBy = (typeof MEETING_HUB_GROUP_MODES)[number];

export type MeetingHubGroupKey =
  | 'all'
  | 'today'
  | 'last_7_days'
  | 'this_month'
  | 'earlier'
  | 'linked'
  | 'unlinked';

export type HubViewsLocale = 'vi' | 'en';

export const MEETING_HUB_VIEWS_STORAGE_PREFIX = 'ludy:meetings:hub-views:';
export const MEETING_HUB_SAVED_VIEWS_MAX = 8;
export const MEETING_HUB_SAVED_VIEW_NAME_MAX = 60;
export const MEETING_EXPIRING_AUDIO_WINDOW_DAYS = 7;

const DAY_MS = 86_400_000;
const SCOPE_SEGMENT_MAX = 64;
const SEARCH_MAX_CHARS = 200;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EN_LOCALE_RE = /^en(?:-|$)/i;

const MEDIA_FILTERS: readonly Exclude<MeetingMediaFilter, 'all'>[] = ['audio', 'video', 'transcript'];
const DATE_RANGE_FILTERS: readonly Exclude<MeetingDateRangeFilter, 'all'>[] = ['7d', '30d', 'this_month'];
const SORT_MODES: readonly MeetingSort[] = ['started_desc', 'started_asc', 'title_asc', 'duration_desc'];
const ATTENTION_STATUSES = new Set(['error', 'failed', 'stalled']);

export interface HubViewsStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export interface MeetingSmartChipOptions {
  readonly currentUserId?: string | null | undefined;
  readonly now?: Date | undefined;
}

export interface MeetingSmartChipCounts {
  readonly all: number;
  readonly mine: number;
  readonly open_actions: number;
  readonly high_priority_followup: number;
  readonly needs_attention: number;
  readonly linked_crm: number;
  readonly linked_project: number;
  readonly unlinked: number;
  readonly expiring_audio: number;
}

export interface MeetingHubGroup<T extends MeetingListItem = MeetingListItem> {
  readonly key: MeetingHubGroupKey;
  readonly items: readonly T[];
}

export interface MeetingHubSavedViewFilters {
  readonly search?: string | undefined;
  readonly status?: MeetingStatus | 'all' | undefined;
  readonly visibility?: MeetingVisibility | 'all' | undefined;
  readonly media?: MeetingMediaFilter | undefined;
  readonly platform?: MeetingPlatform | 'all' | undefined;
  readonly label?: string | undefined;
  readonly partyId?: string | undefined;
  readonly dealId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly mineOnly?: boolean | undefined;
  readonly hasOpenActions?: boolean | undefined;
  readonly dateRange?: MeetingDateRangeFilter | undefined;
  readonly sort?: MeetingSort | undefined;
}

export interface MeetingHubSavedView {
  readonly id: string;
  readonly name: string;
  readonly chip: MeetingSmartChip;
  readonly groupBy: MeetingHubGroupBy;
  readonly filters: MeetingHubSavedViewFilters;
  readonly createdAt: string;
}

export type SaveMeetingHubViewError =
  | 'missing_scope'
  | 'empty_name'
  | 'duplicate_name'
  | 'limit_reached'
  | 'storage_unavailable';

export type SaveMeetingHubViewResult =
  | { readonly ok: true; readonly view: MeetingHubSavedView; readonly views: readonly MeetingHubSavedView[] }
  | { readonly ok: false; readonly reason: SaveMeetingHubViewError; readonly views: readonly MeetingHubSavedView[] };

export interface FilteredReelSelection {
  readonly meetingIds: readonly string[];
  readonly meetingIdsParam: string;
  readonly totalMatching: number;
  readonly capped: boolean;
}

export interface MeetingHubViewsCopy {
  readonly regionLabel: string;
  readonly smartChipsGroupLabel: string;
  readonly chips: Record<MeetingSmartChip, string>;
  readonly groupByLabel: string;
  readonly groupModes: Record<MeetingHubGroupBy, string>;
  readonly groupHeadings: Record<Exclude<MeetingHubGroupKey, 'all'>, string>;
  readonly savedViewsLabel: string;
  readonly saveViewTrigger: (count: number, max: number) => string;
  readonly saveViewTitle: string;
  readonly saveViewNameLabel: string;
  readonly saveViewNamePlaceholder: string;
  readonly saveViewSubmit: string;
  readonly saveViewCounter: (count: number, max: number) => string;
  readonly saveViewLimitHint: (max: number) => string;
  readonly saveViewSignInRequired: string;
  readonly saveViewEmptyList: string;
  readonly savedSuccess: (name: string) => string;
  readonly deletedSuccess: (name: string) => string;
  readonly deleteSavedViewAria: (name: string) => string;
  readonly applySavedViewAria: (name: string) => string;
  readonly saveErrors: Record<SaveMeetingHubViewError, string>;
  readonly compileReelLabel: (selected: number, total: number, capped: boolean) => string;
  readonly compileReelAria: (selected: number, total: number, capped: boolean) => string;
  readonly compileReelEmptyLabel: string;
  readonly groupCountSuffix: (count: number) => string;
}

export const MEETING_HUB_VIEWS_COPY: Record<HubViewsLocale, MeetingHubViewsCopy> = {
  vi: {
    regionLabel: 'Bộ lọc thông minh và chế độ xem cuộc họp',
    smartChipsGroupLabel: 'Thẻ lọc thông minh cuộc họp',
    chips: {
      all: 'Tất cả',
      mine: 'Của tôi',
      open_actions: 'Có việc cần làm',
      high_priority_followup: 'Cần theo sát',
      needs_attention: 'Cần kiểm tra',
      linked_crm: 'Gắn CRM',
      linked_project: 'Gắn Dự án',
      unlinked: 'Chưa gắn hồ sơ',
      expiring_audio: 'Audio sắp hết hạn',
    },
    groupByLabel: 'Nhóm danh sách cuộc họp',
    groupModes: {
      none: 'Không nhóm',
      date_bucket: 'Theo thời gian',
      link_status: 'Theo hồ sơ gắn',
    },
    groupHeadings: {
      today: 'Hôm nay',
      last_7_days: '7 ngày qua',
      this_month: 'Tháng này',
      earlier: 'Trước đó',
      linked: 'Đã gắn CRM / Dự án',
      unlinked: 'Chưa gắn hồ sơ',
    },
    savedViewsLabel: 'Chế độ xem đã lưu',
    saveViewTrigger: (count, max) => `Lưu chế độ xem (${count}/${max})`,
    saveViewTitle: 'Chế độ xem đã lưu',
    saveViewNameLabel: 'Tên chế độ xem',
    saveViewNamePlaceholder: 'Ví dụ: Họp khách hàng cần theo sát',
    saveViewSubmit: 'Lưu chế độ xem hiện tại',
    saveViewCounter: (count, max) => `Đã lưu ${count}/${max} chế độ xem cho tài khoản này.`,
    saveViewLimitHint: (max) => `Đã đạt giới hạn ${max} chế độ xem. Hãy xóa bớt một chế độ xem để lưu thêm.`,
    saveViewSignInRequired: 'Đang xác định tài khoản để lưu chế độ xem riêng.',
    saveViewEmptyList: 'Chưa có chế độ xem nào được lưu.',
    savedSuccess: (name) => `Đã lưu chế độ xem "${name}".`,
    deletedSuccess: (name) => `Đã xóa chế độ xem "${name}".`,
    deleteSavedViewAria: (name) => `Xóa chế độ xem ${name}`,
    applySavedViewAria: (name) => `Áp dụng chế độ xem ${name}`,
    saveErrors: {
      missing_scope: 'Chưa xác định được không gian làm việc hoặc tài khoản để lưu.',
      empty_name: 'Vui lòng nhập tên cho chế độ xem.',
      duplicate_name: 'Tên chế độ xem này đã tồn tại.',
      limit_reached: 'Đã đạt giới hạn 8 chế độ xem đã lưu. Hãy xóa bớt trước khi lưu thêm.',
      storage_unavailable: 'Không thể lưu trên trình duyệt này (có thể đang ở chế độ riêng tư hoặc đầy bộ nhớ).',
    },
    compileReelLabel: (selected, total, capped) =>
      capped ? `Tạo tuyển tập (${selected}/${total})` : `Tạo tuyển tập (${selected})`,
    compileReelAria: (selected, total, capped) =>
      capped
        ? `Tạo tuyển tập nổi bật từ ${selected} cuộc họp đầu tiên trong ${total} cuộc họp đang lọc`
        : `Tạo tuyển tập nổi bật từ ${selected} cuộc họp đang lọc`,
    compileReelEmptyLabel: 'Tạo tuyển tập nổi bật',
    groupCountSuffix: (count) => `${count} cuộc họp`,
  },
  en: {
    regionLabel: 'Smart meeting filters and saved views',
    smartChipsGroupLabel: 'Smart meeting filter chips',
    chips: {
      all: 'All',
      mine: 'Mine',
      open_actions: 'Open actions',
      high_priority_followup: 'Needs follow-up',
      needs_attention: 'Needs attention',
      linked_crm: 'Linked CRM',
      linked_project: 'Linked Project',
      unlinked: 'Unlinked',
      expiring_audio: 'Audio expiring soon',
    },
    groupByLabel: 'Group meetings list',
    groupModes: {
      none: 'No grouping',
      date_bucket: 'By date',
      link_status: 'By link status',
    },
    groupHeadings: {
      today: 'Today',
      last_7_days: 'Last 7 days',
      this_month: 'This month',
      earlier: 'Earlier',
      linked: 'Linked to CRM / Project',
      unlinked: 'Unlinked',
    },
    savedViewsLabel: 'Saved views',
    saveViewTrigger: (count, max) => `Saved views (${count}/${max})`,
    saveViewTitle: 'Saved views',
    saveViewNameLabel: 'View name',
    saveViewNamePlaceholder: 'Example: Customer follow-ups',
    saveViewSubmit: 'Save current view',
    saveViewCounter: (count, max) => `${count}/${max} saved views for this account.`,
    saveViewLimitHint: (max) => `Limit of ${max} saved views reached. Delete an existing view before saving another.`,
    saveViewSignInRequired: 'Resolving account context before saving personal views.',
    saveViewEmptyList: 'No saved views yet.',
    savedSuccess: (name) => `Saved view "${name}".`,
    deletedSuccess: (name) => `Deleted view "${name}".`,
    deleteSavedViewAria: (name) => `Delete saved view ${name}`,
    applySavedViewAria: (name) => `Apply saved view ${name}`,
    saveErrors: {
      missing_scope: 'Workspace or account context is unavailable for saving views.',
      empty_name: 'Please enter a name for this view.',
      duplicate_name: 'A saved view with this name already exists.',
      limit_reached: 'Limit of 8 saved views reached. Delete one before adding another.',
      storage_unavailable: 'Could not save to browser storage (private mode or quota full).',
    },
    compileReelLabel: (selected, total, capped) =>
      capped ? `Compile reel (${selected}/${total})` : `Compile reel (${selected})`,
    compileReelAria: (selected, total, capped) =>
      capped
        ? `Compile highlight reel from the first ${selected} of ${total} filtered meetings`
        : `Compile highlight reel from ${selected} filtered meetings`,
    compileReelEmptyLabel: 'Compile filtered reel',
    groupCountSuffix: (count) => (count === 1 ? '1 meeting' : `${count} meetings`),
  },
};

export function resolveHubViewsLocale(rawLocale: string | null | undefined): HubViewsLocale {
  return typeof rawLocale === 'string' && EN_LOCALE_RE.test(rawLocale.trim()) ? 'en' : 'vi';
}

export function getMeetingHubViewsCopy(locale: HubViewsLocale): MeetingHubViewsCopy {
  return MEETING_HUB_VIEWS_COPY[locale];
}

function isStrippedCodePoint(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x061c ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    code === 0xfeff ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function stripUnsafeChars(raw: string): string {
  let out = '';
  for (const ch of raw) {
    if (!isStrippedCodePoint(ch.codePointAt(0) ?? 0)) out += ch;
  }
  return out;
}

function normalizedId(raw: unknown): string {
  return typeof raw === 'string' ? stripUnsafeChars(raw).trim().toLowerCase() : '';
}

function sanitizeUuid(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = stripUnsafeChars(raw).trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

function validClock(now?: Date | undefined): Date {
  return now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
}

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDay}T00:00:00Z`);
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function parseIsoDateDay(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const direct = ISO_DAY_RE.exec(trimmed);
  if (direct) {
    const year = Number(direct[1]);
    const month = Number(direct[2]);
    const day = Number(direct[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() === year &&
      check.getUTCMonth() === month - 1 &&
      check.getUTCDate() === day
    ) {
      return trimmed;
    }
    return null;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return vietnamDate(new Date(parsed));
}

function validLinksOf(meeting: MeetingListItem): readonly MeetingListLink[] {
  if (!Array.isArray(meeting.links) || meeting.links.length === 0) return [];
  const valid: MeetingListLink[] = [];
  for (const link of meeting.links) {
    if (!link || typeof link !== 'object') continue;
    if (link.kind !== 'party' && link.kind !== 'deal' && link.kind !== 'project') continue;
    if (normalizedId(link.id) === '') continue;
    valid.push(link);
  }
  return valid;
}

/**
 * Resolves CRM/Project link presence using server aggregate flags (`hasCrmLink`, `hasProjectLink`)
 * when provided (#12554), falling back cleanly to the capped `links` array when undefined.
 */
function linkPresenceOf(meeting: MeetingListItem): {
  readonly hasCrm: boolean;
  readonly hasProject: boolean;
  readonly hasAny: boolean;
} {
  const hasCrmFlag = typeof meeting.hasCrmLink === 'boolean' ? meeting.hasCrmLink : undefined;
  const hasProjectFlag = typeof meeting.hasProjectLink === 'boolean' ? meeting.hasProjectLink : undefined;
  let hasCrm = hasCrmFlag ?? false;
  let hasProject = hasProjectFlag ?? false;
  if (hasCrmFlag === undefined || hasProjectFlag === undefined) {
    for (const link of validLinksOf(meeting)) {
      if (hasCrmFlag === undefined && (link.kind === 'party' || link.kind === 'deal')) hasCrm = true;
      else if (hasProjectFlag === undefined && link.kind === 'project') hasProject = true;
    }
  }
  return {
    hasCrm,
    hasProject,
    hasAny: hasCrm || hasProject,
  };
}

function finiteOpenActionCount(meeting: MeetingListItem): number {
  const count = meeting.openActionCount;
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function isAttentionStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  return ATTENTION_STATUSES.has(status.trim().toLowerCase());
}

function isExpiringAudioDay(meeting: MeetingListItem, today: string, maxDay: string): boolean {
  if (meeting.hasAudio !== true) return false;
  const retentionDay = parseIsoDateDay(meeting.audioRetentionDate);
  if (retentionDay === null) return false;
  return retentionDay >= today && retentionDay <= maxDay;
}

interface ChipEvalContext {
  readonly currentUserId: string;
  readonly today: string;
  readonly maxExpiringDay: string;
}

function createChipEvalContext(options?: MeetingSmartChipOptions): ChipEvalContext {
  const today = vietnamToday(validClock(options?.now));
  return {
    currentUserId: normalizedId(options?.currentUserId),
    today,
    maxExpiringDay: shiftIsoDay(today, MEETING_EXPIRING_AUDIO_WINDOW_DAYS),
  };
}

function matchesChipWithContext(
  meeting: MeetingListItem,
  chip: MeetingSmartChip,
  ctx: ChipEvalContext,
): boolean {
  if (chip === 'all') return true;
  if (chip === 'mine') {
    return ctx.currentUserId !== '' && normalizedId(meeting.recorderUserId) === ctx.currentUserId;
  }
  if (chip === 'open_actions') {
    return finiteOpenActionCount(meeting) > 0;
  }
  if (chip === 'high_priority_followup') {
    return finiteOpenActionCount(meeting) >= 3;
  }
  if (chip === 'needs_attention') {
    if (isAttentionStatus(meeting.status)) return true;
    return finiteOpenActionCount(meeting) > 0 && !linkPresenceOf(meeting).hasAny;
  }
  if (chip === 'linked_crm') {
    return linkPresenceOf(meeting).hasCrm;
  }
  if (chip === 'linked_project') {
    return linkPresenceOf(meeting).hasProject;
  }
  if (chip === 'unlinked') {
    return !linkPresenceOf(meeting).hasAny;
  }
  return isExpiringAudioDay(meeting, ctx.today, ctx.maxExpiringDay);
}

/** Tests whether a single meeting matches the chosen smart chip. */
export function matchesMeetingSmartChip(
  meeting: MeetingListItem,
  chip: MeetingSmartChip,
  options?: MeetingSmartChipOptions,
): boolean {
  return matchesChipWithContext(meeting, chip, createChipEvalContext(options));
}

/** Filters meetings by the active smart chip, preserving input order. */
export function filterMeetingsBySmartChip<T extends MeetingListItem>(
  meetings: readonly T[],
  chip: MeetingSmartChip,
  options?: MeetingSmartChipOptions,
): T[] {
  if (!Array.isArray(meetings) || meetings.length === 0) return [];
  if (chip === 'all') return [...meetings];
  const ctx = createChipEvalContext(options);
  return meetings.filter((meeting) => matchesChipWithContext(meeting, chip, ctx));
}

/** Computes live counts for all 9 smart chips in a single O(N) pass over the meetings list. */
export function computeSmartChipCounts(
  meetings: readonly (MeetingListItem | null | undefined)[] | null | undefined,
  options?: MeetingSmartChipOptions,
): MeetingSmartChipCounts {
  let all = 0;
  let mine = 0;
  let openActions = 0;
  let highPriorityFollowup = 0;
  let needsAttention = 0;
  let linkedCrm = 0;
  let linkedProject = 0;
  let unlinked = 0;
  let expiringAudio = 0;

  if (!Array.isArray(meetings) || meetings.length === 0) {
    return {
      all,
      mine,
      open_actions: openActions,
      high_priority_followup: highPriorityFollowup,
      needs_attention: needsAttention,
      linked_crm: linkedCrm,
      linked_project: linkedProject,
      unlinked,
      expiring_audio: expiringAudio,
    };
  }

  const ctx = createChipEvalContext(options);

  for (const meeting of meetings) {
    if (!meeting || typeof meeting !== 'object') continue;
    all += 1;

    if (ctx.currentUserId !== '' && normalizedId(meeting.recorderUserId) === ctx.currentUserId) {
      mine += 1;
    }

    const openCount = finiteOpenActionCount(meeting);
    if (openCount > 0) {
      openActions += 1;
      if (openCount >= 3) highPriorityFollowup += 1;
    }

    const { hasCrm, hasProject, hasAny } = linkPresenceOf(meeting);
    if (hasCrm) linkedCrm += 1;
    if (hasProject) linkedProject += 1;
    if (!hasAny) unlinked += 1;

    if (isAttentionStatus(meeting.status) || (openCount > 0 && !hasAny)) {
      needsAttention += 1;
    }

    if (isExpiringAudioDay(meeting, ctx.today, ctx.maxExpiringDay)) {
      expiringAudio += 1;
    }
  }

  return {
    all,
    mine,
    open_actions: openActions,
    high_priority_followup: highPriorityFollowup,
    needs_attention: needsAttention,
    linked_crm: linkedCrm,
    linked_project: linkedProject,
    unlinked,
    expiring_audio: expiringAudio,
  };
}

function meetingTimestampMs(meeting: MeetingListItem): number {
  const started = typeof meeting.startedAt === 'string' ? Date.parse(meeting.startedAt) : Number.NaN;
  if (Number.isFinite(started)) return started;
  return typeof meeting.createdAt === 'string' ? Date.parse(meeting.createdAt) : Number.NaN;
}

/**
 * Groups filtered meetings by `none`, `date_bucket` (Vietnam calendar: today / last 7 days / this month / earlier),
 * or `link_status` (linked to CRM/Project vs unlinked). Preserves relative item order and omits empty groups.
 */
export function groupMeetingsForHub<T extends MeetingListItem>(
  meetings: readonly T[],
  groupBy: MeetingHubGroupBy,
  options?: { readonly now?: Date | undefined },
): MeetingHubGroup<T>[] {
  if (!Array.isArray(meetings) || meetings.length === 0) return [];
  if (groupBy === 'none') {
    return [{ key: 'all', items: [...meetings] }];
  }
  if (groupBy === 'link_status') {
    const linked: T[] = [];
    const unlinked: T[] = [];
    for (const m of meetings) {
      if (linkPresenceOf(m).hasAny) linked.push(m);
      else unlinked.push(m);
    }
    const groups: MeetingHubGroup<T>[] = [];
    if (linked.length > 0) groups.push({ key: 'linked', items: linked });
    if (unlinked.length > 0) groups.push({ key: 'unlinked', items: unlinked });
    return groups;
  }

  const today = vietnamToday(validClock(options?.now));
  const sevenDaysAgo = shiftIsoDay(today, -6);
  const monthStart = `${today.slice(0, 7)}-01`;
  const buckets: Record<'today' | 'last_7_days' | 'this_month' | 'earlier', T[]> = {
    today: [],
    last_7_days: [],
    this_month: [],
    earlier: [],
  };

  for (const m of meetings) {
    const ms = meetingTimestampMs(m);
    if (!Number.isFinite(ms)) {
      buckets.earlier.push(m);
      continue;
    }
    const day = vietnamDate(new Date(ms));
    if (day >= today) {
      buckets.today.push(m);
    } else if (day >= sevenDaysAgo) {
      buckets.last_7_days.push(m);
    } else if (day >= monthStart) {
      buckets.this_month.push(m);
    } else {
      buckets.earlier.push(m);
    }
  }

  const order: readonly ('today' | 'last_7_days' | 'this_month' | 'earlier')[] = [
    'today',
    'last_7_days',
    'this_month',
    'earlier',
  ];
  const groups: MeetingHubGroup<T>[] = [];
  for (const key of order) {
    if (buckets[key].length > 0) {
      groups.push({ key, items: buckets[key] });
    }
  }
  return groups;
}

/**
 * Builds the filtered Highlight Reel selection from the currently visible meetings,
 * deduplicating valid UUIDs and capping at `HIGHLIGHT_REEL_MEETING_IDS_MAX` (50).
 */
export function buildFilteredReelSelection(
  meetings: readonly Pick<MeetingListItem, 'id'>[],
  maxIds = HIGHLIGHT_REEL_MEETING_IDS_MAX,
): FilteredReelSelection {
  if (!Array.isArray(meetings) || meetings.length === 0) {
    return { meetingIds: [], meetingIdsParam: '', totalMatching: 0, capped: false };
  }
  const cap =
    typeof maxIds === 'number' && Number.isInteger(maxIds) && maxIds >= 1
      ? Math.min(maxIds, HIGHLIGHT_REEL_MEETING_IDS_MAX)
      : HIGHLIGHT_REEL_MEETING_IDS_MAX;
  const seen = new Set<string>();
  const allUniqueIds: string[] = [];
  for (const item of meetings) {
    const id = sanitizeUuid(item?.id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    allUniqueIds.push(id);
  }
  const selected = allUniqueIds.slice(0, cap);
  return {
    meetingIds: selected,
    meetingIdsParam: selected.join(','),
    totalMatching: allUniqueIds.length,
    capped: allUniqueIds.length > selected.length,
  };
}

/** Sanitizes an org slug or user ID segment for localStorage key isolation. Returns '' when unusable. */
export function sanitizeHubViewScopeSegment(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripUnsafeChars(raw)
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, SCOPE_SEGMENT_MAX);
}

/**
 * Builds the org+user-scoped localStorage key (`ludy:meetings:hub-views:<safeOrgSlug>:<safeUserId>`).
 * Returns `null` when either orgSlug or userId is missing so personal views never fall back to a shared key.
 */
export function buildMeetingHubViewsStorageKey(
  orgSlug: unknown,
  userId: unknown,
): string | null {
  const safeOrg = sanitizeHubViewScopeSegment(orgSlug);
  const safeUser = sanitizeHubViewScopeSegment(userId);
  if (safeOrg === '' || safeUser === '') return null;
  return `${MEETING_HUB_VIEWS_STORAGE_PREFIX}${safeOrg}:${safeUser}`;
}

export function sanitizeSavedViewName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripUnsafeChars(raw.replace(/[\t\r\n]+/g, ' '))
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, MEETING_HUB_SAVED_VIEW_NAME_MAX).join('').trim();
}

function isMeetingSmartChip(raw: unknown): raw is MeetingSmartChip {
  return typeof raw === 'string' && (MEETING_SMART_CHIPS as readonly string[]).includes(raw);
}

function isMeetingHubGroupBy(raw: unknown): raw is MeetingHubGroupBy {
  return typeof raw === 'string' && (MEETING_HUB_GROUP_MODES as readonly string[]).includes(raw);
}

function pickAllowlisted<T extends string>(raw: unknown, allowed: readonly T[]): T | undefined {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw.trim())
    ? (raw.trim() as T)
    : undefined;
}

function sanitizeSearchText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = stripUnsafeChars(raw.replace(/[\t\r\n]+/g, ' '));
  const out = Array.from(cleaned.trim()).slice(0, SEARCH_MAX_CHARS).join('').trim();
  return out !== '' ? out : undefined;
}

function sanitizeLabelValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = stripUnsafeChars(raw.replace(/[\t\r\n]+/g, ' '));
  return labelProblem(cleaned) === null ? cleanLabelText(cleaned) : undefined;
}

function sanitizeSavedViewFilters(raw: unknown): MeetingHubSavedViewFilters {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: {
    search?: string;
    status?: MeetingStatus | 'all';
    visibility?: MeetingVisibility | 'all';
    media?: MeetingMediaFilter;
    platform?: MeetingPlatform | 'all';
    label?: string;
    partyId?: string;
    dealId?: string;
    projectId?: string;
    mineOnly?: boolean;
    hasOpenActions?: boolean;
    dateRange?: MeetingDateRangeFilter;
    sort?: MeetingSort;
  } = {};

  const search = sanitizeSearchText(record.search);
  if (search !== undefined) out.search = search;

  const status = pickAllowlisted(record.status, MEETING_STATUSES);
  if (status !== undefined) out.status = status;

  const visibility = pickAllowlisted(record.visibility, MEETING_VISIBILITIES);
  if (visibility !== undefined) out.visibility = visibility;

  const media = pickAllowlisted(record.media, MEDIA_FILTERS);
  if (media !== undefined) out.media = media;

  const platform = pickAllowlisted(record.platform, MEETING_PLATFORMS);
  if (platform !== undefined) out.platform = platform;

  const label = sanitizeLabelValue(record.label);
  if (label !== undefined && label !== '') out.label = label;

  const partyId = sanitizeUuid(record.partyId);
  if (partyId !== '') out.partyId = partyId;

  const dealId = sanitizeUuid(record.dealId);
  if (dealId !== '') out.dealId = dealId;

  const projectId = sanitizeUuid(record.projectId);
  if (projectId !== '') out.projectId = projectId;

  if (record.mineOnly === true) out.mineOnly = true;
  if (record.hasOpenActions === true) out.hasOpenActions = true;

  const dateRange = pickAllowlisted(record.dateRange, DATE_RANGE_FILTERS);
  if (dateRange !== undefined) out.dateRange = dateRange;

  const sort = pickAllowlisted(record.sort, SORT_MODES);
  if (sort !== undefined && sort !== 'started_desc') out.sort = sort;

  return out;
}

/** Captures active filter + sort values into a compact sanitized snapshot for a Saved View. */
export function snapshotMeetingFilterForSavedView(
  filter: MeetingListFilter,
  sort: MeetingSort,
): MeetingHubSavedViewFilters {
  return sanitizeSavedViewFilters({ ...filter, sort });
}

/** Expands a Saved View's stored filters onto `EMPTY_MEETING_FILTER` safely. */
export function applySavedViewFilters(
  filters: MeetingHubSavedViewFilters | null | undefined,
): MeetingListFilter {
  const safe = sanitizeSavedViewFilters(filters);
  return {
    ...EMPTY_MEETING_FILTER,
    search: safe.search ?? '',
    status: safe.status ?? 'all',
    visibility: safe.visibility ?? 'all',
    media: safe.media ?? 'all',
    platform: safe.platform ?? 'all',
    label: safe.label ?? '',
    partyId: safe.partyId ?? '',
    dealId: safe.dealId ?? '',
    projectId: safe.projectId ?? '',
    mineOnly: safe.mineOnly === true,
    hasOpenActions: safe.hasOpenActions === true,
    dateRange: safe.dateRange ?? 'all',
  };
}

function defaultStorage(): HubViewsStorageLike | null {
  try {
    const store = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined;
    return store && typeof store.getItem === 'function' && typeof store.setItem === 'function'
      ? store
      : null;
  } catch {
    return null;
  }
}

const trackedStorageKeys = new Set<string>();

function sanitizeStoredView(raw: unknown): MeetingHubSavedView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = sanitizeHubViewScopeSegment(record.id);
  const name = sanitizeSavedViewName(record.name);
  if (id === '' || name === '') return null;
  if (!isMeetingSmartChip(record.chip)) return null;
  if (!isMeetingHubGroupBy(record.groupBy)) return null;
  const createdAtRaw = typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt))
    ? record.createdAt
    : new Date(0).toISOString();
  return Object.freeze({
    id,
    name,
    chip: record.chip,
    groupBy: record.groupBy,
    filters: Object.freeze(sanitizeSavedViewFilters(record.filters)),
    createdAt: createdAtRaw,
  });
}

/** Reads and defensively validates Saved Views for `orgSlug` + `userId` from localStorage. */
export function readMeetingHubSavedViews(
  orgSlug: unknown,
  userId: unknown,
  storage?: HubViewsStorageLike | null,
): MeetingHubSavedView[] {
  const key = buildMeetingHubViewsStorageKey(orgSlug, userId);
  if (key === null) return [];
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return [];

  let raw: string | null = null;
  try {
    raw = store.getItem(key);
  } catch {
    return [];
  }
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  trackedStorageKeys.add(key);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const views: MeetingHubSavedView[] = [];
  for (const item of parsed) {
    if (views.length >= MEETING_HUB_SAVED_VIEWS_MAX) break;
    const view = sanitizeStoredView(item);
    if (view === null) continue;
    const nameKey = view.name.toLowerCase();
    if (seenIds.has(view.id) || seenNames.has(nameKey)) continue;
    seenIds.add(view.id);
    seenNames.add(nameKey);
    views.push(view);
  }
  return views;
}

function writeMeetingHubSavedViews(
  key: string,
  views: readonly MeetingHubSavedView[],
  storage?: HubViewsStorageLike | null,
): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  const capped = views.slice(0, MEETING_HUB_SAVED_VIEWS_MAX);
  try {
    if (capped.length === 0 && typeof store.removeItem === 'function') {
      store.removeItem(key);
      trackedStorageKeys.delete(key);
    } else {
      store.setItem(key, JSON.stringify(capped));
      trackedStorageKeys.add(key);
    }
    return true;
  } catch {
    return false;
  }
}

function generateViewId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fall back to timestamp + random suffix below.
  }
  return `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Validates, caps (max 8), and persists a new Saved View for `orgSlug` + `userId`. */
export function saveMeetingHubView(params: {
  readonly orgSlug: unknown;
  readonly userId: unknown;
  readonly name: string;
  readonly chip: MeetingSmartChip;
  readonly groupBy: MeetingHubGroupBy;
  readonly filter: MeetingListFilter;
  readonly sort: MeetingSort;
  readonly now?: Date | undefined;
  readonly storage?: HubViewsStorageLike | null | undefined;
}): SaveMeetingHubViewResult {
  const key = buildMeetingHubViewsStorageKey(params.orgSlug, params.userId);
  if (key === null) {
    return { ok: false, reason: 'missing_scope', views: [] };
  }
  const existing = readMeetingHubSavedViews(params.orgSlug, params.userId, params.storage);
  const cleanName = sanitizeSavedViewName(params.name);
  if (cleanName === '') {
    return { ok: false, reason: 'empty_name', views: existing };
  }
  if (existing.some((v) => v.name.toLowerCase() === cleanName.toLowerCase())) {
    return { ok: false, reason: 'duplicate_name', views: existing };
  }
  if (existing.length >= MEETING_HUB_SAVED_VIEWS_MAX) {
    return { ok: false, reason: 'limit_reached', views: existing };
  }

  const chip: MeetingSmartChip = isMeetingSmartChip(params.chip) ? params.chip : 'all';
  const groupBy: MeetingHubGroupBy = isMeetingHubGroupBy(params.groupBy) ? params.groupBy : 'none';
  const view: MeetingHubSavedView = Object.freeze({
    id: generateViewId(),
    name: cleanName,
    chip,
    groupBy,
    filters: Object.freeze(snapshotMeetingFilterForSavedView(params.filter, params.sort)),
    createdAt: validClock(params.now).toISOString(),
  });
  const next = [...existing, view];
  const wrote = writeMeetingHubSavedViews(key, next, params.storage);
  if (!wrote) {
    return { ok: false, reason: 'storage_unavailable', views: existing };
  }
  return { ok: true, view, views: next };
}

export type DeleteMeetingHubViewResult =
  | { readonly ok: true; readonly views: readonly MeetingHubSavedView[] }
  | { readonly ok: false; readonly reason: 'missing_scope' | 'storage_unavailable'; readonly views: readonly MeetingHubSavedView[] };

/** Deletes a Saved View by ID for `orgSlug` + `userId`, keeping existing views intact if storage write fails. */
export function deleteMeetingHubSavedView(
  orgSlug: unknown,
  userId: unknown,
  viewId: string,
  storage?: HubViewsStorageLike | null,
): DeleteMeetingHubViewResult {
  const key = buildMeetingHubViewsStorageKey(orgSlug, userId);
  if (key === null) return { ok: false, reason: 'missing_scope', views: [] };
  const existing = readMeetingHubSavedViews(orgSlug, userId, storage);
  const next = existing.filter((v) => v.id !== viewId);
  if (next.length === existing.length) return { ok: true, views: existing };
  const wrote = writeMeetingHubSavedViews(key, next, storage);
  if (!wrote) {
    return { ok: false, reason: 'storage_unavailable', views: existing };
  }
  return { ok: true, views: next };
}

/**
 * Evicts every `ludy:meetings:hub-views:*` entry from localStorage (called on sign-out).
 * Scans live storage keys first before deleting so index shifting cannot skip entries.
 */
export function clearAllMeetingHubSavedViews(storage?: HubViewsStorageLike | null): number {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store || typeof store.removeItem !== 'function') {
    trackedStorageKeys.clear();
    return 0;
  }
  const toRemove = new Set<string>(trackedStorageKeys);
  try {
    if (typeof store.length === 'number' && typeof store.key === 'function') {
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (typeof k === 'string' && k.startsWith(MEETING_HUB_VIEWS_STORAGE_PREFIX)) {
          toRemove.add(k);
        }
      }
    }
  } catch {
    // Fall back to tracked keys if enumeration throws.
  }
  let removed = 0;
  for (const k of toRemove) {
    try {
      let existed = true;
      if (typeof store.getItem === 'function') {
        try {
          existed = store.getItem(k) !== null;
        } catch {
          existed = true;
        }
      }
      store.removeItem(k);
      if (existed) removed += 1;
    } catch {
      // Ignore storage errors during sign-out teardown.
    }
  }
  trackedStorageKeys.clear();
  return removed;
}

/**
 * Subscribes a mounted Meetings Hub view to sign-out notifications so in-memory React state
 * resets alongside the synchronous localStorage eviction run by `defaultSignedOutCleanup` / `signOut`.
 */
export function subscribeMeetingHubViewsSignOut(
  onSignedOut: () => void,
  options?: {
    readonly subscribeSignedOut?: ((cb: () => void) => () => void) | undefined;
    readonly loadSubscriber?: (() => Promise<((cb: () => void) => () => void) | null | undefined>) | undefined;
    readonly storage?: HubViewsStorageLike | null | undefined;
  },
): () => void {
  let active = true;
  let unsubscribe: (() => void) | null = null;
  const handleSignedOut = () => {
    clearAllMeetingHubSavedViews(options?.storage);
    onSignedOut();
  };

  if (typeof options?.subscribeSignedOut === 'function') {
    unsubscribe = options.subscribeSignedOut(handleSignedOut);
    return () => {
      active = false;
      unsubscribe?.();
    };
  }

  if (typeof window === 'undefined' || typeof options?.loadSubscriber !== 'function') {
    return () => {
      active = false;
    };
  }

  void options
    .loadSubscriber()
    .then((subscribe) => {
      if (!active || typeof subscribe !== 'function') return;
      unsubscribe = subscribe(handleSignedOut);
    })
    .catch(() => {
      // Ignore partial module mocks in isolated tests that do not expose full auth exports.
    });

  return () => {
    active = false;
    unsubscribe?.();
  };
}
