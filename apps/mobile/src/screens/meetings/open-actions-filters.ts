// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Mobile Open Actions quick-triage filters, flat/meeting/owner grouping,
// and 1-tap plain-text checklist sharing over visible RLS-authorized rows (issue #9700, Refs #4889).

import { formatDateShort, type Locale } from '../approvals/format.ts';
import {
  normalizeOpenActionsSearchQuery,
  OPEN_ACTIONS_SEARCH_MAX,
  OPEN_ACTIONS_WORDS_MAX,
  type OpenActionItemRow,
  type OpenActionOwnerScope,
} from './model.ts';

export const OPEN_ACTIONS_GROUP_MODES = ['flat', 'meeting', 'owner'] as const;
export type OpenActionsGroupMode = (typeof OPEN_ACTIONS_GROUP_MODES)[number];

export interface OpenActionsFilterState {
  ownerScope: OpenActionOwnerScope;
  overdueOnly: boolean;
  q: string;
  partyId: string | null;
  dealId: string | null;
  projectId: string | null;
  groupBy: OpenActionsGroupMode;
}

export const DEFAULT_OPEN_ACTIONS_FILTER_STATE: Readonly<OpenActionsFilterState> = Object.freeze({
  ownerScope: 'all',
  overdueOnly: false,
  q: '',
  partyId: null,
  dealId: null,
  projectId: null,
  groupBy: 'flat',
});

export interface OpenActionMeetingGroup {
  key: string;
  meetingId: string;
  meetingTitle: string;
  heldAt: string;
  rows: OpenActionItemRow[];
}

export interface OpenActionOwnerGroup {
  key: string;
  label: string;
  unassigned: boolean;
  rows: OpenActionItemRow[];
}

export type OpenActionsListEntry =
  | {
      kind: 'header';
      key: string;
      title: string;
      subtitle: string | null;
      count: number;
      meetingId: string | null;
    }
  | {
      kind: 'row';
      key: string;
      row: OpenActionItemRow;
    };

export { normalizeOpenActionsSearchQuery, OPEN_ACTIONS_SEARCH_MAX, OPEN_ACTIONS_WORDS_MAX };

const CONTACT_VALUE_RE = /(?:\S+@\S+\.\S+|\+?\d[\d\s().-]{6,}\d)/;

function safeTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function flattenSingleLine(value: unknown): string {
  const raw = safeTrimmedString(value);
  if (raw === '') return '';
  return raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
}

function cleanChecklistOwner(value: unknown): string | null {
  const text = flattenSingleLine(value);
  if (text === '' || CONTACT_VALUE_RE.test(text)) return null;
  return text;
}

/** Counts unique non-empty whitespace-delimited search tokens in a raw Open Actions query. */
export function countOpenActionsSearchWords(raw: unknown): number {
  if (typeof raw !== 'string') return 0;
  const words = raw
    .replaceAll('\u0000', '')
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length > 0);
  return new Set(words).size;
}

/** True when any server-side query filter (ownerScope, overdueOnly, search, or entity) is active. */
export function hasActiveOpenActionsQueryFilters(
  state: Pick<OpenActionsFilterState, 'ownerScope' | 'overdueOnly' | 'q' | 'partyId' | 'dealId' | 'projectId'>,
): boolean {
  return (
    state.ownerScope !== 'all' ||
    state.overdueOnly ||
    normalizeOpenActionsSearchQuery(state.q).length > 0 ||
    state.partyId !== null ||
    state.dealId !== null ||
    state.projectId !== null
  );
}

/** True when any filter OR non-default grouping mode is active (controls 1-tap Reset visibility). */
export function hasActiveOpenActionsFilters(state: OpenActionsFilterState): boolean {
  return hasActiveOpenActionsQueryFilters(state) || state.groupBy !== 'flat';
}

/** Groups visible open action items by source meeting while preserving first-appearance urgency order. */
export function groupOpenActionsByMeeting(
  rows: readonly OpenActionItemRow[],
): OpenActionMeetingGroup[] {
  const groups = new Map<string, OpenActionMeetingGroup>();
  for (const row of rows) {
    const existing = groups.get(row.meetingId);
    if (existing) {
      existing.rows.push(row);
    } else {
      groups.set(row.meetingId, {
        key: `meeting:${row.meetingId}`,
        meetingId: row.meetingId,
        meetingTitle: safeTrimmedString(row.meetingTitle),
        heldAt: safeTrimmedString(row.heldAt),
        rows: [row],
      });
    }
  }
  return [...groups.values()];
}

/** Resolves deterministic owner grouping key and display label for a visible open action item. */
export function openActionOwnerMeta(
  row: Pick<OpenActionItemRow, 'whoUserId' | 'who' | 'assigneeSeat'>,
  unassignedLabel: string,
): { key: string; label: string; unassigned: boolean } {
  const whoUserId = safeTrimmedString(row.whoUserId);
  const spoken = safeTrimmedString(row.who);
  const seat = safeTrimmedString(row.assigneeSeat);

  if (whoUserId !== '') {
    const label = spoken || seat || unassignedLabel;
    return {
      key: `user:${whoUserId.toLowerCase()}`,
      label,
      unassigned: false,
    };
  }
  if (seat !== '') {
    return {
      key: `seat:${seat.normalize('NFC').toLowerCase()}`,
      label: seat,
      unassigned: false,
    };
  }
  if (spoken !== '') {
    return {
      key: `spoken:${spoken.normalize('NFC').toLowerCase()}`,
      label: spoken,
      unassigned: false,
    };
  }
  return {
    key: 'unassigned',
    label: unassignedLabel,
    unassigned: true,
  };
}

