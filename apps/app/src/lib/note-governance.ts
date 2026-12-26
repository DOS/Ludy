// SPDX-License-Identifier: AGPL-3.0-only
// Pure Wiki & SOP governance helpers for Notes (Wave 19B Slice 3, Refs #8780, Refs #8774):
// KPI aggregation, Vietnamese-folded search/status filtering, deterministic review-priority sorting,
// cycle-safe parent breadcrumb paths and sub-page counts, and CSV-injection-safe UTF-8 BOM export.
import { isSopReviewOverdue, type NoteSummary } from '@ludy/kernel-contract';
import { foldSearchText } from './note-editor-commands.ts';

export const GOVERNANCE_STATUS_FILTERS = ['all', 'active', 'review_due', 'draft', 'archived', 'wiki'] as const;
export type GovernanceStatusFilter = (typeof GOVERNANCE_STATUS_FILTERS)[number];

export interface NoteAckSummary {
  ackedCount: number;
  targetCount: number;
  needsMyAck: boolean;
}

export type NoteLookup<T> = Readonly<Record<string, T>> | ReadonlyMap<string, T>;

export interface GovernanceStats {
  totalSops: number;
  activeSops: number;
  overdueReviewCount: number;
  draftSops: number;
  archivedSops: number;
  wikiCount: number;
}

export interface GovernanceFilter {
  query?: string | undefined;
  status?: GovernanceStatusFilter | undefined;
  rootOnly?: boolean | undefined;
  needsMyAckOnly?: boolean | undefined;
  ackSummaryByNoteId?: NoteLookup<NoteAckSummary> | undefined;
  todayIso?: string | undefined;
}

export interface GovernanceRow {
  note: NoteSummary;
  parentPath: string;
  subpageCount: number;
  isOverdue: boolean;
  isWiki: boolean;
  ackSummary?: NoteAckSummary | undefined;
  openCommentCount?: number | undefined;
}

export interface GovernanceRowOptions {
  todayIso?: string | undefined;
  ackSummaryByNoteId?: NoteLookup<NoteAckSummary> | undefined;
  openCommentCountByNoteId?: NoteLookup<number> | undefined;
}

export const CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;
const MAX_ANCESTOR_DEPTH = 32;

export function lookupNoteMeta<T>(map: NoteLookup<T> | undefined, noteId: string): T | undefined {
  if (!map) return undefined;
  if (map instanceof Map) return map.get(noteId);
  return Object.prototype.hasOwnProperty.call(map, noteId)
    ? (map as Readonly<Record<string, T>>)[noteId]
    : undefined;
}

export function isTeamWikiNote(note: Pick<NoteSummary, 'visibility' | 'editableByOrg' | 'deletedAt'>): boolean {
  return note.deletedAt === null && note.visibility === 'org' && note.editableByOrg === true;
}

const SHORT_SHA256_RE = /^[0-9a-f]{8,64}$/i;

/** Formats the leading 8 hex characters of a valid SHA-256 digest for tamper-evident sign-off badges (#11751). */
export function formatShortSha256(sha256: string | null | undefined): string | null {
  if (typeof sha256 !== 'string') return null;
  const trimmed = sha256.trim().toLowerCase();
  if (!SHORT_SHA256_RE.test(trimmed)) return null;
  return trimmed.slice(0, 8);
}

/** True when an active non-trashed SOP has no current verification stamp (e.g. edited after approval). */
export function needsSopReapproval(
  note: Pick<NoteSummary, 'docKind' | 'sopStatus' | 'verifiedAt' | 'deletedAt'>,
): boolean {
  return note.deletedAt === null && note.docKind === 'sop' && note.sopStatus === 'active' && !note.verifiedAt;
}

export function isGovernanceNoteOverdue(
  note: Pick<NoteSummary, 'docKind' | 'sopStatus' | 'reviewDueOn' | 'reviewOverdue' | 'deletedAt'>,
  todayIso?: string,
): boolean {
  if (note.deletedAt !== null) return false;
  if (note.docKind !== 'sop' || note.sopStatus !== 'active') return false;
  if (note.reviewOverdue === true) return true;
  if (todayIso !== undefined && todayIso !== '') {
    return isSopReviewOverdue(note.docKind, note.sopStatus, note.reviewDueOn, todayIso);
  }
  return false;
}

export function isGovernanceEligibleNote(
  note: Pick<NoteSummary, 'docKind' | 'visibility' | 'editableByOrg' | 'deletedAt'>,
): boolean {
  if (note.deletedAt !== null) return false;
  return note.docKind === 'sop' || isTeamWikiNote(note);
}

