// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe model for Mobile Meeting Detail Context Bridge, Action Triage & Quick Share Parity (#12687, Initiative 4G-3).
// Zero ES2018 Unicode property escapes, zero regex lookbehinds, zero em/en dashes, zero LLM calls, 100% offline/AI-off compatible.

import { normalizeServerUrl, serverAllowed, type ServerPolicy } from '../../config.ts';
import type { Locale } from '../approvals/format.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
  isUnicodeControlOrFormat,
  sanitizeHermesDisplayLine,
} from './hermes-unicode.ts';
import {
  canManageMeetingLinks,
  canViewMeetingLinks,
  formatActionItemDue,
  type MeetingActionItem,
  type MeetingListItem,
  type MeetingResults,
  type ResolvedMeetingLink,
} from './model.ts';

export const CONTEXT_BRIDGE_ENTITY_KINDS = ['party', 'deal', 'project'] as const;
export type ContextBridgeEntityKind = (typeof CONTEXT_BRIDGE_ENTITY_KINDS)[number];

export const ACTION_TRIAGE_FILTERS = ['all', 'open', 'clean', 'attention', 'done'] as const;
export type ActionTriageFilter = (typeof ACTION_TRIAGE_FILTERS)[number];

export const QUICK_SHARE_PRESETS = ['summary_actions', 'open_checklist'] as const;
export type QuickSharePreset = (typeof QUICK_SHARE_PRESETS)[number];

export type QuickShareBlockReason = 'restricted' | 'tainted' | 'draft_only' | 'empty';

export type CachedMeetingLink = NonNullable<MeetingListItem['links']>[number];

const MAX_BRIDGE_PILLS = 10;
const MAX_PILL_LABEL_LEN = 80;
const MAX_SHARE_TITLE_LEN = 160;
const MAX_SHARE_SUMMARY_LEN = 1200;
const MAX_SHARE_LINE_LEN = 240;
const MAX_SHARE_DECISIONS = 10;
const MAX_SHARE_ITEMS = 25;

// Strictly ASCII / explicit BMP ranges only (100% Hermes-safe, zero Unicode property escapes or lookbehind).
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EMAIL_RE =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:(?::\d+)?(?:[/#?][^\s<>]*)?)?/g;
const SCHEME_URL_RE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]+/gi;
const MEDIA_PATH_RE = /\/api\/[^\s<>]*/gi;
const VN_84_PHONE_RE =
  /(?:\(\+?84\)|\+84|\b0084|\b84)(?:[ \t.-]?\(0\))?(?:[ \t.-]?[35789](?:[ \t.-]?\d){8}|[ \t.-]?2(?:[ \t.-]?\d){8,9})\b/g;
const INTL_PHONE_RE =
  /(?:\(\+\d{1,3}\)|\+\d{1,3})(?:[ \t.-]?\(0?\d{0,3}\))?(?:[ \t.-]?\d{1,4}(?:[ \t.-]\d{1,4}){1,4}|[ \t.-]?\d{6,12})\b/g;
const LOCAL_PHONE_RE =
  /(?:\(0\d{1,3}\)[ \t.-]?\d(?:[ \t.-]?\d){6,8}\b|\b0(?:[ \t.-]?[35789](?:[ \t.-]?\d){8}|[ \t.-]?2(?:[ \t.-]?\d){8,9}|[ \t.-]?1(?:[ \t.-]?\d){9})\b)/g;
const UNSIGNED_THOUSANDS_RE = /^\d{1,3}(?:\.\d{3}){2,}$/;
const SIGNED_THOUSANDS_RE = /^\+\d{1,3}(?:\.\d{3}){2,}$/;
const CURRENCY_AFTER_RE =
  /^[ \t]*(?:(?:đ|đồng|triệu|tỷ)(?![a-z0-9\u00c0-\u024f\u1e00-\u1eff])|₫|vnd\b|usd\b|eur\b|%)/i;
const NON_CURRENCY_DONG_RE =
  /^[ \t]*đồng[ \t]+(?:ý|thời|nghiệp|hành|bộ|tình|thuận|loạt|hương|đội|môn|nhất|đều|cấp|quyền|chủ|sáng|phục|hồ|hóa|hội|minh|tâm|bào|cảm|dạng|giá|dư|bằng|tính|âm|nghĩa|vị)(?![a-z0-9\u00c0-\u024f\u1e00-\u1eff])/i;
const DATE_PREFIX_RE = /^(?:0[1-9]|[12]\d|3[01])([.-])(?:0[1-9]|1[0-2])\1(?:19|20)\d{2}(?:$|[\s.-])/;
const ISO_DATE_PREFIX_RE =
  /^(?:19|20)\d{2}([.-])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:$|[\s.-])/;
const LABELED_ID_RE =
  /\b(?:CCCD|CMND|MST|STK|TK)[^\d\r\n.;!?()[\]|]{0,30}(\d[\d \t.-]{6,18}\d)\b/gi;
