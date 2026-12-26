// SPDX-License-Identifier: AGPL-3.0-only
// Multi-meeting Highlight Reels (#12393): pure URL/search parsing, internal-only link builder (zero media
// tickets/tokens), sequential navigation helpers, synced caption lookup, and local VI/EN bilingual copy map.
import {
  HIGHLIGHT_REEL_CAPTIONS_MAX,
  HIGHLIGHT_REEL_DEFAULT_LIMIT,
  HIGHLIGHT_REEL_LIMIT_MAX,
  HIGHLIGHT_REEL_MEETING_IDS_MAX,
  HIGHLIGHT_REEL_TARGET_KINDS,
  type HighlightReelInput,
  type HighlightReelItem,
  type HighlightReelTargetKind,
} from '@ludy/kernel-contract';
import {
  formatClipTimestamp,
  sanitizeClipText,
  type ClipCaptionLine,
} from './meeting-clips.ts';
import {
  PARSED_LIVE_MARKER_CATEGORIES,
  boundTextToMaxUtf16AstralSafe,
} from './meeting-live-markers.ts';
import type { MeetingDateRangeFilter } from './meetings-list.ts';

export type ReelLocale = 'vi' | 'en';
export type ReelMediaKind = 'video' | 'audio' | 'text';
export const MEETING_REEL_VIEWS = ['library', 'player'] as const;
export type MeetingReelView = (typeof MEETING_REEL_VIEWS)[number];
export const MEETING_REEL_CLIP_KIND_FILTERS = [
  'all',
  ...PARSED_LIVE_MARKER_CATEGORIES,
  'highlight',
] as const;
export type MeetingReelClipKindFilter = (typeof MEETING_REEL_CLIP_KIND_FILTERS)[number];
export const MEETING_REEL_DATE_RANGES = ['all', '7d', '30d', 'this_month'] as const;
export type MeetingReelDateRange = MeetingDateRangeFilter;

