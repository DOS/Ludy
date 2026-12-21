// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Mobile Open Actions quick-triage filters, flat/meeting/owner grouping,
// and 1-tap plain-text checklist sharing over visible RLS-authorized rows (issue #9700, Refs #4889).

import { formatDateShort, type Locale } from '../approvals/format.ts';
import {
  normalizeOpenActionsSearchQuery,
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

export { normalizeOpenActionsSearchQuery };

const CONTACT_URL_RE = /(?:https?:\/\/|\b(?:www\.|mailto:|tel:))/i;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2})(?::?(\d{2}))?)?$/;

function isObjectRow(value: unknown): value is OpenActionItemRow {
  return value !== null && typeof value === 'object';
}

function isWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isStrippedBmpInvisibleOrControl(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  );
}

function isStrippedSupplementaryCodePoint(cp: number): boolean {
  return (
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function hasKeptSurrogatePairAt(text: string, index: number): boolean {
  if (index < 0 || index + 1 >= text.length) return false;
  const high = text.charCodeAt(index);
  const low = text.charCodeAt(index + 1);
  if (high < 0xd800 || high > 0xdbff || low < 0xdc00 || low > 0xdfff) return false;
  const cp = 0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00);
  return !isStrippedSupplementaryCodePoint(cp);
}

function stripAllFormatAndInvisible(text: string): string {
  if (text.length === 0) return '';
  let out = '';
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isStrippedSupplementaryCodePoint(cp)) {
            out += text.slice(start, i);
            start = i + 2;
          }
          i += 1;
          continue;
        }
      }
      out += text.slice(start, i);
      start = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(start, i);
      start = i + 1;
      continue;
    }
    if (isStrippedBmpInvisibleOrControl(code)) {
      out += text.slice(start, i);
      start = i + 1;
    }
  }
  return start === 0 ? text : out + text.slice(start);
}

function flattenSingleLine(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  let out = '';
  let start = 0;
  let prevKeptSurrogateEnd = -1;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isStrippedSupplementaryCodePoint(cp)) {
            out += value.slice(start, i);
            start = i + 2;
          } else {
            prevKeptSurrogateEnd = i + 2;
          }
          i += 1;
          continue;
        }
      }
      out += value.slice(start, i);
      start = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(start, i);
      start = i + 1;
      continue;
    }
    if (isWhitespaceControl(code)) {
      out += value.slice(start, i) + ' ';
      start = i + 1;
      continue;
    }
    if (code === 0x200d) {
      if (prevKeptSurrogateEnd === i && hasKeptSurrogatePairAt(value, i + 1)) {
        continue;
      }
      out += value.slice(start, i);
      start = i + 1;
      continue;
    }
    if (isStrippedBmpInvisibleOrControl(code)) {
      out += value.slice(start, i);
      start = i + 1;
    }
  }
  const scrubbed = start === 0 ? value : out + value.slice(start);
  if (scrubbed === '') return '';
  return scrubbed.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function hasNonEmptyString(value: unknown): boolean {
  return flattenSingleLine(value).length > 0;
}

function normalizeIdentifier(value: unknown): string {
  return flattenSingleLine(value).toLowerCase();
}

function isEmailTokenChar(ch: string): boolean {
  return ch !== '' && ch !== '@' && ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r';
}

function hasEmailAddress(text: string): boolean {
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor);
    if (at === -1) return false;
    const hasLocal = at > 0 && isEmailTokenChar(text[at - 1] ?? '');
    let i = at + 1;
    let domainLabelLen = 0;
    let sawDot = false;
    let afterDotLen = 0;
    while (i < text.length && isEmailTokenChar(text[i] ?? '')) {
      const ch = text[i] ?? '';
      if (ch === '.') {
        if (domainLabelLen > 0) sawDot = true;
      } else if (sawDot) {
        afterDotLen += 1;
      } else {
        domainLabelLen += 1;
      }
      i += 1;
    }
    if (hasLocal && sawDot && afterDotLen > 0) return true;
    cursor = i > at + 1 ? i : at + 1;
  }
  return false;
}

function hasPhoneNumber(text: string): boolean {
  let digitCount = 0;
  let inRun = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch >= '0' && ch <= '9') {
      inRun = true;
      digitCount += 1;
      if (digitCount >= 7) return true;
    } else if (inRun && (ch === ' ' || ch === '-' || ch === '.' || ch === '(' || ch === ')')) {
      // Continue phone separator run
    } else {
      inRun = false;
      digitCount = 0;
    }
  }
  return false;
}

function containsContactOrUrl(text: string): boolean {
  return hasEmailAddress(text) || CONTACT_URL_RE.test(text) || hasPhoneNumber(text);
}

function cleanChecklistOwner(value: unknown): string | null {
  const text = flattenSingleLine(value);
  if (text === '') return null;
  const rawProbe = stripAllFormatAndInvisible(text).trim();
  const nfkcProbe = stripAllFormatAndInvisible(flattenSingleLine(text.normalize('NFKC'))).trim();
  if (
    rawProbe === '' ||
    nfkcProbe === '' ||
    containsContactOrUrl(rawProbe) ||
    containsContactOrUrl(nfkcProbe)
  ) {
    return null;
  }
  return text;
}