const SPELLED_LABELED_ID_RE =
  /(^|[\s(,;:])(?:số[ \t]+tài[ \t]+khoản|mã[ \t]+số[ \t]+thuế|căn[ \t]+cước[ \t]+công[ \t]+dân)[^\d\r\n.;!?()[\]|]{0,30}(\d[\d \t.-]{6,18}\d)\b/gi;
const TWELVE_DIGIT_ID_RE = /\b\d{12}\b/g;

const ENTITY_KIND_RANK: Readonly<Record<ContextBridgeEntityKind, number>> = {
  party: 0,
  deal: 1,
  project: 2,
};

export interface DetailBridgeTriageCopy {
  readonly bridgeHeading: string;
  readonly bridgeEmptyHint: string;
  readonly bridgeCachedBadge: string;
  readonly bridgeOpenActionsBadge: (count: number) => string;
  readonly bridgeManageLinks: string;
  readonly bridgeManageLinksA11y: string;
  readonly bridgeViewLinks: string;
  readonly bridgeViewLinksA11y: string;
  readonly bridgeKindLabels: Readonly<Record<ContextBridgeEntityKind, string>>;
  readonly bridgeUnnamedByKind: Readonly<Record<ContextBridgeEntityKind, string>>;
  readonly bridgePillOpenWebA11y: (kindLabel: string, name: string) => string;
  readonly bridgePillOpenLinksA11y: (kindLabel: string, name: string) => string;
  readonly bridgePillViewLinksA11y: (kindLabel: string, name: string) => string;
  readonly bridgePillReadOnlyA11y: (kindLabel: string, name: string) => string;
  readonly triageHeading: string;
  readonly triageProgressBadge: (accepted: number, total: number) => string;
  readonly triageProgressA11y: (accepted: number, total: number) => string;
  readonly triageMetricsLine: (open: number, clean: number, attention: number) => string;
  readonly triageDecisionsJump: (count: number) => string;
  readonly triageDecisionsJumpA11y: (count: number) => string;
  readonly triageFilterLabels: Readonly<Record<ActionTriageFilter, string>>;
  readonly triageFilterChipLabel: (filter: ActionTriageFilter, count: number) => string;
  readonly triageResetFilter: string;
  readonly triageResetFilterA11y: string;
  readonly triageFilteredEmpty: string;
  readonly quickShareHeading: string;
  readonly quickSharePublishedBadge: string;
  readonly quickShareOfflineBadge: string;
  readonly quickSharePresetLabels: Readonly<Record<QuickSharePreset, string>>;
  readonly quickShareShareButton: string;
  readonly quickShareShareButtonA11y: (presetLabel: string) => string;
  readonly quickShareCopyButton: string;
  readonly quickShareCopyButtonA11y: (presetLabel: string) => string;
  readonly quickShareShared: string;
  readonly quickShareDismissed: string;
  readonly quickShareShareFailed: string;
  readonly quickShareCopied: string;
  readonly quickShareCopyFailed: string;
  readonly quickShareBlockedByReason: Readonly<Record<QuickShareBlockReason, string>>;
  readonly quickShareSummaryHeader: string;
  readonly quickShareDecisionsHeader: string;
  readonly quickShareActionsHeader: string;
  readonly quickShareChecklistSubtitle: string;
  readonly untitledMeeting: string;
}

const DETAIL_BRIDGE_TRIAGE_COPY: Readonly<Record<Locale, DetailBridgeTriageCopy>> = {
  vi: {
    bridgeHeading: 'Ngữ cảnh liên kết',
    bridgeEmptyHint: 'Chưa liên kết khách hàng, cơ hội hoặc dự án nào.',
    bridgeCachedBadge: 'Từ bộ nhớ đệm',
    bridgeOpenActionsBadge: (count) => `${count} việc mở`,
    bridgeManageLinks: 'Quản lý liên kết',
    bridgeManageLinksA11y: 'Mở thẻ quản lý liên kết cuộc họp',
    bridgeViewLinks: 'Xem liên kết',
    bridgeViewLinksA11y: 'Mở thẻ liên kết cuộc họp',
    bridgeKindLabels: {
      party: 'Khách hàng',
      deal: 'Cơ hội',
      project: 'Dự án',
    },
    bridgeUnnamedByKind: {
      party: 'Khách hàng chưa đặt tên',
      deal: 'Cơ hội chưa đặt tên',
      project: 'Dự án chưa đặt tên',
    },
    bridgePillOpenWebA11y: (kindLabel, name) => `Mở ${kindLabel} ${name} trên web`,
    bridgePillOpenLinksA11y: (kindLabel, name) => `${kindLabel} ${name}, mở thẻ quản lý liên kết`,
    bridgePillViewLinksA11y: (kindLabel, name) => `${kindLabel} ${name}, mở thẻ liên kết`,
    bridgePillReadOnlyA11y: (kindLabel, name) => `${kindLabel} ${name} (chỉ đọc)`,
    triageHeading: 'Phân loại việc sau họp',
    triageProgressBadge: (accepted, total) => `${accepted}/${total} đã giao`,
    triageProgressA11y: (accepted, total) => `Tiến độ giao việc: ${accepted} trên ${total} việc đã giao`,
    triageMetricsLine: (open, clean, attention) =>
      `Còn mở: ${open} · Duyệt nhanh: ${clean} · Cần xem lại: ${attention}`,
    triageDecisionsJump: (count) => `${count} quyết định`,
    triageDecisionsJumpA11y: (count) => `Cuộn tới mục ${count} quyết định đã xuất bản`,
    triageFilterLabels: {
      all: 'Tất cả',
      open: 'Còn mở',
      clean: 'Duyệt nhanh 1 chạm',
      attention: 'Cần xem lại',
      done: 'Đã giao',
    },
    triageFilterChipLabel: (filter, count) => `${DETAIL_BRIDGE_TRIAGE_COPY.vi.triageFilterLabels[filter]} (${count})`,
    triageResetFilter: 'Đặt lại bộ lọc',
    triageResetFilterA11y: 'Đặt lại bộ lọc việc sau họp về Tất cả',
    triageFilteredEmpty: 'Không có việc nào khớp bộ lọc này.',
    quickShareHeading: 'Chia sẻ nhanh biên bản',
    quickSharePublishedBadge: 'Chỉ bản xuất bản',
    quickShareOfflineBadge: 'Dùng ngoại tuyến',
    quickSharePresetLabels: {
      summary_actions: 'Tóm tắt + Việc cần làm',
      open_checklist: 'Checklist việc mở',
    },
    quickShareShareButton: 'Chia sẻ nhanh',
    quickShareShareButtonA11y: (presetLabel) => `Chia sẻ mẫu ${presetLabel}`,
    quickShareCopyButton: 'Sao chép',
    quickShareCopyButtonA11y: (presetLabel) => `Sao chép mẫu ${presetLabel}`,
    quickShareShared: 'Đã mở bảng chia sẻ.',
    quickShareDismissed: 'Đã hủy chia sẻ.',
    quickShareShareFailed: 'Không thể mở bảng chia sẻ lúc này.',
    quickShareCopied: 'Đã sao chép nội dung sạch vào bộ nhớ tạm.',
    quickShareCopyFailed: 'Không thể sao chép nội dung lúc này.',
    quickShareBlockedByReason: {
      draft_only: 'Chỉ có bản nháp. Hãy xuất bản biên bản trước khi chia sẻ nhanh.',
      tainted: 'Biên bản đang bị đánh dấu cần kiểm tra nên tạm khóa chia sẻ nhanh.',
      restricted: 'Biên bản bị giới hạn quyền đọc nên không thể chia sẻ nhanh.',
      empty: 'Chưa có nội dung biên bản xuất bản phù hợp cho mẫu này.',
    },
    quickShareSummaryHeader: 'Tóm tắt',
    quickShareDecisionsHeader: 'Quyết định',
    quickShareActionsHeader: 'Việc cần làm',
    quickShareChecklistSubtitle: 'Checklist việc mở',
    untitledMeeting: 'Cuộc họp chưa đặt tên',
  },
  en: {
    bridgeHeading: 'Linked context',
    bridgeEmptyHint: 'No linked contacts, deals, or projects yet.',
    bridgeCachedBadge: 'Cached',
    bridgeOpenActionsBadge: (count) => `${count} open`,
    bridgeManageLinks: 'Manage links',
    bridgeManageLinksA11y: 'Open meeting links management card',
    bridgeViewLinks: 'View links',
    bridgeViewLinksA11y: 'Open meeting links card',
    bridgeKindLabels: {
      party: 'Contact',
      deal: 'Deal',
      project: 'Project',
    },
    bridgeUnnamedByKind: {
      party: 'Unnamed contact',
      deal: 'Unnamed deal',
      project: 'Unnamed project',
    },
    bridgePillOpenWebA11y: (kindLabel, name) => `Open ${kindLabel} ${name} in web app`,
    bridgePillOpenLinksA11y: (kindLabel, name) => `${kindLabel} ${name}, open links manager`,
    bridgePillViewLinksA11y: (kindLabel, name) => `${kindLabel} ${name}, open links card`,
    bridgePillReadOnlyA11y: (kindLabel, name) => `${kindLabel} ${name} (read only)`,
    triageHeading: 'Action triage',
    triageProgressBadge: (accepted, total) => `${accepted}/${total} assigned`,
    triageProgressA11y: (accepted, total) => `Assignment progress: ${accepted} of ${total} items assigned`,
    triageMetricsLine: (open, clean, attention) =>
      `Open: ${open} · 1-tap clean: ${clean} · Needs review: ${attention}`,
    triageDecisionsJump: (count) => `${count} decision${count === 1 ? '' : 's'}`,
    triageDecisionsJumpA11y: (count) => `Scroll to ${count} published decision${count === 1 ? '' : 's'}`,
    triageFilterLabels: {
      all: 'All',
      open: 'Open',
      clean: '1-tap clean',
      attention: 'Needs review',
      done: 'Assigned',
    },
    triageFilterChipLabel: (filter, count) => `${DETAIL_BRIDGE_TRIAGE_COPY.en.triageFilterLabels[filter]} (${count})`,
    triageResetFilter: 'Reset filter',
    triageResetFilterA11y: 'Reset action item filter to All',
    triageFilteredEmpty: 'No action items match this filter.',
    quickShareHeading: 'Quick share recap',
    quickSharePublishedBadge: 'Published only',
    quickShareOfflineBadge: 'Offline ready',
    quickSharePresetLabels: {
      summary_actions: 'Summary + Action items',
      open_checklist: 'Open action checklist',
    },
    quickShareShareButton: 'Quick share',
    quickShareShareButtonA11y: (presetLabel) => `Share ${presetLabel}`,
    quickShareCopyButton: 'Copy',
    quickShareCopyButtonA11y: (presetLabel) => `Copy ${presetLabel}`,
    quickShareShared: 'Share sheet opened.',
    quickShareDismissed: 'Share cancelled.',
    quickShareShareFailed: 'Could not open the share sheet.',
    quickShareCopied: 'Copied clean recap to clipboard.',
    quickShareCopyFailed: 'Could not copy recap right now.',
    quickShareBlockedByReason: {
      draft_only: 'Draft minutes only. Publish minutes before quick sharing.',
      tainted: 'Published minutes are flagged for review; quick share is blocked.',
      restricted: 'Minutes are restricted and cannot be quick shared.',
      empty: 'No published content available for this quick-share preset.',
    },
    quickShareSummaryHeader: 'Summary',
    quickShareDecisionsHeader: 'Decisions',
    quickShareActionsHeader: 'Action items',
    quickShareChecklistSubtitle: 'Open action checklist',
    untitledMeeting: 'Untitled meeting',
  },
};

export function getDetailBridgeTriageCopy(locale: Locale): DetailBridgeTriageCopy {
  return locale === 'en' ? DETAIL_BRIDGE_TRIAGE_COPY.en : DETAIL_BRIDGE_TRIAGE_COPY.vi;
}

/** Builds a collision-free NUL-delimited scope key for tenant + user + meeting fencing. */
export function buildDetailBridgeTriageScope(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  meetingId: string,
): string {
  return `${serverUrl}\0${orgSlug}\0${userId ?? ''}\0${meetingId.trim().toLowerCase()}`;
}

/** Fail-closed user ID comparison for session binding fencing (trimmed, case-insensitive). */
export function isStrictBridgeTriageUserMatch(
  boundUserId: string | null | undefined,
  expectedUserId: string | null | undefined,
): boolean {
  if (typeof boundUserId !== 'string' || typeof expectedUserId !== 'string') return false;
  const a = boundUserId.trim().toLowerCase();
  const b = expectedUserId.trim().toLowerCase();
  return a !== '' && a === b;
}

/** Pure session + epoch + scope fencing check for Mobile detail bridge/triage async actions. */
export function isDetailBridgeTriageSessionValid(input: {
  activeScope: string;
  currentScope: string;
  startEpoch: number;
  currentEpoch: number;
  sessionStatus: string;
  sessionReadOnly?: boolean | undefined;
  sessionServerUrl?: string | null | undefined;
  sessionOrgSlug?: string | null | undefined;
  boundUserId: string | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null | undefined;
  allowReadOnly?: boolean | undefined;
}): boolean {
  if (input.activeScope !== input.currentScope) return false;
  if (input.startEpoch !== input.currentEpoch) return false;
  if (input.sessionStatus !== 'active') return false;
  if (!input.allowReadOnly && input.sessionReadOnly === true) return false;
  if (input.sessionServerUrl !== input.serverUrl) return false;
  if (input.sessionOrgSlug !== input.orgSlug) return false;
  return isStrictBridgeTriageUserMatch(input.boundUserId, input.userId);
}

function truncateSafe(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max <= 3 ? max : max - 3;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end -= 1;
  }
  return max <= 3 ? value.slice(0, end) : `${value.slice(0, end)}...`;
}