/** Matches backend `notes.note.set_sop_status` permission check (author, or owner/admin on shared org notes). */
export function canManageGovernanceSop(
  note: Pick<NoteSummary, 'mine' | 'visibility' | 'deletedAt'>,
  role: string | undefined,
): boolean {
  if (note.deletedAt !== null) return false;
  if (role === undefined || role === 'viewer') return false;
  const isManager = role === 'owner' || role === 'admin';
  return note.mine || (note.visibility === 'org' && isManager);
}

/** Matches current backend sub-page creation guard (writer with edit/manage rights, non-trashed root note). */
export function canAddGovernanceSubpage(
  note: Pick<NoteSummary, 'mine' | 'visibility' | 'editableByOrg' | 'parentNoteId' | 'deletedAt'>,
  role: string | undefined,
): boolean {
  if (note.deletedAt !== null) return false;
  if (role === undefined || role === 'viewer') return false;
  if ((note.parentNoteId ?? null) !== null) return false;
  const isManager = role === 'owner' || role === 'admin';
  const editable = note.mine || (note.visibility === 'org' && note.editableByOrg === true);
  const mayManage = note.mine || (note.visibility === 'org' && isManager);
  return editable || mayManage;
}

/** Computes KPI summary counts over non-trashed notes. */
export function computeGovernanceStats(notes: readonly NoteSummary[], todayIso?: string): GovernanceStats {
  let totalSops = 0;
  let activeSops = 0;
  let overdueReviewCount = 0;
  let draftSops = 0;
  let archivedSops = 0;
  let wikiCount = 0;

  for (const note of notes) {
    if (note.deletedAt !== null) continue;
    if (isTeamWikiNote(note)) {
      wikiCount += 1;
    }
    if (note.docKind === 'sop') {
      totalSops += 1;
      const status = note.sopStatus ?? 'draft';
      if (status === 'active') {
        activeSops += 1;
        if (isGovernanceNoteOverdue(note, todayIso)) {
          overdueReviewCount += 1;
        }
      } else if (status === 'archived') {
        archivedSops += 1;
      } else {
        draftSops += 1;
      }
    }
  }

  return {
    totalSops,
    activeSops,
    overdueReviewCount,
    draftSops,
    archivedSops,
    wikiCount,
  };
}

function buildNoteIndex(notes: readonly NoteSummary[]): {
  byId: Map<string, NoteSummary>;
  childrenByParent: Map<string, string[]>;
} {
  const byId = new Map<string, NoteSummary>();
  const childrenByParent = new Map<string, string[]>();

  for (const note of notes) {
    byId.set(note.id, note);
    if (note.deletedAt !== null) continue;
    const parentId = note.parentNoteId ?? null;
    if (parentId !== null && parentId !== note.id) {
      const list = childrenByParent.get(parentId);
      if (list) list.push(note.id);
      else childrenByParent.set(parentId, [note.id]);
    }
  }

  return { byId, childrenByParent };
}

function parentPathFromIndex(noteId: string, byId: ReadonlyMap<string, NoteSummary>): string {
  const current = byId.get(noteId);
  if (!current) return '';
  const visited = new Set<string>([noteId]);
  const ancestors: string[] = [];
  let cursor = current.parentNoteId ?? null;

  while (cursor !== null && !visited.has(cursor) && ancestors.length < MAX_ANCESTOR_DEPTH) {
    visited.add(cursor);
    const parent = byId.get(cursor);
    if (!parent) break;
    const label = parent.title.trim();
    if (label !== '') {
      ancestors.push(label);
    }
    cursor = parent.parentNoteId ?? null;
  }

  ancestors.reverse();
  return ancestors.join(' / ');
}

function subpageCountFromIndex(noteId: string, childrenByParent: ReadonlyMap<string, readonly string[]>): number {
  const direct = childrenByParent.get(noteId);
  if (!direct || direct.length === 0) return 0;
  const visited = new Set<string>([noteId]);
  const queue: string[] = [...direct];
  let count = 0;

  let head = 0;
  while (head < queue.length) {
    const childId = queue[head]!;
    head += 1;
    if (visited.has(childId)) continue;
    visited.add(childId);
    count += 1;
    const grandChildren = childrenByParent.get(childId);
    if (grandChildren) {
      for (const grandChildId of grandChildren) {
        if (!visited.has(grandChildId)) {
          queue.push(grandChildId);
        }
      }
    }
  }

  return count;
}

/** Cycle-safe ancestor title breadcrumb (e.g. "Sổ tay vận hành / Kho vận"), empty string for roots/orphans. */
export function buildGovernanceParentPath(noteId: string, notes: readonly NoteSummary[]): string {
  const { byId } = buildNoteIndex(notes);
  return parentPathFromIndex(noteId, byId);
}