/** Groups visible open action items by owner while preserving first-appearance urgency order. */
export function groupOpenActionsByOwner(
  rows: readonly OpenActionItemRow[],
  unassignedLabel: string,
): OpenActionOwnerGroup[] {
  const groups = new Map<string, OpenActionOwnerGroup>();
  for (const row of rows) {
    const meta = openActionOwnerMeta(row, unassignedLabel);
    const existing = groups.get(meta.key);
    if (existing) {
      existing.rows.push(row);
    } else {
      groups.set(meta.key, {
        key: `owner:${meta.key}`,
        label: meta.label,
        unassigned: meta.unassigned,
        rows: [row],
      });
    }
  }
  return [...groups.values()];
}

/**
 * Flattens visible open action rows with group headers for React Native `FlatList`
 * so grouped modes stay virtualized without nested scroll views.
 */
export function buildOpenActionsFlatListItems(
  rows: readonly OpenActionItemRow[],
  groupBy: OpenActionsGroupMode,
  locale: Locale,
  unassignedLabel: string,
): OpenActionsListEntry[] {
  if (groupBy === 'flat') {
    return rows.map((row) => ({ kind: 'row', key: `row:${row.id}`, row }));
  }

  const out: OpenActionsListEntry[] = [];
  if (groupBy === 'meeting') {
    const groups = groupOpenActionsByMeeting(rows);
    for (const group of groups) {
      out.push({
        kind: 'header',
        key: `hdr:${group.key}`,
        title: group.meetingTitle,
        subtitle: group.heldAt ? formatDateShort(group.heldAt, locale) : null,
        count: group.rows.length,
        meetingId: group.meetingId,
      });
      for (const row of group.rows) {
        out.push({ kind: 'row', key: `row:${row.id}`, row });
      }
    }
    return out;
  }

  const groups = groupOpenActionsByOwner(rows, unassignedLabel);
  for (const group of groups) {
    out.push({
      kind: 'header',
      key: `hdr:${group.key}`,
      title: group.label,
      subtitle: null,
      count: group.rows.length,
      meetingId: null,
    });
    for (const row of group.rows) {
      out.push({ kind: 'row', key: `row:${row.id}`, row });
    }
  }
  return out;
}

function formatChecklistRowLine(
  row: OpenActionItemRow,
  options: { locale: Locale; includeOwner: boolean; includeMeeting: boolean },
): string {
  const isVi = options.locale === 'vi';
  const title = flattenSingleLine(row.title);
  const due = row.whenDate
    ? formatDateShort(row.whenDate, options.locale)
    : flattenSingleLine(row.when);
  const owner =
    cleanChecklistOwner(row.assigneeSeat) ??
    cleanChecklistOwner(row.who) ??
    (!row.assigned ? (isVi ? 'Chưa giao' : 'Unassigned') : null);
  const meetingTitle = flattenSingleLine(row.meetingTitle);

  const metaParts: string[] = [];
  if (options.includeOwner && owner) {
    metaParts.push(owner);
  }
  if (due !== '') {
    const overdueSuffix = row.overdue ? (isVi ? ' [Quá hạn]' : ' [Overdue]') : '';
    metaParts.push(`${isVi ? 'Hạn' : 'Due'}: ${due}${overdueSuffix}`);
  } else if (row.overdue) {
    metaParts.push(isVi ? 'Quá hạn' : 'Overdue');
  }
  if (options.includeMeeting && meetingTitle !== '') {
    metaParts.push(meetingTitle);
  }

  const suffix = metaParts.length > 0 ? ` (${metaParts.join(' | ')})` : '';
  return `- [ ] ${title}${suffix}`;
}

/**
 * Formats strictly the currently visible RLS-authorized open action rows into a clean plain-text
 * checklist ready to paste into Zalo or team chat, respecting the active grouping mode.
 */
export function formatOpenActionsChecklistForShare(input: {
  rows: readonly OpenActionItemRow[];
  groupBy: OpenActionsGroupMode;
  locale: Locale;
}): string | null {
  if (!Array.isArray(input.rows) || input.rows.length === 0) return null;
  const isVi = input.locale === 'vi';
  const unassignedLabel = isVi ? 'Chưa giao' : 'Unassigned';
  const out: string[] = [];
  out.push(
    isVi
      ? `Danh sách việc mở (${input.rows.length})`
      : `Open action items (${input.rows.length})`,
  );

  if (input.groupBy === 'flat') {
    out.push('');
    for (const row of input.rows) {
      out.push(
        formatChecklistRowLine(row, {
          locale: input.locale,
          includeOwner: true,
          includeMeeting: true,
        }),
      );
    }
    return out.join('\n').trim();
  }

  if (input.groupBy === 'meeting') {
    const groups = groupOpenActionsByMeeting(input.rows);
    for (const group of groups) {
      const dateText = group.heldAt ? formatDateShort(group.heldAt, input.locale) : '';
      const heading = dateText ? `${group.meetingTitle} (${dateText})` : group.meetingTitle;
      out.push('');
      out.push(heading);
      for (const row of group.rows) {
        out.push(
          formatChecklistRowLine(row, {
            locale: input.locale,
            includeOwner: true,
            includeMeeting: false,
          }),
        );
      }
    }
    return out.join('\n').trim();
  }

  const groups = groupOpenActionsByOwner(input.rows, unassignedLabel);
  for (const group of groups) {
    const safeLabel = cleanChecklistOwner(group.label) ?? unassignedLabel;
    out.push('');
    out.push(safeLabel);
    for (const row of group.rows) {
      out.push(
        formatChecklistRowLine(row, {
          locale: input.locale,
          includeOwner: false,
          includeMeeting: true,
        }),
      );
    }
  }
  return out.join('\n').trim();
}