function foldUnicodeDashes(raw: string): string {
  if (raw.length === 0) return '';
  let out = '';
  let changed = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212) {
      out += '-';
      changed = true;
    } else {
      out += raw[i]!;
    }
  }
  return changed ? out : raw;
}

function clampNonNegativeInt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Math.floor(raw), Number.MAX_SAFE_INTEGER);
}

function isBridgeEntityKind(raw: unknown): raw is ContextBridgeEntityKind {
  return raw === 'party' || raw === 'deal' || raw === 'project';
}

/** Hermes-safe orgSlug validation with zero Unicode property escapes. */
export function isHermesSafeOrgSlug(orgSlug: string | null | undefined): orgSlug is string {
  if (typeof orgSlug !== 'string' || orgSlug.length === 0 || orgSlug.length > 120) return false;
  if (orgSlug === '.' || orgSlug === '..') return false;
  if (hasLoneSurrogate(orgSlug) || hasStrippedDisplayChar(orgSlug)) return false;
  if (/[/\\\s]/.test(orgSlug)) return false;
  if (/%2e/i.test(orgSlug) || /%2f/i.test(orgSlug) || /%5c/i.test(orgSlug)) return false;
  try {
    const decoded = decodeURIComponent(orgSlug);
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Builds the validated relative web path for a linked Contact, Deal, or Project.
 * Fails closed (`null`) on any non-UUID ID or unsupported kind.
 */
export function buildContextBridgeEntityWebPath(
  kind: ContextBridgeEntityKind,
  targetId: string | null | undefined,
): string | null {
  if (!isBridgeEntityKind(kind) || typeof targetId !== 'string') return null;
  const trimmed = targetId.trim();
  if (!isValidUuid(trimmed)) return null;
  const encoded = encodeURIComponent(trimmed);
  switch (kind) {
    case 'party':
      return `/contacts?c=${encoded}`;
    case 'deal':
      return `/deals?deal=${encoded}`;
    case 'project':
      return `/projects/${encoded}`;
  }
}

/**
 * Validates `serverUrl` via `normalizeServerUrl`, optional `ServerPolicy`, Hermes-safe `orgSlug`,
 * and UUID `targetId` to produce an exact org-scoped web deep-link (`/$slug/contacts?c=`,
 * `/$slug/deals?deal=`, or `/$slug/projects/$id`). Fails closed (`null`) on any invalid input.
 */
export function buildContextBridgeEntityWebUrl(input: {
  serverUrl: string;
  orgSlug: string | null | undefined;
  kind: ContextBridgeEntityKind;
  targetId: string | null | undefined;
  policy?: ServerPolicy;
}): { readonly url: string; readonly allowedOrigin: string } | null {
  const origin = normalizeServerUrl(input.serverUrl);
  if (!origin) return null;
  if (input.policy && !serverAllowed(input.policy, origin)) return null;
  if (!isHermesSafeOrgSlug(input.orgSlug)) return null;
  const relativePath = buildContextBridgeEntityWebPath(input.kind, input.targetId);
  if (!relativePath) return null;

  const encodedSlug = encodeURIComponent(input.orgSlug);
  const candidate = `${origin}/${encodedSlug}${relativePath}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.origin !== origin || parsed.username !== '' || parsed.password !== '') return null;
  const expectedPrefix = `/${encodedSlug}/`;
  if (!parsed.pathname.startsWith(expectedPrefix)) return null;
  return { url: parsed.toString(), allowedOrigin: origin };
}

export interface ContextBridgePill {
  readonly key: string;
  readonly kind: ContextBridgeEntityKind;
  readonly targetId: string;
  readonly label: string;
  readonly isFallbackLabel: boolean;
  readonly source: 'live' | 'cache';
  readonly webPath: string | null;
}

export interface ContextBridgeSummary {
  readonly visible: boolean;
  readonly pills: readonly ContextBridgePill[];
  readonly partyCount: number;
  readonly dealCount: number;
  readonly projectCount: number;
  readonly openActionCount: number;
  readonly source: 'live' | 'cache' | 'none';
  readonly canViewLinks: boolean;
  readonly canManageLinks: boolean;
}

export interface BuildContextBridgeSummaryInput {
  readonly liveLinks?: readonly ResolvedMeetingLink[] | null | undefined;
  readonly cachedLinks?: readonly CachedMeetingLink[] | null | undefined;
  readonly openActionCount: number;
  readonly role: OrgRole;
  readonly isRecorder?: boolean | undefined;
  readonly isReadOnly?: boolean | undefined;
  readonly resultsRestricted: boolean;
  readonly accessRevoked: boolean;
  readonly locale: Locale;
}

const HIDDEN_BRIDGE_SUMMARY: ContextBridgeSummary = Object.freeze({
  visible: false,
  pills: [],
  partyCount: 0,
  dealCount: 0,
  projectCount: 0,
  openActionCount: 0,
  source: 'none',
  canViewLinks: false,
  canManageLinks: false,
});

/**
 * Merges live React Query meeting links (when available) or offline `meetingsCache` fallback links,
 * sanitizes labels with `sanitizeHermesDisplayLine`, validates UUIDs for deep-linking, and enforces
 * visibility rules for `resultsRestricted`, `accessRevoked`, and `viewer` role.
 */
export function buildContextBridgeSummary(
  input: BuildContextBridgeSummaryInput,
): ContextBridgeSummary {
  if (input.accessRevoked || input.resultsRestricted) {
    return HIDDEN_BRIDGE_SUMMARY;
  }

  const copy = getDetailBridgeTriageCopy(input.locale);
  const openActionCount = clampNonNegativeInt(input.openActionCount);
  const canViewLinks = canViewMeetingLinks({ role: input.role });
  const canManageLinks = canManageMeetingLinks({
    isRecorder: Boolean(input.isRecorder),
    role: input.role,
    isReadOnly: Boolean(input.isReadOnly),
    accessRevoked: input.accessRevoked,
  });

  const hasLive = Array.isArray(input.liveLinks);
  const source: 'live' | 'cache' | 'none' = hasLive
    ? 'live'
    : Array.isArray(input.cachedLinks) && input.cachedLinks.length > 0
      ? 'cache'
      : 'none';

  const rawEntries: Array<{
    kind: ContextBridgeEntityKind;
    targetId: string;
    rawName: string | null;
    entrySource: 'live' | 'cache';
  }> = [];

  if (hasLive) {
    for (const link of input.liveLinks!) {
      if (!link || typeof link !== 'object' || !isBridgeEntityKind(link.kind)) continue;
      const targetId = typeof link.targetId === 'string' ? link.targetId.trim() : '';
      if (!targetId) continue;
      rawEntries.push({
        kind: link.kind,
        targetId,
        rawName: link.displayName,
        entrySource: 'live',
      });
    }
  } else if (Array.isArray(input.cachedLinks)) {
    for (const link of input.cachedLinks) {
      if (!link || typeof link !== 'object' || !isBridgeEntityKind(link.kind)) continue;
      const targetId = typeof link.id === 'string' ? link.id.trim() : '';
      if (!targetId) continue;
      rawEntries.push({
        kind: link.kind,
        targetId,
        rawName: link.name,
        entrySource: 'cache',
      });
    }
  }

  const deduped: ContextBridgePill[] = [];
  const seen = new Set<string>();
  for (const entry of rawEntries) {
    const key = `${entry.kind}:${entry.targetId.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const cleaned = foldUnicodeDashes(sanitizeHermesDisplayLine(entry.rawName));
    const isFallbackLabel = cleaned.length === 0;
    const label = isFallbackLabel
      ? copy.bridgeUnnamedByKind[entry.kind]
      : truncateSafe(cleaned, MAX_PILL_LABEL_LEN);

    deduped.push({
      key,
      kind: entry.kind,
      targetId: entry.targetId,
      label,
      isFallbackLabel,
      source: entry.entrySource,
      webPath: buildContextBridgeEntityWebPath(entry.kind, entry.targetId),
    });
  }

  deduped.sort((a, b) => ENTITY_KIND_RANK[a.kind] - ENTITY_KIND_RANK[b.kind]);
  const pills = deduped.slice(0, MAX_BRIDGE_PILLS);

  if (input.role === 'viewer' && pills.length === 0) {
    return HIDDEN_BRIDGE_SUMMARY;
  }

  let partyCount = 0;
  let dealCount = 0;
  let projectCount = 0;
  for (const pill of pills) {
    if (pill.kind === 'party') partyCount += 1;
    else if (pill.kind === 'deal') dealCount += 1;
    else projectCount += 1;
  }

  return {
    visible: true,
    pills,
    partyCount,
    dealCount,
    projectCount,
    openActionCount,
    source: pills.length > 0 ? source : 'none',
    canViewLinks,
    canManageLinks,
  };
}

// --- Action Triage Summary & Filter Engine ---

export function isActionItemDone(item: MeetingActionItem): boolean {
  return item.status === 'accepted';
}

export function isActionItemOpen(item: MeetingActionItem): boolean {
  return item.status === 'suggested';
}

export function isActionItemClean(item: MeetingActionItem): boolean {
  return (
    item.status === 'suggested' &&
    item.clean === true &&
    item.tainted !== true &&
    item.flags.length === 0 &&
    isValidUuid(item.id)
  );
}

export function isActionItemAttention(item: MeetingActionItem): boolean {
  return item.status === 'suggested' && !isActionItemClean(item);
}

export interface ActionTriageSummary {
  readonly total: number;
  readonly active: number;
  readonly dismissed: number;
  readonly accepted: number;
  readonly open: number;
  readonly clean: number;
  readonly attention: number;
  readonly done: number;
  readonly progressPercent: number;
  readonly counts: Readonly<Record<ActionTriageFilter, number>>;
}

/** Computes deterministic triage counts and progress bar percentage for a meeting's action items. */
export function summarizeActionTriage(items: readonly MeetingActionItem[]): ActionTriageSummary {
  let done = 0;
  let open = 0;
  let clean = 0;
  let attention = 0;
  let dismissed = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (isActionItemDone(item)) {
      done += 1;
    } else if (isActionItemOpen(item)) {
      open += 1;
      if (isActionItemClean(item)) {
        clean += 1;
      } else {
        attention += 1;
      }
    } else if (item.status === 'dismissed') {
      dismissed += 1;
    }
  }
  const total = items.length;
  const active = done + open;
  const progressPercent =
    active > 0
      ? Math.min(100, Math.max(0, Math.round((done / active) * 100)))
      : dismissed > 0 && dismissed === total
        ? 100
        : 0;
  return {
    total,
    active,
    dismissed,
    accepted: done,
    open,
    clean,
    attention,
    done,
    progressPercent,
    counts: {
      all: total,
      open,
      clean,
      attention,
      done,
    },
  };
}

/** Returns true when an action item matches the active `ActionTriageFilter`. */
export function matchesActionTriageFilter(
  item: MeetingActionItem,
  filter: ActionTriageFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'open':
      return isActionItemOpen(item);
    case 'clean':
      return isActionItemClean(item);
    case 'attention':
      return isActionItemAttention(item);
    case 'done':
      return isActionItemDone(item);
  }
}

