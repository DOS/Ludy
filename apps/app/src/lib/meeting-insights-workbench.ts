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
import { copyTextWithFallback } from './project-calendar-ics.ts';

type TrackerHit = TrackerHits['hits'][number];
type TrackerWeekTerm = TrackerWeek['terms'][number];

export const SEARCH_STAGE_FILTERS = ['all', 'published', 'draft'] as const;
export type SearchStageFilter = (typeof SEARCH_STAGE_FILTERS)[number];

export const SEARCH_VIEW_MODES = ['flat', 'meeting'] as const;
export type SearchViewMode = (typeof SEARCH_VIEW_MODES)[number];

export const LOAD_MEMBER_SORTS = ['minutes', 'meetings'] as const;
export type LoadMemberSort = (typeof LOAD_MEMBER_SORTS)[number];

const RAW_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;

function stripUnsafeChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\t' || ch === '\n' || ch === '\r') {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (!isControl && !isBidi) {
      out += ch;
    }
  }
  return out;
}

function sanitizeInlineText(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

/**
 * Copies non-empty plain text using `copyPlainText` when `navigator.clipboard.writeText` is available,
 * falling back to `copyTextWithFallback` only when the Clipboard API is absent.
 */
export async function copyInsightsText(text: string): Promise<boolean> {
  if (text === '') return false;
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (clipboard?.writeText) {
    return copyPlainText(text, clipboard);
  }
  return copyTextWithFallback(text);
}

/** Counts hits by stage (`all`, `published`, `draft`) and distinct meetings over an already-returned page. */
export function summarizeSearchHits(
  hits: readonly Pick<MeetingSearchHit, 'meetingId' | 'stage'>[],
): { counts: Record<SearchStageFilter, number>; meetingCount: number } {
  let published = 0;
  let draft = 0;
  const meetingIds = new Set<string>();
  for (const hit of hits) {
    if (hit.stage === 'published') published += 1;
    else if (hit.stage === 'draft') draft += 1;
    meetingIds.add(hit.meetingId);
  }
  return {
    counts: { all: hits.length, published, draft },
    meetingCount: meetingIds.size,
  };
}

/** Filters an already-returned search page by transcript stage without any extra RPC. */
export function filterSearchHits<H extends Pick<MeetingSearchHit, 'stage'>>(
  hits: readonly H[],
  stage: SearchStageFilter,
): H[] {
  if (stage === 'all') return [...hits];
  return hits.filter((hit) => hit.stage === stage);
}

/** Groups search hits by meeting while preserving the server's first-seen order. */
export function groupSearchHitsByMeeting<
  H extends Pick<MeetingSearchHit, 'meetingId' | 'meetingTitle' | 'heldAt'>,
>(
  hits: readonly H[],
): Array<{ meetingId: string; meetingTitle: string; heldAt: string; hits: H[] }> {
  const groups = new Map<string, { meetingId: string; meetingTitle: string; heldAt: string; hits: H[] }>();
  for (const hit of hits) {
    const existing = groups.get(hit.meetingId);
    if (existing) {
      existing.hits.push(hit);
    } else {
      groups.set(hit.meetingId, {
        meetingId: hit.meetingId,
        meetingTitle: hit.meetingTitle,
        heldAt: hit.heldAt,
        hits: [hit],
      });
    }
  }
  return [...groups.values()];
}

/**
 * Formats a single search hit quote as `<Meeting title> [mm:ss] <Speaker>: <line>`,
 * stripping bidi/control characters and raw UUIDs.
 */
export function formatSearchQuote(
  hit: Pick<MeetingSearchHit, 'meetingTitle' | 'startSeconds' | 'speakerLabel' | 'text'>,
  formatTime: (seconds: number) => string,
): string {
  const line = sanitizeInlineText(hit.text);
  if (line === '') return '';
  const title = sanitizeInlineText(hit.meetingTitle);
  const time = sanitizeInlineText(formatTime(hit.startSeconds));
  const speaker = sanitizeInlineText(hit.speakerLabel);
  const headParts: string[] = [];
  if (title !== '') headParts.push(title);
  if (time !== '') headParts.push(`[${time}]`);
  if (speaker !== '') headParts.push(speaker);
  return headParts.length > 0 ? `${headParts.join(' ')}: ${line}` : line;
}

/** Filters tracker hits or weekly tracker terms with Vietnamese diacritic-insensitive word matching. */
export function filterTrackerTerms<T extends { term: string }>(items: readonly T[], query: string): T[] {
  const words = foldSearchText(query)
    .split(' ')
    .filter((word) => word !== '');
  if (words.length === 0) return [...items];
  return items.filter((item) => {
    const hay = foldSearchText(item.term);
    return words.every((word) => hay.includes(word));
  });
}

function findMatchingExcerpt(
  term: string,
  second: number,
  segments: readonly Pick<TranscriptSegment, 'startSeconds' | 'speakerLabel' | 'text'>[],
): { speaker: string; text: string } | null {
  const atSecond = segments.filter((seg) => Math.max(0, Math.floor(seg.startSeconds)) === second);
  if (atSecond.length === 0) return null;
  const termWords = foldSearchText(term)
    .split(' ')
    .filter((w) => w !== '');
  const matched =
    (termWords.length > 0
      ? atSecond.find((seg) => {
          const hay = foldSearchText(seg.text);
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
  if (hits.length === 0) return '';
  const blocks: string[] = [];
  const heading = sanitizeInlineText(labels.title);
  if (heading !== '') blocks.push(heading);

  const itemBlocks: string[] = [];
  for (const hit of hits) {
    const term = sanitizeInlineText(hit.term);
    if (term === '') continue;
    const countLabel = sanitizeInlineText(labels.times(hit.count));
    const header = countLabel !== '' ? `- ${term} (${countLabel})` : `- ${term}`;
    const excerptLines: string[] = [];
    const fallbackTimes: string[] = [];
    for (const sec of hit.seconds) {
      const time = sanitizeInlineText(formatTime(sec));
      if (time === '') continue;
      const excerpt = findMatchingExcerpt(hit.term, sec, segments);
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

/** Formats visible weekly keyword tracker results as clean plain text without raw UUIDs or bidi chars. */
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
  if (terms.length === 0) return '';
  const termBlocks: string[] = [];
  for (const entry of terms) {
    const term = sanitizeInlineText(entry.term);
    if (term === '') continue;
    const countLabel = sanitizeInlineText(labels.times(entry.count));
    const lines: string[] = [countLabel !== '' ? `- ${term} (${countLabel})` : `- ${term}`];
    for (const meeting of entry.meetings) {
      const title = sanitizeInlineText(meeting.title);
      if (title === '') continue;
      const meetingCount = sanitizeInlineText(labels.inMeeting(meeting.count));
      lines.push(meetingCount !== '' ? `  * ${title} (${meetingCount})` : `  * ${title}`);
    }
    if (entry.moreMeetings > 0) {
      const more = sanitizeInlineText(labels.moreMeetings(entry.moreMeetings));
      if (more !== '') lines.push(`  * ${more}`);
    }
    termBlocks.push(lines.join('\n'));
  }
  if (termBlocks.length === 0) return '';

  const sections: string[] = [];
  const headerLines = [sanitizeInlineText(labels.title), sanitizeInlineText(labels.range)].filter((line) => line !== '');
  if (headerLines.length > 0) sections.push(headerLines.join('\n'));
  sections.push(termBlocks.join('\n'));
  if (week.cut) {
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
  return members
    .map((member, index) => ({
      member,
      index,
      label: labelOf ? sanitizeInlineText(labelOf(member.userId)) : '',
    }))
    .sort((a, b) => {
      const primary =
        sortBy === 'meetings'
          ? b.member.meetings - a.member.meetings
          : b.member.minutes - a.member.minutes;
      if (primary !== 0) return primary;
      const secondary =
        sortBy === 'meetings'
          ? b.member.minutes - a.member.minutes
          : b.member.meetings - a.member.meetings;
      if (secondary !== 0) return secondary;
      if (labelOf) {
        const byLabel = a.label.localeCompare(b.label, 'vi');
        if (byLabel !== 0) return byLabel;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.member);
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
  const { labels } = options;
  const sections: string[] = [];
  const headerLines = [sanitizeInlineText(labels.title), sanitizeInlineText(labels.range)].filter((line) => line !== '');
  if (headerLines.length > 0) sections.push(headerLines.join('\n'));

  const totalLine = `${sanitizeInlineText(labels.total)}: ${sanitizeInlineText(labels.meetingsCount(week.meetings))}, ${sanitizeInlineText(options.formatDuration(week.personMinutes))}`;
  const sorted = sortLoadMembers(week.members, options.sortBy, options.memberNameOf);
  const memberLines: string[] = [totalLine];
  if (sorted.length === 0) {
    const empty = sanitizeInlineText(labels.noMembers);
    if (empty !== '') memberLines.push(empty);
  } else {
    const fallbackName = sanitizeInlineText(labels.someone);
    for (const member of sorted) {
      const resolved = sanitizeInlineText(options.memberNameOf(member.userId)) || fallbackName;
      const mCount = sanitizeInlineText(labels.meetingsCount(member.meetings));
      const mTime = sanitizeInlineText(options.formatDuration(member.minutes));
      memberLines.push(`- ${resolved}: ${mCount}, ${mTime}`);
    }
  }
  sections.push(memberLines.join('\n'));

  const trimHeading = sanitizeInlineText(labels.trimTitle);
  const trimLines: string[] = trimHeading !== '' ? [`${trimHeading}:`] : [];
  if (week.series.length === 0) {
    const none = sanitizeInlineText(labels.trimNone);
    if (none !== '') trimLines.push(none);
  } else {
    for (const series of week.series) {
      const title = sanitizeInlineText(series.title);
      if (title === '') continue;
      const countText = sanitizeInlineText(labels.trimCount(series));
      trimLines.push(countText !== '' ? `- ${title} (${countText})` : `- ${title}`);
      for (const signal of series.signals) {
        const reason = sanitizeInlineText(options.formatSignal(series, signal));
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