export const REEL_FORBIDDEN_PARAMS = ['ticket', 'token', 'sig', 'auth'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const EN_LOCALE_RE = /^en(?:-|$)/i;
const UNSAFE_URL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;
const REEL_SEARCH_QUERY_MAX_CHARS = 200;

export interface MeetingReelSearch {
  targetKind?: HighlightReelTargetKind | undefined;
  targetId?: string | undefined;
  meetingIds?: string | undefined;
  mine?: boolean | undefined;
  clip?: string | undefined;
  view?: MeetingReelView | undefined;
  kind?: MeetingReelClipKindFilter | undefined;
  range?: MeetingReelDateRange | undefined;
  q?: string | undefined;
}

export interface MeetingReelCopy {
  entryButton: string;
  pageTitle: string;
  pageSubtitle: string;
  backToMeetings: string;
  scopeAll: string;
  scopeParty: string;
  scopeDeal: string;
  scopeProject: string;
  scopeSelected: (count: number) => string;
  filterGroupLabel: string;
  filterAll: string;
  filterMine: string;
  clipCounter: (index: number, total: number) => string;
  play: string;
  pause: string;
  prevClip: string;
  nextClip: string;
  autoAdvance: string;
  speedLabel: string;
  openMeeting: string;
  copyLink: string;
  copiedLink: string;
  copiedLinkStatus: string;
  copyLinkFailed: string;
  playlistTitle: string;
  playlistToggle: string;
  captionsLabel: string;
  noCaption: string;
  loadingMedia: string;
  expiredMediaTitle: string;
  expiredMediaDesc: string;
  mediaErrorDesc: string;
  retryMedia: string;
  clipNotFoundNotice: string;
  truncatedNotice: (count: number) => string;
  emptyTitle: string;
  emptyDesc: string;
  emptyMineTitle: string;
  emptyMineDesc: string;
  showAllHighlights: string;
  viewerDeniedTitle: string;
  viewerDeniedDesc: string;
  markedBy: (who: string) => string;
  you: string;
  aMember: string;
  mediaBadgeVideo: string;
  mediaBadgeAudio: string;
  mediaBadgeText: string;
  playerRegionLabel: string;
}

export const MEETING_REEL_COPY: Record<ReelLocale, MeetingReelCopy> = {
  vi: {
    entryButton: 'Tuyển tập nổi bật',
    pageTitle: 'Tuyển tập đoạn nổi bật',
    pageSubtitle: 'Phát nối tiếp các đoạn nổi bật từ nhiều cuộc họp kèm phụ đề đồng bộ.',
    backToMeetings: 'Quay lại cuộc họp',
    scopeAll: 'Tất cả cuộc họp bạn đọc được',
    scopeParty: 'Khách hàng',
    scopeDeal: 'Cơ hội bán hàng',
    scopeProject: 'Dự án',
    scopeSelected: (count) => `${count} cuộc họp đã chọn`,
    filterGroupLabel: 'Phạm vi đoạn nổi bật',
    filterAll: 'Tất cả đoạn nổi bật',
    filterMine: 'Chỉ của tôi',
    clipCounter: (index, total) => `${index} / ${total}`,
    play: 'Phát',
    pause: 'Tạm dừng',
    prevClip: 'Đoạn trước',
    nextClip: 'Đoạn sau',
    autoAdvance: 'Tự chuyển đoạn',
    speedLabel: 'Tốc độ',
    openMeeting: 'Mở cuộc họp gốc',
    copyLink: 'Sao chép liên kết nội bộ',
    copiedLink: 'Đã sao chép',
    copiedLinkStatus: 'Đã sao chép liên kết nội bộ tới tuyển tập.',
    copyLinkFailed: 'Không thể sao chép liên kết.',
    playlistTitle: 'Danh sách phát',
    playlistToggle: 'Danh sách phát',
    captionsLabel: 'Phụ đề đồng bộ',
    noCaption: 'Chưa có phụ đề cho đoạn này.',
    loadingMedia: 'Đang tải bản ghi...',
    expiredMediaTitle: 'Chỉ còn văn bản trích dẫn',
    expiredMediaDesc: 'Bản ghi âm thanh hoặc video của cuộc họp này đã hết hạn lưu giữ. Bạn vẫn có thể đọc đoạn trích dẫn bên dưới.',
    mediaErrorDesc: 'Không thể phát bản ghi của cuộc họp này. Bạn vẫn có thể đọc trích dẫn bên dưới hoặc chuyển sang đoạn khác.',
    retryMedia: 'Thử tải lại',
    clipNotFoundNotice: 'Đoạn nổi bật được liên kết không nằm trong danh sách hiện tại; đang hiển thị từ đoạn đầu tiên.',
    truncatedNotice: (count) => `Đang hiển thị ${count} đoạn nổi bật gần nhất.`,
    emptyTitle: 'Chưa có đoạn nổi bật nào',
    emptyDesc: 'Hãy đánh dấu những dòng quan trọng trong bản ghi cuộc họp để tạo tuyển tập phát lại.',
    emptyMineTitle: 'Bạn chưa đánh dấu đoạn nổi bật nào',
    emptyMineDesc: 'Chuyển sang xem tất cả đoạn nổi bật trong phạm vi này hoặc đánh dấu thêm trong cuộc họp.',
    showAllHighlights: 'Xem tất cả đoạn nổi bật',
    viewerDeniedTitle: 'Không có quyền xem tuyển tập',
    viewerDeniedDesc: 'Tài khoản chỉ xem không thể mở tuyển tập đoạn nổi bật của cuộc họp.',
    markedBy: (who) => `Đánh dấu bởi ${who}`,
    you: 'bạn',
    aMember: 'thành viên',
    mediaBadgeVideo: 'Video',
    mediaBadgeAudio: 'Âm thanh',
    mediaBadgeText: 'Chỉ văn bản',
    playerRegionLabel: 'Trình phát tuyển tập đoạn nổi bật',
  },
  en: {
    entryButton: 'Highlight reel',
    pageTitle: 'Highlight reel',
    pageSubtitle: 'Play highlights sequentially across multiple meetings with synced captions.',
    backToMeetings: 'Back to meetings',
    scopeAll: 'All accessible meetings',
    scopeParty: 'Customer',
    scopeDeal: 'Deal',
    scopeProject: 'Project',
    scopeSelected: (count) => `${count} selected meetings`,
    filterGroupLabel: 'Highlight scope',
    filterAll: 'All highlights',
    filterMine: 'Mine only',
    clipCounter: (index, total) => `${index} / ${total}`,
    play: 'Play',
    pause: 'Pause',
    prevClip: 'Previous clip',
    nextClip: 'Next clip',
    autoAdvance: 'Auto-advance',
    speedLabel: 'Speed',
    openMeeting: 'Open source meeting',
    copyLink: 'Copy internal reel link',
    copiedLink: 'Copied',
    copiedLinkStatus: 'Copied internal highlight reel link.',
    copyLinkFailed: 'Could not copy link.',
    playlistTitle: 'Playlist',
    playlistToggle: 'Playlist',
    captionsLabel: 'Synced captions',
    noCaption: 'No caption available for this clip.',
    loadingMedia: 'Loading media...',
    expiredMediaTitle: 'Text-only highlight',
    expiredMediaDesc: 'Audio and video retention for this meeting has expired. The published transcript quote remains available below.',
    mediaErrorDesc: 'Could not load media for this meeting. You can still read the quote below or skip to another clip.',
    retryMedia: 'Retry media',
    clipNotFoundNotice: 'The linked highlight is not in this reel; starting from the first clip.',
    truncatedNotice: (count) => `Showing the latest ${count} highlights.`,
    emptyTitle: 'No highlights yet',
    emptyDesc: 'Mark key transcript lines in your meetings to compile a playable highlight reel.',
    emptyMineTitle: 'No highlights marked by you',
    emptyMineDesc: 'Switch to all highlights in this scope or mark lines in a meeting transcript.',
    showAllHighlights: 'Show all highlights',
    viewerDeniedTitle: 'Access restricted',
    viewerDeniedDesc: 'Viewer accounts cannot access meeting highlight reels.',
    markedBy: (who) => `Marked by ${who}`,
    you: 'you',
    aMember: 'a member',
    mediaBadgeVideo: 'Video',
    mediaBadgeAudio: 'Audio',
    mediaBadgeText: 'Text only',
    playerRegionLabel: 'Highlight reel player',
  },
};

export function resolveReelLocale(rawLocale: string | null | undefined): ReelLocale {
  return typeof rawLocale === 'string' && EN_LOCALE_RE.test(rawLocale.trim()) ? 'en' : 'vi';
}

export function getMeetingReelCopy(locale: ReelLocale): MeetingReelCopy {
  return MEETING_REEL_COPY[locale];
}

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function isReelTargetKind(raw: unknown): raw is HighlightReelTargetKind {
  return typeof raw === 'string' && (HIGHLIGHT_REEL_TARGET_KINDS as readonly string[]).includes(raw);
}

function isReelView(raw: unknown): raw is MeetingReelView {
  return typeof raw === 'string' && (MEETING_REEL_VIEWS as readonly string[]).includes(raw);
}

function isReelClipKind(raw: unknown): raw is Exclude<MeetingReelClipKindFilter, 'all'> {
  return (
    typeof raw === 'string' &&
    raw !== 'all' &&
    (MEETING_REEL_CLIP_KIND_FILTERS as readonly string[]).includes(raw)
  );
}

function isReelDateRange(raw: unknown): raw is Exclude<MeetingReelDateRange, 'all'> {
  return (
    typeof raw === 'string' &&
    raw !== 'all' &&
    (MEETING_REEL_DATE_RANGES as readonly string[]).includes(raw)
  );
}

export function sanitizeReelQueryParam(raw: unknown): string | null {
  const asString =
    typeof raw === 'string'
      ? raw
      : typeof raw === 'number' && Number.isFinite(raw)
        ? String(raw)
        : null;
  if (asString === null) return null;
  const cleaned = boundTextToMaxUtf16AstralSafe(
    sanitizeClipText(asString),
    REEL_SEARCH_QUERY_MAX_CHARS,
  ).trim();
  return cleaned !== '' ? cleaned : null;
}

/** Resolves the active Highlight Reel view mode: defaults to `'library'` unless `?clip=` is present (`'player'`). */
export function resolveMeetingReelView(search: MeetingReelSearch | null | undefined): MeetingReelView {
  if (search?.view === 'library') return 'library';
  if (search?.view === 'player') return 'player';
  return typeof search?.clip === 'string' && search.clip.trim() !== '' ? 'player' : 'library';
}

/** Parses and deduplicates up to 50 UUIDs from a comma-separated string or array. */
export function parseReelMeetingIds(raw: unknown): string[] {
  const parts: string[] = [];
  if (typeof raw === 'string') {
    for (const token of raw.split(',')) parts.push(token);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        for (const token of item.split(',')) parts.push(token);
      }
    }
  } else {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const id = normalizeUuid(part);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= HIGHLIGHT_REEL_MEETING_IDS_MAX) break;
  }
  return out;
}