/** Filters `allActionItems` cleanly by the selected `ActionTriageFilter`. */
export function filterActionItemsByTriage(
  items: readonly MeetingActionItem[],
  filter: ActionTriageFilter,
): MeetingActionItem[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => matchesActionTriageFilter(item, filter));
}

/**
 * Selects action items to keep mounted under the active triage filter:
 * preserves any item with an open inline editor (`pinnedItemIds`, including both active edits and
 * locked-out editors awaiting dismissal) so tapping a filter chip or a conflict/lockout refetch
 * never discards unsaved edit drafts or lock-out messages.
 */
export function selectVisibleActionItemsForTriage(
  items: readonly MeetingActionItem[],
  filter: ActionTriageFilter,
  pinnedItemIds: ReadonlySet<string>,
): MeetingActionItem[] {
  if (filter === 'all') return [...items];
  return items.filter(
    (item) => matchesActionTriageFilter(item, filter) || pinnedItemIds.has(item.id),
  );
}

/**
 * Decides whether a section-level action notice must be surfaced so feedback is not silently lost
 * when a non-`all` triage filter hides or removes the mutated item after refetch.
 */
export function shouldSurfaceActionSectionNotice(options: {
  readonly filter: ActionTriageFilter;
  readonly outcomeKind: 'success' | 'error';
  readonly itemAfterMutation?: MeetingActionItem | null | undefined;
  readonly pinnedItemIds?: ReadonlySet<string> | undefined;
}): boolean {
  if (options.filter === 'all') return false;
  if (options.outcomeKind === 'error') return true;
  const item = options.itemAfterMutation ?? null;
  if (!item) return true;
  if (options.pinnedItemIds?.has(item.id)) return false;
  return !matchesActionTriageFilter(item, options.filter);
}

