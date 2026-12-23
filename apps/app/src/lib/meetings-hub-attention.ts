// SPDX-License-Identifier: AGPL-3.0-only
import type { MeetingListItem } from '@ludy/kernel-contract';

const MAX_ATTENTION_TOP_MEETINGS = 3;
const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type MeetingsHubAttentionInputItem = Pick<
  MeetingListItem,
  'id' | 'title' | 'status' | 'hasTranscript' | 'startedAt' | 'createdAt' | 'openActionCount'
>;

export interface BuildMeetingsHubAttentionOptions {
  readonly maxTopMeetings?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly recentWindowMs?: number | undefined;
}

export interface MeetingsHubAttentionItem {
  readonly id: string;
  readonly title: string;
  readonly openActionCount: number;
}

export interface MeetingsHubAttentionSummary {
  readonly meetingsWithOpenActionsCount: number;
  readonly totalOpenActions: number;
  readonly readyRecentCount: number;
  readonly topMeetings: readonly MeetingsHubAttentionItem[];
  readonly hasAttention: boolean;
}

const EMPTY_SUMMARY: MeetingsHubAttentionSummary = Object.freeze({
  meetingsWithOpenActionsCount: 0,
  totalOpenActions: 0,
  readyRecentCount: 0,
  topMeetings: Object.freeze([]),
  hasAttention: false,
});

function isUnsafeTitleCodePoint(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    code === 0xfeff
  );
}

function sanitizeTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let cleaned = '';
  for (const ch of raw.replace(/[\t\r\n]+/g, ' ')) {
    if (!isUnsafeTitleCodePoint(ch.codePointAt(0) ?? 0)) cleaned += ch;
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

function parseTimestampMs(item: Partial<MeetingsHubAttentionInputItem>): number {
  const started = typeof item.startedAt === 'string' ? Date.parse(item.startedAt) : Number.NaN;
  if (Number.isFinite(started)) return started;
  const created = typeof item.createdAt === 'string' ? Date.parse(item.createdAt) : Number.NaN;
  return Number.isFinite(created) ? created : Number.NEGATIVE_INFINITY;
}

function positiveWholeCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}

/**
 * Derives a zero-RPC Post-Meeting Attention Summary from the already-loaded Meetings list.
 * Defensive against null, missing, or non-finite fields so malformed list rows never throw.
 * Counts readyRecentCount only for meetings that are completed or ready with a transcript
 * within the recent window (default 7 days) on startedAt ?? createdAt.
 */
export function buildMeetingsHubAttention(
  meetings: readonly (MeetingsHubAttentionInputItem | null | undefined)[] | null | undefined,
  options: BuildMeetingsHubAttentionOptions = {},
): MeetingsHubAttentionSummary {
  if (!Array.isArray(meetings) || meetings.length === 0) {
    return EMPTY_SUMMARY;
  }

  const maxTopMeetings = options.maxTopMeetings ?? MAX_ATTENTION_TOP_MEETINGS;
  const limit =
    typeof maxTopMeetings === 'number' && Number.isFinite(maxTopMeetings) && maxTopMeetings > 0
      ? Math.floor(maxTopMeetings)
      : 0;
  const nowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const windowMs =
    typeof options.recentWindowMs === 'number' &&
    Number.isFinite(options.recentWindowMs) &&
    options.recentWindowMs > 0
      ? options.recentWindowMs
      : RECENT_WINDOW_MS;
  const recentCutoffMs = nowMs - windowMs;

  let meetingsWithOpenActionsCount = 0;
  let totalOpenActions = 0;
  let readyRecentCount = 0;

  const candidatesById = new Map<
    string,
    { id: string; title: string; openActionCount: number; timestampMs: number }
  >();

  for (const rawItem of meetings) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const timestampMs = parseTimestampMs(rawItem);
    const isTranscriptReady =
      rawItem.status === 'completed' || (rawItem.status === 'ready' && rawItem.hasTranscript === true);
    if (isTranscriptReady && Number.isFinite(timestampMs) && timestampMs >= recentCutoffMs) {
      readyRecentCount += 1;
    }

    const openCount = positiveWholeCount(rawItem.openActionCount);
    if (openCount <= 0) continue;

    meetingsWithOpenActionsCount += 1;
    totalOpenActions += openCount;

    const safeId = typeof rawItem.id === 'string' ? rawItem.id.trim() : '';
    if (safeId === '') continue;

    const candidate = {
      id: safeId,
      title: sanitizeTitle(rawItem.title),
      openActionCount: openCount,
      timestampMs,
    };
    const existing = candidatesById.get(safeId);
    if (
      existing === undefined ||
      candidate.timestampMs > existing.timestampMs ||
      (candidate.timestampMs === existing.timestampMs && candidate.openActionCount > existing.openActionCount)
    ) {
      candidatesById.set(safeId, candidate);
    }
  }

  const topMeetings: MeetingsHubAttentionItem[] =
    limit > 0
      ? [...candidatesById.values()]
          .toSorted((a, b) => {
            if (a.timestampMs !== b.timestampMs) {
              return b.timestampMs > a.timestampMs ? 1 : -1;
            }
            return b.openActionCount - a.openActionCount || a.id.localeCompare(b.id);
          })
          .slice(0, limit)
          .map(({ id, title, openActionCount }) => ({ id, title, openActionCount }))
      : [];

  return {
    meetingsWithOpenActionsCount,
    totalOpenActions,
    readyRecentCount,
    topMeetings,
    hasAttention: meetingsWithOpenActionsCount > 0,
  };
}