/**
 * Strictly validates `/$slug/meetings/reel` search parameters.
 * Drops malformed values, enforces mutual exclusion between `targetKind`+`targetId` and `meetingIds`,
 * and strips any untrusted or forbidden auth/ticket parameters.
 */
export function parseMeetingReelSearch(raw: Record<string, unknown> | null | undefined): MeetingReelSearch {
  if (!raw || typeof raw !== 'object') return {};
  const result: MeetingReelSearch = {};

  const targetKind = isReelTargetKind(raw.targetKind) ? raw.targetKind : null;
  const targetId = normalizeUuid(raw.targetId);
  if (targetKind !== null && targetId !== null) {
    result.targetKind = targetKind;
    result.targetId = targetId;
  } else {
    const meetingIds = parseReelMeetingIds(raw.meetingIds);
    if (meetingIds.length > 0) {
      result.meetingIds = meetingIds.join(',');
    }
  }

  if (raw.mine === true || raw.mine === 'true' || raw.mine === '1') {
    result.mine = true;
  }

  const clip = normalizeUuid(raw.clip);
  if (clip !== null) {
    result.clip = clip;
  }

  if (isReelView(raw.view)) {
    result.view = raw.view;
  }

  if (isReelClipKind(raw.kind)) {
    result.kind = raw.kind;
  }

  if (isReelDateRange(raw.range)) {
    result.range = raw.range;
  }

  const q = sanitizeReelQueryParam(raw.q);
  if (q !== null) {
    result.q = q;
  }

  return result;
}