// --- Published-Only Quick Share Redaction & Formatter (2 Phone-First Presets) ---

function stripUnsafeCharsPreserveNewlines(raw: string): string {
  if (raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        if (!isUnicodeControlOrFormat(cp)) {
          out += raw[i]! + raw[i + 1]!;
        }
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0x0a) {
      out += '\n';
      continue;
    }
    if (code === 0x0d) {
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) i += 1;
      out += '\n';
      continue;
    }
    if (code === 0x2028 || code === 0x2029) {
      out += '\n';
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x00a0 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000
    ) {
      out += ' ';
      continue;
    }
    if (isUnicodeControlOrFormat(code)) {
      continue;
    }
    if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212) {
      out += '-';
      continue;
    }
    out += raw[i]!;
  }
  return out.normalize('NFC');
}

function isCurrencyAfter(after: string): boolean {
  if (!CURRENCY_AFTER_RE.test(after)) return false;
  if (NON_CURRENCY_DONG_RE.test(after)) return false;
  return true;
}

function isSignedGroupedAmount(match: string, after: string): boolean {
  if (!SIGNED_THOUSANDS_RE.test(match)) return false;
  if (isCurrencyAfter(after)) return true;
  if (match.startsWith('+84.')) return false;
  return match.endsWith('.000');
}