/** Cycle-safe descendant count for a note across non-trashed pages (works for 2-level and multi-level trees). */
export function countSubpages(noteId: string, notes: readonly NoteSummary[]): number {
  const { childrenByParent } = buildNoteIndex(notes);
  return subpageCountFromIndex(noteId, childrenByParent);
}

function matchesStatusFilter(
  note: NoteSummary,
  status: GovernanceStatusFilter,
  todayIso: string | undefined,
): boolean {
  if (note.deletedAt !== null) return false;
  switch (status) {
    case 'all':
      return isGovernanceEligibleNote(note);
    case 'active':
      return note.docKind === 'sop' && note.sopStatus === 'active';
    case 'review_due':
      return isGovernanceNoteOverdue(note, todayIso);
    case 'draft':
      return note.docKind === 'sop' && (note.sopStatus ?? 'draft') === 'draft';
    case 'archived':
      return note.docKind === 'sop' && note.sopStatus === 'archived';
    case 'wiki':
      return isTeamWikiNote(note);
  }
}

/** Filters and deterministically sorts Wiki & SOP governance notes: overdue first, review due asc, updatedAt desc. */
export function filterAndSortGovernanceNotes(
  notes: readonly NoteSummary[],
  filter: GovernanceFilter = {},
): NoteSummary[] {
  const status: GovernanceStatusFilter = filter.status ?? 'all';
  const foldedQuery = filter.query ? foldSearchText(filter.query) : '';
  const { byId } = foldedQuery ? buildNoteIndex(notes) : { byId: new Map<string, NoteSummary>() };

  const matched: NoteSummary[] = [];

  for (const note of notes) {
    if (!matchesStatusFilter(note, status, filter.todayIso)) continue;
    if (filter.rootOnly && (note.parentNoteId ?? null) !== null) continue;
    if (filter.needsMyAckOnly) {
      const ack = lookupNoteMeta(filter.ackSummaryByNoteId, note.id);
      if (!ack?.needsMyAck) continue;
    }
    if (foldedQuery !== '') {
      const parentPath = parentPathFromIndex(note.id, byId);
      const haystack = foldSearchText(
        [
          note.title,
          parentPath,
          note.tags.join(' '),
          note.verifiedByName ?? '',
          note.verifiedSignoffNote ?? '',
          formatShortSha256(note.verifiedContentSha256) ?? '',
          note.lastEditedByName ?? '',
        ].join(' '),
      );
      if (!haystack.includes(foldedQuery)) continue;
    }
    matched.push(note);
  }

  return matched.sort((a, b) => {
    const overdueA = isGovernanceNoteOverdue(a, filter.todayIso) ? 0 : 1;
    const overdueB = isGovernanceNoteOverdue(b, filter.todayIso) ? 0 : 1;
    if (overdueA !== overdueB) return overdueA - overdueB;

    const dueA = a.reviewDueOn && a.reviewDueOn.trim() !== '' ? a.reviewDueOn : null;
    const dueB = b.reviewDueOn && b.reviewDueOn.trim() !== '' ? b.reviewDueOn : null;
    if (dueA !== dueB) {
      if (dueA === null) return 1;
      if (dueB === null) return -1;
      const dueCmp = dueA.localeCompare(dueB);
      if (dueCmp !== 0) return dueCmp;
    }

    const updatedCmp = b.updatedAt.localeCompare(a.updatedAt);
    if (updatedCmp !== 0) return updatedCmp;

    const titleCmp = a.title.localeCompare(b.title, 'vi');
    if (titleCmp !== 0) return titleCmp;
    return a.id.localeCompare(b.id);
  });
}

/** Builds pre-indexed table/CSV rows in O(N) over the full workspace notes pool. */
export function buildGovernanceRows(
  filteredNotes: readonly NoteSummary[],
  allNotes: readonly NoteSummary[],
  options: GovernanceRowOptions = {},
): GovernanceRow[] {
  const { byId, childrenByParent } = buildNoteIndex(allNotes);
  return filteredNotes.map((note) => ({
    note,
    parentPath: parentPathFromIndex(note.id, byId),
    subpageCount: subpageCountFromIndex(note.id, childrenByParent),
    isOverdue: isGovernanceNoteOverdue(note, options.todayIso),
    isWiki: isTeamWikiNote(note),
    ackSummary: lookupNoteMeta(options.ackSummaryByNoteId, note.id),
    openCommentCount: lookupNoteMeta(options.openCommentCountByNoteId, note.id),
  }));
}

/**
 * Escapes a CSV cell per RFC 4180 and neutralizes spreadsheet formula injection
 * by prefixing leading `=`, `+`, `-`, `@`, `\t`, or `\r` (including after leading whitespace) with `'`.
 */