/** Converts normalized route search params into the `meetings.highlight.listReel` RPC input. */
export function reelSearchToRpcInput(
  search: MeetingReelSearch,
  limit = HIGHLIGHT_REEL_DEFAULT_LIMIT,
): HighlightReelInput {
  const boundedLimit =
    typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= HIGHLIGHT_REEL_LIMIT_MAX
      ? limit
      : HIGHLIGHT_REEL_DEFAULT_LIMIT;
  const normalized = parseMeetingReelSearch(search as Record<string, unknown>);
  if (normalized.targetKind && normalized.targetId) {
    return {
      targetKind: normalized.targetKind,
      targetId: normalized.targetId,
      mineOnly: normalized.mine === true,
      limit: boundedLimit,
    };
  }
  const meetingIds = parseReelMeetingIds(normalized.meetingIds);
  if (meetingIds.length > 0) {
    return {
      meetingIds,
      mineOnly: normalized.mine === true,
      limit: boundedLimit,
    };
  }
  return {
    mineOnly: normalized.mine === true,
    limit: boundedLimit,
  };
}

/**
 * Builds an authenticated in-org Highlight Reel link (`/<slug>/meetings/reel?...`).
 * Strictly emits only validated reel parameters and guarantees zero forbidden params (`ticket`, `token`, `sig`, `auth`).
 */
export function buildInternalReelUrl(options: {
  origin?: string | undefined;
  orgSlug: string;
  search?: MeetingReelSearch | undefined;
}): string {
  if (!options || typeof options !== 'object') return '';
  const cleanSlug =
    typeof options.orgSlug === 'string' ? options.orgSlug.replace(UNSAFE_URL_CHARS_RE, '').trim() : '';
  if (!cleanSlug || !SAFE_ORG_SLUG_RE.test(cleanSlug)) return '';

  let origin = '';
  if (typeof options.origin === 'string' && options.origin.trim() !== '') {
    const cleanedOrigin = options.origin.replace(UNSAFE_URL_CHARS_RE, '').trim();
    if (/^https?:\/\//i.test(cleanedOrigin)) {
      try {
        const parsed = new URL(cleanedOrigin);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          origin = parsed.origin;
        }
      } catch {
        return '';
      }
    } else {
      return '';
    }
  } else if (typeof window !== 'undefined' && window.location) {
    try {
      const locOrigin = window.location.origin;
      if (typeof locOrigin === 'string' && /^https?:\/\//i.test(locOrigin)) {
        origin = locOrigin;
      }
    } catch {
      // Fall back to relative path when window.location is restricted.
    }
  }

  const normalized = parseMeetingReelSearch(options.search as Record<string, unknown>);
  const params = new URLSearchParams();
  if (normalized.targetKind && normalized.targetId) {
    params.set('targetKind', normalized.targetKind);
    params.set('targetId', normalized.targetId);
  } else if (normalized.meetingIds) {
    params.set('meetingIds', normalized.meetingIds);
  }
  if (normalized.mine === true) {
    params.set('mine', '1');
  }
  if (normalized.clip) {
    params.set('clip', normalized.clip);
  }
  if (normalized.view) {
    params.set('view', normalized.view);
  }
  if (normalized.kind && normalized.kind !== 'all') {
    params.set('kind', normalized.kind);
  }
  if (normalized.range && normalized.range !== 'all') {
    params.set('range', normalized.range);
  }
  if (normalized.q) {
    params.set('q', normalized.q);
  }
  for (const forbidden of REEL_FORBIDDEN_PARAMS) {
    params.delete(forbidden);
  }

  const qs = params.toString();
  const pathname = `/${encodeURIComponent(cleanSlug)}/meetings/reel`;
  return qs ? `${origin}${pathname}?${qs}` : `${origin}${pathname}`;
}