function isUnsignedGroupedAmount(match: string, after: string): boolean {
  if (!UNSIGNED_THOUSANDS_RE.test(match)) return false;
  return isCurrencyAfter(after) || match.endsWith('.000');
}

function scrubLabeledIdsHermes(text: string): string {
  const isSensitiveNumber = (num: string, after: string): boolean => {
    if (DATE_PREFIX_RE.test(num) || ISO_DATE_PREFIX_RE.test(num)) {
      return false;
    }
    if (UNSIGNED_THOUSANDS_RE.test(num) && isCurrencyAfter(after)) {
      return false;
    }
    const digits = num.replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 18;
  };
  return text
    .replace(LABELED_ID_RE, (match, num: string, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      return isSensitiveNumber(num, after) ? '' : match;
    })
    .replace(
      SPELLED_LABELED_ID_RE,
      (match, prefix: string, num: string, offset: number, full: string) => {
        const after = full.slice(offset + match.length);
        return isSensitiveNumber(num, after) ? prefix : match;
      },
    )
    .replace(TWELVE_DIGIT_ID_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      return isCurrencyAfter(after) ? match : '';
    });
}

function scrubPhonesHermes(text: string): string {
  return text
    .replace(VN_84_PHONE_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (
        isCurrencyAfter(after) ||
        isSignedGroupedAmount(match, after) ||
        isUnsignedGroupedAmount(match, after) ||
        DATE_PREFIX_RE.test(match) ||
        ISO_DATE_PREFIX_RE.test(match)
      ) {
        return match;
      }
      return '';
    })
    .replace(INTL_PHONE_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (
        isCurrencyAfter(after) ||
        isSignedGroupedAmount(match, after) ||
        DATE_PREFIX_RE.test(match) ||
        ISO_DATE_PREFIX_RE.test(match)
      ) {
        return match;
      }
      const digits = match.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) return match;
      return '';
    })
    .replace(LOCAL_PHONE_RE, (match) => {
      if (
        UNSIGNED_THOUSANDS_RE.test(match) ||
        DATE_PREFIX_RE.test(match) ||
        ISO_DATE_PREFIX_RE.test(match)
      ) {
        return match;
      }
      const digits = match.replace(/\D/g, '');
      if (digits.length < 9 || digits.length > 12) return match;
      return '';
    });
}

