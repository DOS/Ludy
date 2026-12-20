// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Cross-Meeting Search, Keyword Trackers & Weekly Load Insights Workbench (#9757):
// search stage counts/filtering/grouping, safe quote formatting (bidi/control + raw UUID scrubbing),
// diacritic-insensitive tracker term filtering, tracker hits and weekly report plain-text formatting,
// weekly load summary formatting, and stable member load sorting. Zero AI and zero extra RPCs.
import type {
  LoadMember,
  LoadSeries,
  LoadSignal,
  LoadWeek,
  MeetingSearchHit,
  TrackerHits,
  TrackerWeek,
  TranscriptSegment,
} from '@ludy/kernel-contract';
import { foldSearchText, scrubIds } from './meeting-series-workbench.ts';
import { copyPlainText } from './open-actions-filters.ts';

type TrackerHit = TrackerHits['hits'][number];
type TrackerWeekTerm = TrackerWeek['terms'][number];

export const SEARCH_STAGE_FILTERS = ['all', 'published', 'draft'] as const;
export type SearchStageFilter = (typeof SEARCH_STAGE_FILTERS)[number];

export const SEARCH_VIEW_MODES = ['flat', 'meeting'] as const;
export type SearchViewMode = (typeof SEARCH_VIEW_MODES)[number];

export const LOAD_MEMBER_SORTS = ['minutes', 'meetings'] as const;
export type LoadMemberSort = (typeof LOAD_MEMBER_SORTS)[number];