export function resolveInitialReelIndex(
  items: readonly Pick<HighlightReelItem, 'highlightId'>[],
  clipHighlightId?: string | null,
): number {
  if (!Array.isArray(items) || items.length === 0) return -1;
  const target = normalizeUuid(clipHighlightId);
  if (target) {
    const found = items.findIndex((item) => item.highlightId.trim().toLowerCase() === target);
    if (found >= 0) return found;
  }
  return 0;
}

export function resolveNextReelIndex(
  currentIndex: number,
  total: number,
  direction: 'prev' | 'next',
): number | null {
  if (!Number.isInteger(total) || total <= 0) return null;
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= total) return null;
  const next = direction === 'next' ? currentIndex + 1 : currentIndex - 1;
  if (next < 0 || next >= total) return null;
  return next;
}

export function resolveReelMediaKind(item: Pick<HighlightReelItem, 'hasVideo' | 'hasAudio'>): ReelMediaKind {
  if (item.hasVideo) return 'video';
  if (item.hasAudio) return 'audio';
  return 'text';
}

export function formatReelTimeRange(startSeconds: number, clipEndSeconds: number): string {
  return `${formatClipTimestamp(startSeconds)} - ${formatClipTimestamp(clipEndSeconds)}`;
}

/**
 * Resolves the active synced caption line for a reel clip:
 * - Returns the covering caption segment when playback is inside it.
 * - Holds the most recently started segment during short pauses between lines.
 * - Returns null once playback moves past the last supplied caption (preventing a jump back to line 1 on >20-line highlights).
 * - Falls back to the published quote only when captionSegments is empty.
 */
export function findReelCaptionLine(
  item: Pick<HighlightReelItem, 'startSeconds' | 'clipEndSeconds' | 'captionSegments' | 'speakerLabel' | 'quote'> | null | undefined,
  currentTimeSeconds: number | null | undefined,
): ClipCaptionLine | null {
  if (!item) return null;
  const usable = item.captionSegments
    .map((seg) => ({
      startSeconds: seg.startSeconds,
      endSeconds: Math.max(seg.startSeconds, seg.endSeconds),
      speakerLabel: sanitizeClipText(seg.speakerLabel),
      text: sanitizeClipText(seg.text),
    }))
    .filter((seg) => seg.text !== '');

  if (usable.length === 0) {
    const cleanQuote = sanitizeClipText(item.quote);
    if (!cleanQuote) return null;
    return {
      speakerLabel: sanitizeClipText(item.speakerLabel),
      text: cleanQuote,
    };
  }

  const t =
    typeof currentTimeSeconds === 'number' && Number.isFinite(currentTimeSeconds) && currentTimeSeconds >= 0
      ? currentTimeSeconds
      : item.startSeconds;

  const first = usable[0]!;
  if (t < first.startSeconds) {
    return { speakerLabel: first.speakerLabel, text: first.text };
  }

  let maxEnd = first.endSeconds;
  let lastStarted = first;
  for (const seg of usable) {
    if (seg.endSeconds > maxEnd) maxEnd = seg.endSeconds;
    if (seg.startSeconds <= t && t < seg.endSeconds) {
      return { speakerLabel: seg.speakerLabel, text: seg.text };
    }
    if (seg.startSeconds <= t) {
      lastStarted = seg;
    }
  }

  // Only clear past maxEnd when the server truncated captionSegments at the 20-caption cap and the last started
  // caption has a positive duration; uncapped clips (including single-line and zero-duration imports) hold their last line.
  const isServerCapped = item.captionSegments.length >= HIGHLIGHT_REEL_CAPTIONS_MAX;
  if (isServerCapped && t >= maxEnd && maxEnd > lastStarted.startSeconds) {
    return null;
  }

  return { speakerLabel: lastStarted.speakerLabel, text: lastStarted.text };
}