function collapseHorizontalSpacesPreserveNewlines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' '))
    .join('\n');
}

/**
 * Hermes-safe Quick Share redactor: strips emails, scheme URLs, phone numbers, UUIDs,
 * labeled ID/tax/bank numbers, 12-digit IDs, `/api/...` paths, control/invisible/surrogate
 * characters, and folds em/en dashes to ASCII `-`.
 */
export function redactQuickShareText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const normalized = collapseHorizontalSpacesPreserveNewlines(
    stripUnsafeCharsPreserveNewlines(raw),
  );
  const stripped = normalized
    .replace(SCHEME_URL_RE, '')
    .replace(EMAIL_RE, '')
    .replace(MEDIA_PATH_RE, '')
    .replace(UUID_RE, '');
  const scrubbed = scrubPhonesHermes(scrubLabeledIdsHermes(stripped));
  return scrubbed
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function redactQuickShareLine(raw: unknown, maxLen: number): string {
  const single = foldUnicodeDashes(sanitizeHermesDisplayLine(raw))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(SCHEME_URL_RE, '')
    .replace(EMAIL_RE, '')
    .replace(MEDIA_PATH_RE, '')
    .replace(UUID_RE, '');
  const scrubbed = scrubPhonesHermes(scrubLabeledIdsHermes(single))
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return truncateSafe(scrubbed, maxLen);
}