function isValidCalendarYmd(value: string): boolean {
  const match = YMD_RE.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const time = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(time)) return false;
  const probe = new Date(time);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  if (YMD_RE.test(trimmed)) return isValidCalendarYmd(trimmed);
  const iso = ISO_DATETIME_RE.exec(trimmed);
  if (!iso?.[1] || !iso[2] || !iso[3]) return false;
  if (!isValidCalendarYmd(iso[1])) return false;
  const hour = Number(iso[2]);
  const minute = Number(iso[3]);
  const second = iso[4] !== undefined ? Number(iso[4]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (iso[7] !== undefined) {
    const offsetHour = Number(iso[7]);
    const offsetMinute = iso[8] !== undefined ? Number(iso[8]) : 0;
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(new Date(trimmed).getTime());
}

function safeValidDateString(value: unknown): string {
  if (!isValidDateString(value)) return '';
  return value.trim();
}

function dedupeValidRows(rows: readonly OpenActionItemRow[]): OpenActionItemRow[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const out: OpenActionItemRow[] = [];
  for (const row of rows) {
    if (!isObjectRow(row)) continue;
    const id = normalizeIdentifier(row.id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

/** Counts unique non-empty whitespace-delimited search tokens in a raw Open Actions query. */
export function countOpenActionsSearchWords(raw: unknown): number {
  const normalized = flattenSingleLine(normalizeOpenActionsSearchQuery(raw));
  if (normalized === '') return 0;
  const words = normalized
    .normalize('NFC')
    .toLowerCase()
    .split(/\s+/u)
    .filter((w) => w.length > 0);
  return new Set(words).size;
}

/** True when any server-side query filter (ownerScope, overdueOnly, search, or entity) is active. */
export function hasActiveOpenActionsQueryFilters(
  state: Pick<OpenActionsFilterState, 'ownerScope' | 'overdueOnly' | 'q' | 'partyId' | 'dealId' | 'projectId'>,
): boolean {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  return (
    state.ownerScope === 'mine' ||
    state.ownerScope === 'unassigned' ||
    state.overdueOnly === true ||
    flattenSingleLine(normalizeOpenActionsSearchQuery(state.q)).length > 0 ||
    hasNonEmptyString(state.partyId) ||
    hasNonEmptyString(state.dealId) ||
    hasNonEmptyString(state.projectId)
  );
}

/** True when any filter OR non-default grouping mode is active (controls 1-tap Reset visibility). */
export function hasActiveOpenActionsFilters(state: OpenActionsFilterState): boolean {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  return (
    hasActiveOpenActionsQueryFilters(state) ||
    state.groupBy === 'meeting' ||
    state.groupBy === 'owner'
  );
}

/** Groups visible open action items by source meeting while preserving first-appearance urgency order. */
export function groupOpenActionsByMeeting(
  rows: readonly OpenActionItemRow[],
): OpenActionMeetingGroup[] {
  if (!Array.isArray(rows)) return [];
  const groups = new Map<string, OpenActionMeetingGroup>();
  for (const row of rows) {
    if (!isObjectRow(row)) continue;
    const meetingId = normalizeIdentifier(row.meetingId);
    if (meetingId === '') continue;
    const existing = groups.get(meetingId);
    if (existing) {
      existing.rows.push(row);
      if (existing.meetingTitle === '') {
        const candidateTitle = flattenSingleLine(row.meetingTitle);
        if (candidateTitle !== '') existing.meetingTitle = candidateTitle;
      }
      if (existing.heldAt === '') {
        const candidateHeldAt = safeValidDateString(row.heldAt);
        if (candidateHeldAt !== '') existing.heldAt = candidateHeldAt;
      }
    } else {
      groups.set(meetingId, {
        key: `meeting:${meetingId}`,
        meetingId,
        meetingTitle: flattenSingleLine(row.meetingTitle),
        heldAt: safeValidDateString(row.heldAt),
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
  const fallbackLabel = flattenSingleLine(unassignedLabel);
  if (!row || typeof row !== 'object') {
    return {
      key: 'unassigned',
      label: fallbackLabel,
      unassigned: true,
    };
  }
  const whoUserId = normalizeIdentifier(row.whoUserId);
  const spoken = flattenSingleLine(row.who);
  const seat = flattenSingleLine(row.assigneeSeat);

  if (whoUserId !== '') {
    const label = spoken || seat || fallbackLabel;
    return {
      key: `user:${whoUserId}`,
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
    label: fallbackLabel,
    unassigned: true,
  };
}

/** Groups visible open action items by owner while preserving first-appearance urgency order. */
export function groupOpenActionsByOwner(
  rows: readonly OpenActionItemRow[],
  unassignedLabel: string,
): OpenActionOwnerGroup[] {
  if (!Array.isArray(rows)) return [];
  const fallbackLabel = flattenSingleLine(unassignedLabel);
  const groups = new Map<string, OpenActionOwnerGroup>();
  for (const row of rows) {
    if (!isObjectRow(row)) continue;
    const meta = openActionOwnerMeta(row, fallbackLabel);
    const existing = groups.get(meta.key);
    if (existing) {
      existing.rows.push(row);
      if (existing.label === fallbackLabel && !meta.unassigned && meta.label !== fallbackLabel) {
        existing.label = meta.label;
      }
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
  const uniqueRows = dedupeValidRows(rows);
  if (groupBy === 'flat') {
    return uniqueRows.map((row) => ({
      kind: 'row',
      key: `row:${normalizeIdentifier(row.id)}`,
      row,
    }));
  }

  const out: OpenActionsListEntry[] = [];
  if (groupBy === 'meeting') {
    const groups = groupOpenActionsByMeeting(uniqueRows);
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
        out.push({ kind: 'row', key: `row:${normalizeIdentifier(row.id)}`, row });
      }
    }
    return out;
  }

  const groups = groupOpenActionsByOwner(uniqueRows, unassignedLabel);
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
      out.push({ kind: 'row', key: `row:${normalizeIdentifier(row.id)}`, row });
    }
  }
  return out;
}

function formatChecklistRowLine(
  row: OpenActionItemRow,
  options: { locale: Locale; includeOwner: boolean; includeMeeting: boolean },
): string | null {
  if (!isObjectRow(row)) return null;
  const isVi = options.locale === 'vi';
  const title = flattenSingleLine(row.title);
  if (title === '') return null;
  const validWhenDate = safeValidDateString(row.whenDate);
  const due =
    validWhenDate !== ''
      ? formatDateShort(validWhenDate, options.locale)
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

function filterChecklistCandidateRows(rows: readonly OpenActionItemRow[]): OpenActionItemRow[] {
  const uniqueRows = dedupeValidRows(rows);
  const out: OpenActionItemRow[] = [];
  for (const row of uniqueRows) {
    if (flattenSingleLine(row.title) === '') continue;
    out.push(row);
  }
  return out;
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
  if (!input || !Array.isArray(input.rows) || input.rows.length === 0) return null;
  const candidates = filterChecklistCandidateRows(input.rows);
  if (candidates.length === 0) return null;

  const isVi = input.locale === 'vi';
  const unassignedLabel = isVi ? 'Chưa giao' : 'Unassigned';
  const bodyLines: string[] = [];
  let emittedCount = 0;

  if (input.groupBy === 'flat') {
    const flatLines: string[] = [];
    for (const row of candidates) {
      const line = formatChecklistRowLine(row, {
        locale: input.locale,
        includeOwner: true,
        includeMeeting: true,
      });
      if (line !== null) {
        flatLines.push(line);
      }
    }
    if (flatLines.length === 0) return null;
    emittedCount = flatLines.length;
    bodyLines.push('', ...flatLines);
  } else if (input.groupBy === 'meeting') {
    const groups = groupOpenActionsByMeeting(candidates);
    for (const group of groups) {
      const groupLines: string[] = [];
      for (const row of group.rows) {
        const line = formatChecklistRowLine(row, {
          locale: input.locale,
          includeOwner: true,
          includeMeeting: false,
        });
        if (line !== null) {
          groupLines.push(line);
        }
      }
      if (groupLines.length === 0) continue;
      const safeTitle = flattenSingleLine(group.meetingTitle);
      const validHeldAt = safeValidDateString(group.heldAt);
      const dateText = validHeldAt !== '' ? formatDateShort(validHeldAt, input.locale) : '';
      const heading =
        safeTitle && dateText
          ? `${safeTitle} (${dateText})`
          : safeTitle || dateText || (isVi ? 'Cuộc họp' : 'Meeting');
      bodyLines.push('', heading, ...groupLines);
      emittedCount += groupLines.length;
    }
  } else {
    const groups = groupOpenActionsByOwner(candidates, unassignedLabel);
    const mergedSections = new Map<string, { label: string; lines: string[] }>();
    for (const group of groups) {
      const groupLines: string[] = [];
      for (const row of group.rows) {
        const line = formatChecklistRowLine(row, {
          locale: input.locale,
          includeOwner: false,
          includeMeeting: true,
        });
        if (line !== null) {
          groupLines.push(line);
        }
      }
      if (groupLines.length === 0) continue;
      const safeLabel = cleanChecklistOwner(group.label) ?? unassignedLabel;
      const sectionKey = safeLabel.normalize('NFC').toLowerCase();
      const existing = mergedSections.get(sectionKey);
      if (existing) {
        existing.lines.push(...groupLines);
      } else {
        mergedSections.set(sectionKey, { label: safeLabel, lines: groupLines });
      }
    }
    for (const section of mergedSections.values()) {
      bodyLines.push('', section.label, ...section.lines);
      emittedCount += section.lines.length;
    }
  }

  if (emittedCount === 0) return null;
  const header = isVi
    ? `Danh sách việc mở (${emittedCount})`
    : `Open action items (${emittedCount})`;
  return [header, ...bodyLines].join('\n').trim();
}