const RAW_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const LINE_BREAK_PATTERN = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_UNICODE_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\u{E0000}-\u{E007F}]/gu;
const WHITESPACE_RUN_PATTERN = /\s+/g;

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function safeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function stripUnsafeChars(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(LINE_BREAK_PATTERN, ' ')
    .replace(UNSAFE_UNICODE_PATTERN, '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_PATTERN, ' ');
}

function sanitizeInlineText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

function readNavigatorClipboard(): Pick<Clipboard, 'writeText'> | undefined {
  if (typeof navigator === 'undefined' || navigator === null) return undefined;
  try {
    return navigator.clipboard;
  } catch {
    return undefined;
  }
}

interface ExecCommandTextareaLike {
  value: string;
  setAttribute(name: string, value: string): void;
  style: { position: string; left: string; top: string };
  focus(): void;
  select(): void;
}

interface ExecCommandDocumentLike {
  activeElement?: { focus?: (() => void) | undefined } | null | undefined;
  body?: {
    appendChild(node: unknown): unknown;
    removeChild(node: unknown): unknown;
  } | null | undefined;
  createElement?: ((tag: string) => ExecCommandTextareaLike) | undefined;
  execCommand?: ((command: string) => boolean) | undefined;
}

function copyViaExecCommandFallback(text: string): boolean {
  if (typeof document === 'undefined' || document === null) return false;
  try {
    const doc = document as unknown as ExecCommandDocumentLike;
    if (!doc.body || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
      return false;
    }
    const previousFocus = doc.activeElement;
    const area = doc.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.top = '0';
    doc.body.appendChild(area);
    try {
      area.focus();
      area.select();
      return doc.execCommand('copy') === true;
    } finally {
      try {
        doc.body.removeChild(area);
      } catch {
        // Ignore cleanup errors when the fallback node was already detached.
      }
      try {
        previousFocus?.focus?.();
      } catch {
        // Ignore focus restoration errors on detached or non-focusable elements.
      }
    }
  } catch {
    return false;
  }
}

/**
 * Copies non-empty plain text using `copyPlainText` when `navigator.clipboard.writeText` is available,
 * falling back to a hidden readonly textarea + `document.execCommand('copy')` when the Clipboard API
 * is absent, restricted (such as a sandboxed frame), or rejects.
 */
export async function copyInsightsText(text: string): Promise<boolean> {
  if (typeof text !== 'string' || stripUnsafeChars(text).trim() === '') return false;
  const clipboard = readNavigatorClipboard();
  try {
    if (typeof clipboard?.writeText === 'function' && (await copyPlainText(text, clipboard))) {
      return true;
    }
  } catch {
    // Fall through to execCommand fallback when clipboard property access throws.
  }
  return copyViaExecCommandFallback(text);
}

/** Counts hits by stage (`all`, `published`, `draft`) and distinct meetings over an already-returned page. */
export function summarizeSearchHits(
  hits: readonly Pick<MeetingSearchHit, 'meetingId' | 'stage'>[],
): { counts: Record<SearchStageFilter, number>; meetingCount: number } {
  let published = 0;
  let draft = 0;
  const meetingIds = new Set<string>();
  if (Array.isArray(hits)) {
    for (const hit of hits) {
      if (!hit || typeof hit !== 'object') continue;
      if (hit.stage === 'published') published += 1;
      else if (hit.stage === 'draft') draft += 1;
      else continue;
      if (typeof hit.meetingId === 'string') {
        const trimmedId = hit.meetingId.trim();
        if (trimmedId !== '') meetingIds.add(trimmedId);
      }
    }
  }
  return {
    counts: { all: published + draft, published, draft },
    meetingCount: meetingIds.size,
  };
}

/** Filters an already-returned search page by transcript stage without any extra RPC. */
export function filterSearchHits<H extends Pick<MeetingSearchHit, 'stage'>>(
  hits: readonly H[],
  stage: SearchStageFilter,
): H[] {
  if (!Array.isArray(hits)) return [];
  const valid = hits.filter(
    (hit): hit is H => Boolean(hit && typeof hit === 'object') && (hit.stage === 'published' || hit.stage === 'draft'),
  );
  if (stage === 'all') return valid;
  return valid.filter((hit) => hit.stage === stage);
}

/** Groups search hits by meeting while preserving the server's first-seen order. */
export function groupSearchHitsByMeeting<
  H extends Pick<MeetingSearchHit, 'meetingId' | 'meetingTitle' | 'heldAt'>,
>(
  hits: readonly H[],
): Array<{ meetingId: string; meetingTitle: string; heldAt: string; hits: H[] }> {
  if (!Array.isArray(hits)) return [];
  const groups = new Map<string, { meetingId: string; meetingTitle: string; heldAt: string; hits: H[] }>();
  for (const hit of hits) {
    if (!hit || typeof hit !== 'object' || typeof hit.meetingId !== 'string') continue;
    const meetingId = hit.meetingId.trim();
    if (meetingId === '') continue;
    const existing = groups.get(meetingId);
    if (existing) {
      existing.hits.push(hit);
      if (existing.meetingTitle === '') {
        existing.meetingTitle = sanitizeInlineText(hit.meetingTitle);
      }
    } else {
      groups.set(meetingId, {
        meetingId,
        meetingTitle: sanitizeInlineText(hit.meetingTitle),
        heldAt: typeof hit.heldAt === 'string' ? hit.heldAt : '',
        hits: [hit],
      });
    }
  }
  return [...groups.values()];
}

/**
 * Formats a single search hit quote as `<Meeting title> [mm:ss] <Speaker>: <line>`,
 * stripping bidi/control/format characters and raw UUIDs.
 */
export function formatSearchQuote(
  hit: Pick<MeetingSearchHit, 'meetingTitle' | 'startSeconds' | 'speakerLabel' | 'text'>,
  formatTime: (seconds: number) => string,
): string {
  if (!hit || typeof hit !== 'object') return '';
  const line = sanitizeInlineText(hit.text);
  if (line === '') return '';
  const title = sanitizeInlineText(hit.meetingTitle);
  const safeSeconds =
    typeof hit.startSeconds === 'number' && Number.isFinite(hit.startSeconds) && hit.startSeconds > 0
      ? hit.startSeconds
      : 0;
  let time = '';
  if (typeof formatTime === 'function') {
    try {
      time = sanitizeInlineText(formatTime(safeSeconds));
    } catch {
      time = '';
    }
  }
  const speaker = sanitizeInlineText(hit.speakerLabel);
  const headParts: string[] = [];
  if (title !== '') headParts.push(title);
  if (time !== '') headParts.push(`[${time}]`);
  if (speaker !== '') headParts.push(speaker);
  return headParts.length > 0 ? `${headParts.join(' ')}: ${line}` : line;
}

/** Filters tracker hits or weekly tracker terms with Vietnamese diacritic-insensitive word matching. */
export function filterTrackerTerms<T extends { term: string }>(items: readonly T[], query: string): T[] {
  if (!Array.isArray(items)) return [];
  const words = foldSearchText(stripUnsafeChars(query))
    .split(' ')
    .filter((word) => word !== '');
  if (words.length === 0) return items.filter((item): item is T => Boolean(item && typeof item === 'object'));
  return items.filter((item) => {
    if (!item || typeof item !== 'object' || typeof item.term !== 'string') return false;
    const hay = foldSearchText(stripUnsafeChars(item.term));
    return words.every((word) => hay.includes(word));
  });
}

function findMatchingExcerpt(
  term: string,
  second: number,
  segments: readonly Pick<TranscriptSegment, 'startSeconds' | 'speakerLabel' | 'text'>[],
): { speaker: string; text: string } | null {
  if (!isFiniteNonNegativeNumber(second) || !Array.isArray(segments) || segments.length === 0) {
    return null;
  }
  const targetSecond = Math.floor(second);
  const atSecond = segments.filter(
    (seg) =>
      Boolean(seg && typeof seg === 'object') &&
      isFiniteNonNegativeNumber(seg.startSeconds) &&
      Math.floor(seg.startSeconds) === targetSecond,
  );
  if (atSecond.length === 0) return null;
  const termWords = foldSearchText(stripUnsafeChars(term))
    .split(' ')
    .filter((w) => w !== '');
  const matched =
    (termWords.length > 0
      ? atSecond.find((seg) => {
          const hay = foldSearchText(stripUnsafeChars(seg.text));
          return termWords.every((w) => hay.includes(w));
        })
      : undefined) ?? atSecond[0];
  if (!matched) return null;
  const text = sanitizeInlineText(matched.text);
  if (text === '') return null;
  return { speaker: sanitizeInlineText(matched.speakerLabel), text };
}

/**
 * Formats a meeting's visible tracker hits as clean plain text with term, count, and timestamped excerpts
 * (using already-loaded transcript segments when available, falling back to timestamps otherwise).
 */
export function formatMeetingTrackerHits(
  hits: readonly TrackerHit[],
  segments: readonly Pick<TranscriptSegment, 'startSeconds' | 'speakerLabel' | 'text'>[],
  formatTime: (seconds: number) => string,
  labels: { title: string; times: (count: number) => string; more: string },
): string {
  if (!Array.isArray(hits) || hits.length === 0) return '';
  const safeSegments = Array.isArray(segments) ? segments : [];
  const blocks: string[] = [];
  const heading = sanitizeInlineText(labels.title);
  if (heading !== '') blocks.push(heading);

  const itemBlocks: string[] = [];
  for (const hit of hits) {
    if (!hit || typeof hit !== 'object') continue;
    const term = sanitizeInlineText(hit.term);
    if (term === '') continue;
    const countLabel = sanitizeInlineText(labels.times(safeNonNegativeInt(hit.count)));
    const header = countLabel !== '' ? `- ${term} (${countLabel})` : `- ${term}`;
    const excerptLines: string[] = [];
    const fallbackTimes: string[] = [];
    const seenSeconds = new Set<number>();
    const rawSeconds = Array.isArray(hit.seconds) ? hit.seconds : [];
    for (const sec of rawSeconds) {
      if (!isFiniteNonNegativeNumber(sec)) continue;
      const normalizedSec = safeNonNegativeInt(sec);
      if (seenSeconds.has(normalizedSec)) continue;
      seenSeconds.add(normalizedSec);
      let time = '';
      if (typeof formatTime === 'function') {
        try {
          time = sanitizeInlineText(formatTime(normalizedSec));
        } catch {
          time = '';
        }
      }
      if (time === '') continue;
      const excerpt = findMatchingExcerpt(term, normalizedSec, safeSegments);
      if (excerpt) {
        const prefix = excerpt.speaker !== '' ? `[${time}] ${excerpt.speaker}: ` : `[${time}] `;
        excerptLines.push(`  ${prefix}${excerpt.text}`);
      } else {
        fallbackTimes.push(time);
      }
    }
    const moreLabel = hit.more ? sanitizeInlineText(labels.more) : '';
    if (excerptLines.length > 0) {
      if (fallbackTimes.length > 0) {
        excerptLines.push(`  [${fallbackTimes.join(', ')}]`);
      }
      if (moreLabel !== '') excerptLines.push(`  (${moreLabel})`);
      itemBlocks.push([header, ...excerptLines].join('\n'));
    } else if (fallbackTimes.length > 0) {
      const suffix = moreLabel !== '' ? ` (${moreLabel})` : '';
      itemBlocks.push(`${header}: ${fallbackTimes.join(', ')}${suffix}`);
    } else {
      const suffix = moreLabel !== '' ? ` (${moreLabel})` : '';
      itemBlocks.push(`${header}${suffix}`);
    }
  }
  if (itemBlocks.length === 0) return '';
  blocks.push(itemBlocks.join('\n'));
  return blocks.join('\n\n');
}

/** Formats visible weekly keyword tracker results as clean plain text without raw UUIDs or unsafe Unicode chars. */
export function formatWeeklyTrackerReport(
  week: Pick<TrackerWeek, 'cut'>,
  terms: readonly TrackerWeekTerm[],
  labels: {
    title: string;
    range: string;
    times: (count: number) => string;
    inMeeting: (count: number) => string;
    moreMeetings: (count: number) => string;
    cut: string;
  },
): string {
  if (!Array.isArray(terms) || terms.length === 0) return '';
  const termBlocks: string[] = [];
  for (const entry of terms) {
    if (!entry || typeof entry !== 'object') continue;
    const term = sanitizeInlineText(entry.term);
    if (term === '') continue;
    const countLabel = sanitizeInlineText(labels.times(safeNonNegativeInt(entry.count)));
    const lines: string[] = [countLabel !== '' ? `- ${term} (${countLabel})` : `- ${term}`];
    const meetings = Array.isArray(entry.meetings) ? entry.meetings : [];
    for (const meeting of meetings) {
      if (!meeting || typeof meeting !== 'object') continue;
      const title = sanitizeInlineText(meeting.title);
      if (title === '') continue;
      const meetingCount = sanitizeInlineText(labels.inMeeting(safeNonNegativeInt(meeting.count)));
      lines.push(meetingCount !== '' ? `  * ${title} (${meetingCount})` : `  * ${title}`);
    }
    const moreMeetings = safeNonNegativeInt(entry.moreMeetings);
    if (moreMeetings > 0) {
      const more = sanitizeInlineText(labels.moreMeetings(moreMeetings));
      if (more !== '') lines.push(`  * ${more}`);
    }
    termBlocks.push(lines.join('\n'));
  }
  if (termBlocks.length === 0) return '';

  const sections: string[] = [];
  const headerLines = [sanitizeInlineText(labels.title), sanitizeInlineText(labels.range)].filter((line) => line !== '');
  if (headerLines.length > 0) sections.push(headerLines.join('\n'));
  sections.push(termBlocks.join('\n'));
  if (week?.cut) {
    const cutLine = sanitizeInlineText(labels.cut);
    if (cutLine !== '') sections.push(cutLine);
  }
  return sections.join('\n\n');
}

/** Deterministically sorts weekly load members by total minutes desc or meetings count desc with stable tie-breaking. */
export function sortLoadMembers(
  members: readonly LoadMember[],
  sortBy: LoadMemberSort,
  labelOf?: (userId: string) => string,
): LoadMember[] {
  if (!Array.isArray(members)) return [];
  const resolveLabel = typeof labelOf === 'function' ? labelOf : undefined;
  const entries: Array<{
    member: LoadMember;
    index: number;
    meetings: number;
    minutes: number;
    label: string;
  }> = [];
  for (let index = 0; index < members.length; index += 1) {
    const member = members[index];
    if (!member || typeof member !== 'object') continue;
    let label = '';
    if (resolveLabel) {
      try {
        label = sanitizeInlineText(resolveLabel(member.userId));
      } catch {
        label = '';
      }
    }
    entries.push({
      member,
      index,
      meetings: safeNonNegativeInt(member.meetings),
      minutes: safeNonNegativeInt(member.minutes),
      label,
    });
  }
  entries.sort((a, b) => {
    const primary = sortBy === 'meetings' ? b.meetings - a.meetings : b.minutes - a.minutes;
    if (primary !== 0) return primary;
    const secondary = sortBy === 'meetings' ? b.minutes - a.minutes : b.meetings - a.meetings;
    if (secondary !== 0) return secondary;
    if (resolveLabel) {
      const byLabel = a.label.localeCompare(b.label, 'vi');
      if (byLabel !== 0) return byLabel;
    }
    return a.index - b.index;
  });
  return entries.map((entry) => entry.member);
}

/**
 * Formats a weekly meeting-load report (totals, member breakdown without raw UUIDs, and trim candidates)
 * for owner/admin review in chat or email.
 */
export function formatWeeklyLoadSummary(
  week: Pick<LoadWeek, 'meetings' | 'personMinutes' | 'members' | 'series' | 'seriesCut' | 'readCut'>,
  options: {
    sortBy: LoadMemberSort;
    memberNameOf: (userId: string) => string;
    formatDuration: (minutes: number) => string;
    formatSignal: (series: LoadSeries, signal: LoadSignal) => string;
    labels: {
      title: string;
      range: string;
      total: string;
      meetingsCount: (count: number) => string;
      someone: string;
      noMembers: string;
      trimTitle: string;
      trimNone: string;
      trimCount: (series: LoadSeries) => string;
      seriesCut: string;
      readCut: string;
    };
  },
): string {
  if (!week || typeof week !== 'object') return '';
  const { labels } = options;
  const sections: string[] = [];
  const headerLines = [sanitizeInlineText(labels.title), sanitizeInlineText(labels.range)].filter((line) => line !== '');
  if (headerLines.length > 0) sections.push(headerLines.join('\n'));

  const totalLine = `${sanitizeInlineText(labels.total)}: ${sanitizeInlineText(labels.meetingsCount(safeNonNegativeInt(week.meetings)))}, ${sanitizeInlineText(options.formatDuration(safeNonNegativeInt(week.personMinutes)))}`;
  const sorted = sortLoadMembers(week.members, options.sortBy, options.memberNameOf);
  const memberLines: string[] = [totalLine];
  if (sorted.length === 0) {
    const empty = sanitizeInlineText(labels.noMembers);
    if (empty !== '') memberLines.push(empty);
  } else {
    const fallbackName = sanitizeInlineText(labels.someone);
    for (const member of sorted) {
      let rawName = '';
      try {
        rawName = options.memberNameOf(member.userId);
      } catch {
        rawName = '';
      }
      const resolved = sanitizeInlineText(rawName) || fallbackName;
      const mCount = sanitizeInlineText(labels.meetingsCount(safeNonNegativeInt(member.meetings)));
      const mTime = sanitizeInlineText(options.formatDuration(safeNonNegativeInt(member.minutes)));
      memberLines.push(`- ${resolved}: ${mCount}, ${mTime}`);
    }
  }
  sections.push(memberLines.join('\n'));

  const trimHeading = sanitizeInlineText(labels.trimTitle);
  const trimLines: string[] = trimHeading !== '' ? [`${trimHeading}:`] : [];
  const seriesList = Array.isArray(week.series)
    ? week.series.filter((entry): entry is LoadSeries => Boolean(entry && typeof entry === 'object'))
    : [];
  if (seriesList.length === 0) {
    const none = sanitizeInlineText(labels.trimNone);
    if (none !== '') trimLines.push(none);
  } else {
    for (const series of seriesList) {
      const title = sanitizeInlineText(series.title);
      if (title === '') continue;
      const safeSeries: LoadSeries = {
        ...series,
        meetings: safeNonNegativeInt(series.meetings),
        averageMinutes: safeNonNegativeInt(series.averageMinutes),
        soloMeetings: safeNonNegativeInt(series.soloMeetings),
        withMinutes: safeNonNegativeInt(series.withMinutes),
        openItems: Array.isArray(series.openItems)
          ? series.openItems.map((n) => safeNonNegativeInt(n))
          : [],
        signals: Array.isArray(series.signals)
          ? series.signals.filter((sig): sig is LoadSignal => typeof sig === 'string' && sig.trim() !== '')
          : [],
      };
      const countText = sanitizeInlineText(labels.trimCount(safeSeries));
      trimLines.push(countText !== '' ? `- ${title} (${countText})` : `- ${title}`);
      for (const signal of safeSeries.signals) {
        const reason = sanitizeInlineText(options.formatSignal(safeSeries, signal));
        if (reason !== '') trimLines.push(`  * ${reason}`);
      }
    }
  }
  if (week.seriesCut) {
    const cut = sanitizeInlineText(labels.seriesCut);
    if (cut !== '') trimLines.push(cut);
  }
  if (week.readCut) {
    const readCut = sanitizeInlineText(labels.readCut);
    if (readCut !== '') trimLines.push(readCut);
  }
  if (trimLines.length > 0) sections.push(trimLines.join('\n'));

  return sections.join('\n\n');
}