export type QuickSharePresetOutcome =
  | {
      readonly ok: true;
      readonly preset: QuickSharePreset;
      readonly title: string;
      readonly text: string;
      readonly itemCount: number;
      readonly decisionCount: number;
    }
  | {
      readonly ok: false;
      readonly preset: QuickSharePreset;
      readonly reason: QuickShareBlockReason;
    };

export interface BuildQuickSharePresetInput {
  readonly preset: QuickSharePreset;
  readonly meetingTitle: string | null | undefined;
  readonly heldAtLabel: string | null | undefined;
  readonly results: MeetingResults | null | undefined;
  readonly resultsRestricted: boolean;
  readonly accessRevoked: boolean;
  readonly locale: Locale;
}

function formatQuickShareActionLine(item: MeetingActionItem, locale: Locale): string | null {
  const title = redactQuickShareLine(item.title, MAX_SHARE_LINE_LEN);
  if (!title) return null;
  const meta: string[] = [];
  const who = redactQuickShareLine(item.who, 80);
  if (who) meta.push(who);
  const due = redactQuickShareLine(formatActionItemDue(item, locale), 80);
  if (due) meta.push(due);
  const checkbox = item.status === 'accepted' ? '[x]' : '[ ]';
  return meta.length > 0 ? `- ${checkbox} ${title} (${meta.join(', ')})` : `- ${checkbox} ${title}`;
}

/**
 * Deterministic published-only Quick Share formatter for 2 phone-first VI/EN presets:
 * - `'summary_actions'`: Published summary, decisions, and published non-tainted action items.
 * - `'open_checklist'`: Published non-tainted OPEN (`status === 'suggested'`) action items checklist.
 * Strictly blocks draft-only, tainted, or restricted minutes.
 */
export function buildQuickSharePreset(input: BuildQuickSharePresetInput): QuickSharePresetOutcome {
  const { preset, results, resultsRestricted, accessRevoked, locale } = input;
  if (resultsRestricted || accessRevoked) {
    return { ok: false, preset, reason: 'restricted' };
  }
  if (!results) {
    return { ok: false, preset, reason: 'empty' };
  }

  const allItems = Array.isArray(results.items) ? results.items : [];
  const hasDraft = Boolean(results.draft) || allItems.some((item) => item.stage === 'draft');

  if (!results.published) {
    return { ok: false, preset, reason: hasDraft ? 'draft_only' : 'empty' };
  }
  if (results.published.tainted === true) {
    return { ok: false, preset, reason: 'tainted' };
  }

  const copy = getDetailBridgeTriageCopy(locale);
  const safeTitle =
    redactQuickShareLine(input.meetingTitle, MAX_SHARE_TITLE_LEN) || copy.untitledMeeting;
  const safeHeldAt = redactQuickShareLine(input.heldAtLabel, 80);

  const publishedItems = allItems.filter(
    (item) =>
      item.stage === 'published' &&
      item.tainted !== true &&
      item.status !== 'dismissed',
  );

  if (preset === 'open_checklist') {
    const openLines: string[] = [];
    for (const item of publishedItems) {
      if (item.status !== 'suggested') continue;
      const line = formatQuickShareActionLine(item, locale);
      if (line) openLines.push(line);
      if (openLines.length >= MAX_SHARE_ITEMS) break;
    }
    if (openLines.length === 0) {
      return { ok: false, preset, reason: 'empty' };
    }
    const headerLines = [
      `${safeTitle} - ${copy.quickShareChecklistSubtitle}`,
      ...(safeHeldAt ? [safeHeldAt] : []),
    ];
    return {
      ok: true,
      preset,
      title: safeTitle,
      text: `${headerLines.join('\n')}\n\n${openLines.join('\n')}`,
      itemCount: openLines.length,
      decisionCount: 0,
    };
  }

  const summary = truncateSafe(redactQuickShareText(results.published.summary), MAX_SHARE_SUMMARY_LEN);
  const decisions: string[] = [];
  for (const decision of results.published.decisions) {
    const clean = redactQuickShareLine(decision, MAX_SHARE_LINE_LEN);
    if (clean) decisions.push(`- ${clean}`);
    if (decisions.length >= MAX_SHARE_DECISIONS) break;
  }
  const actionLines: string[] = [];
  for (const item of publishedItems) {
    const line = formatQuickShareActionLine(item, locale);
    if (line) actionLines.push(line);
    if (actionLines.length >= MAX_SHARE_ITEMS) break;
  }

  if (!summary && decisions.length === 0 && actionLines.length === 0) {
    return { ok: false, preset, reason: 'empty' };
  }

  const sections: string[] = [];
  sections.push(safeHeldAt ? `${safeTitle}\n${safeHeldAt}` : safeTitle);
  if (summary) {
    sections.push(`${copy.quickShareSummaryHeader}:\n${summary}`);
  }
  if (decisions.length > 0) {
    sections.push(`${copy.quickShareDecisionsHeader}:\n${decisions.join('\n')}`);
  }
  if (actionLines.length > 0) {
    sections.push(`${copy.quickShareActionsHeader}:\n${actionLines.join('\n')}`);
  }

  return {
    ok: true,
    preset,
    title: safeTitle,
    text: sections.join('\n\n'),
    itemCount: actionLines.length,
    decisionCount: decisions.length,
  };
}