export function escapeCsvCell(value: string): string {
  const raw = String(value);
  const needsNeutralize = FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function csvLocaleKey(locale: string | undefined): 'vi' | 'en' {
  return locale && locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
}

function formatCsvSopStatus(row: GovernanceRow, lang: 'vi' | 'en'): string {
  if (row.note.docKind !== 'sop') {
    return lang === 'en' ? 'Wiki' : 'Trang Wiki';
  }
  if (row.isOverdue) {
    return lang === 'en' ? 'Review overdue' : 'Quá hạn rà soát';
  }
  const status = row.note.sopStatus ?? 'draft';
  if (lang === 'en') {
    if (status === 'active') return 'Active';
    if (status === 'archived') return 'Archived';
    return 'Draft';
  }
  if (status === 'active') return 'Đang hiệu lực';
  if (status === 'archived') return 'Lưu trữ';
  return 'Bản nháp';
}

function formatCsvDocKind(row: GovernanceRow, lang: 'vi' | 'en'): string {
  if (row.note.docKind === 'sop' && row.isWiki) {
    return lang === 'en' ? 'SOP + Wiki' : 'SOP + Wiki';
  }
  if (row.note.docKind === 'sop') {
    return 'SOP';
  }
  return lang === 'en' ? 'Team Wiki' : 'Wiki nhóm';
}

/** Builds a UTF-8 BOM CSV with strict formula-injection neutralization for Vietnamese Excel & Google Sheets. */
export function buildGovernanceCsv(rows: readonly GovernanceRow[], locale: string = 'vi'): string {
  const lang = csvLocaleKey(locale);
  const includeAck = rows.some((row) => row.ackSummary !== undefined);
  const includeComments = rows.some((row) => row.openCommentCount !== undefined);
  const includeSignoff = rows.some(
    (row) =>
      row.note.verifiedRevision != null ||
      row.note.verifiedContentSha256 != null ||
      row.note.verifiedSignoffNote != null,
  );

  const headers =
    lang === 'en'
      ? [
          'Title',
          'Parent path',
          'Kind',
          'SOP status',
          'Review due',
          'Overdue',
          'Verified by',
          'Last updated',
          'Sub-pages',
          'Visibility',
          'Tags',
          ...(includeAck ? ['Read receipts'] : []),
          ...(includeComments ? ['Open comments'] : []),
          ...(includeSignoff ? ['Signed revision', 'Content SHA-256', 'Sign-off note'] : []),
        ]
      : [
          'Tiêu đề',
          'Đường dẫn trang cha',
          'Loại tài liệu',
          'Trạng thái SOP',
          'Hạn rà soát',
          'Quá hạn',
          'Người xác nhận',
          'Cập nhật gần nhất',
          'Trang con',
          'Phạm vi',
          'Thẻ',
          ...(includeAck ? ['Xác nhận đã đọc'] : []),
          ...(includeComments ? ['Bình luận mở'] : []),
          ...(includeSignoff ? ['Bản đã duyệt', 'Mã băm SHA-256', 'Ghi chú ký duyệt'] : []),
        ];

  const lines: string[] = [headers.map(escapeCsvCell).join(',')];

  for (const row of rows) {
    const visibility =
      row.note.visibility === 'org'
        ? lang === 'en'
          ? 'Shared'
          : 'Dùng chung'
        : lang === 'en'
          ? 'Private'
          : 'Riêng tư';
    const overdueText = row.isOverdue ? (lang === 'en' ? 'Yes' : 'Có') : lang === 'en' ? 'No' : 'Không';
    const cells: string[] = [
      row.note.title,
      row.parentPath,
      formatCsvDocKind(row, lang),
      formatCsvSopStatus(row, lang),
      row.note.reviewDueOn ?? '',
      overdueText,
      row.note.verifiedByName ?? '',
      row.note.updatedAt,
      String(row.subpageCount),
      visibility,
      row.note.tags.join(', '),
    ];

    if (includeAck) {
      cells.push(row.ackSummary ? `${row.ackSummary.ackedCount}/${row.ackSummary.targetCount}` : '');
    }
    if (includeComments) {
      cells.push(row.openCommentCount !== undefined ? String(row.openCommentCount) : '');
    }
    if (includeSignoff) {
      cells.push(
        row.note.verifiedRevision != null ? String(row.note.verifiedRevision) : '',
        row.note.verifiedContentSha256 ?? '',
        row.note.verifiedSignoffNote ?? '',
      );
    }

    lines.push(cells.map(escapeCsvCell).join(','));
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function governanceCsvFilename(slug: string, todayIso: string): string {
  const safeSlug = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(todayIso) ? todayIso : 'export';
  return `ludy-sop-governance-${safeSlug || 'org'}-${safeDate}.csv`;
}
