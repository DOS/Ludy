// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, deterministic outline extractor, optimistic read-receipt patching,
// and RPC wrappers for mobile Org SOP Reader, 1-Tap Read-Receipt & @Vy 30s Catch-Up (issue #10696).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import { parseMarkdownBlocks } from './markdown-blocks.ts';
import {
  canUseTeamwork,
  classifyTeamworkError,
  type TeamworkActionOutcome,
  type TeamworkErrorKind,
} from './model.ts';
import type {
  CachedProjectBoardSnapshot,
  CachedProjectPulseItem,
} from './projects-cache.ts';
import {
  MAX_CACHED_PROJECT_CATCHUPS,
  MAX_CACHED_SOP_BODY_CHARS,
  MAX_CACHED_SOP_DOCS,
  type CachedNoteDocKind,
  type CachedNoteSopStatus,
  type CachedProjectCatchupItem,
  type CachedSopAckStatus,
  type CachedSopDocument,
  type CachedSopListItem,
  type CachedTeamworkSopSnapshot,
  type TeamworkSopCacheScope,
} from './sop-cache.ts';

export const SOP_LIST_LIMIT = 50;
export const PINNED_NOTES_LIST_LIMIT = 30;
export const SOP_QA_CITATION_LIMIT = 3;
export const SOP_QA_QUESTION_MAX = 400;

export const SOP_FILTER_MODES = ['sop', 'pinned', 'unacked'] as const;
export type SopFilterMode = (typeof SOP_FILTER_MODES)[number];

export type NotesListApiResult = Awaited<ReturnType<LudyClient['notes']['list']>>;
export type NoteGetApiResult = Awaited<ReturnType<LudyClient['notes']['get']>>;
export type SopGovernanceListApiResult = Awaited<
  ReturnType<LudyClient['notes']['sop']['governanceList']>
>;
export type SopAcknowledgeApiResult = Awaited<
  ReturnType<LudyClient['notes']['sop']['acknowledge']>
>;
export type NotesKnowledgeQaApiResult = Awaited<
  ReturnType<LudyClient['notes']['knowledgeQa']>
>;
export type ProjectWeeklyStatusApiResult = Awaited<
  ReturnType<LudyClient['projects']['weeklyStatus']>
>;

export interface TeamworkSopClient {
  notes: {
    list: LudyClient['notes']['list'];
    get: LudyClient['notes']['get'];
    sop: {
      governanceList: LudyClient['notes']['sop']['governanceList'];
      acknowledge: LudyClient['notes']['sop']['acknowledge'];
    };
  };
}

export interface VyCatchupClient {
  projects?: Pick<LudyClient['projects'], 'weeklyStatus'> | undefined;
  notes?: Pick<LudyClient['notes'], 'knowledgeQa'> | undefined;
}

export interface DeterministicSopOutline {
  title: string;
  headings: string[];
  keySteps: string[];
  leadSummary: string | null;
  checklistTotal: number;
  checklistDone: number;
  readingMinutes: number;
}

export interface SopListLoadValue {
  items: CachedSopListItem[];
  governancePartial: boolean;
}

export interface SopDocumentLoadValue {
  note: NoteGetApiResult;
  governance: SopGovernanceListApiResult[number] | null;
}

function readNestedErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string') {
    return (data as { code: string }).code;
  }
  return null;
}

function normalizeSopRpcError(
  error: unknown,
  options?: {
    treatNotFoundAsModuleDisabled?: boolean;
    allowConflict?: boolean;
    onKernelError?: (err: unknown) => void;
  },
): { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null } {
  const rawKind = classifyTeamworkError(error);
  const { code, status, message } = readErrorCodeAndStatus(error);
  const resolvedCode = code ?? readNestedErrorCode(error);

  let kind: TeamworkErrorKind = rawKind;
  if (rawKind === 'auth' || rawKind === 'mfa') {
    kind = rawKind;
  } else if (resolvedCode === 'MODULE_OFF' || resolvedCode === 'MODULE_DISABLED') {
    kind = 'module-disabled';
  } else if (
    resolvedCode === 'NOTE_REVISION_CONFLICT' ||
    (options?.allowConflict && status === 409)
  ) {
    kind = 'conflict';
  } else if (resolvedCode === 'VY_NOT_ALLOWED' || resolvedCode === 'FORBIDDEN' || status === 403) {
    kind = 'forbidden';
  } else if (resolvedCode === 'NOTE_NOT_FOUND' || resolvedCode === 'PROJECT_NOT_FOUND') {
    kind = 'not-found';
  } else if (resolvedCode === 'NOT_FOUND') {
    kind = options?.treatNotFoundAsModuleDisabled ? 'module-disabled' : 'not-found';
  } else if (status === 404 && !options?.treatNotFoundAsModuleDisabled) {
    kind = 'not-found';
  } else if (
    !options?.allowConflict &&
    kind === 'conflict' &&
    resolvedCode !== 'NOTE_REVISION_CONFLICT'
  ) {
    kind = 'generic';
  }

  if (kind === 'auth' || kind === 'mfa') {
    options?.onKernelError?.(error);
  }
  return {
    ok: false,
    kind,
    code: resolvedCode,
    message: message || null,
  };
}

export function isActiveOrgSop(
  item: Pick<CachedSopListItem, 'visibility' | 'docKind' | 'sopStatus'>,
): boolean {
  return item.visibility === 'org' && item.docKind === 'sop' && item.sopStatus === 'active';
}

export function canAcknowledgeSop(
  item: Pick<CachedSopListItem, 'visibility' | 'docKind' | 'sopStatus' | 'myAckStatus'>,
): boolean {
  return isActiveOrgSop(item) && item.myAckStatus !== 'current' && item.myAckStatus !== 'na';
}

export function filterSopItems(
  items: readonly CachedSopListItem[],
  filter: SopFilterMode,
): CachedSopListItem[] {
  if (filter === 'pinned') {
    return items.filter((item) => item.pinned);
  }
  if (filter === 'unacked') {
    return items.filter((item) => canAcknowledgeSop(item));
  }
  return items.filter((item) => isActiveOrgSop(item));
}

export function countSopItemsByFilter(items: readonly CachedSopListItem[]): {
  sop: number;
  pinned: number;
  unacked: number;
} {
  let sop = 0;
  let pinned = 0;
  let unacked = 0;
  for (const item of items) {
    if (isActiveOrgSop(item)) sop += 1;
    if (item.pinned) pinned += 1;
    if (canAcknowledgeSop(item)) unacked += 1;
  }
  return { sop, pinned, unacked };
}

export function sopAckBadgeLabelKey(status: CachedSopAckStatus): MessageKey | null {
  switch (status) {
    case 'current':
      return 'teamwork.sop.badge.ackCurrent';
    case 'outdated':
      return 'teamwork.sop.badge.ackOutdated';
    case 'pending':
      return 'teamwork.sop.badge.ackPending';
    case 'na':
      return null;
  }
}

export function sopAckBadgeTone(
  status: CachedSopAckStatus,
): 'success' | 'warn' | 'danger' | 'info' {
  if (status === 'current') return 'success';
  if (status === 'outdated') return 'danger';
  if (status === 'pending') return 'warn';
  return 'info';
}

function truncateLine(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

export function extractDeterministicSopOutline(params: {
  title: string;
  body: string;
  maxHeadings?: number;
  maxSteps?: number;
}): DeterministicSopOutline {
  const maxHeadings = params.maxHeadings ?? 5;
  const maxSteps = params.maxSteps ?? 5;
  const blocks = parseMarkdownBlocks(params.body);

  const headings: string[] = [];
  const keySteps: string[] = [];
  let leadSummary: string | null = null;
  let checklistTotal = 0;
  let checklistDone = 0;
  let wordCount = 0;

  for (const block of blocks) {
    if ('text' in block && block.text) {
      wordCount += block.text.split(/\s+/).filter(Boolean).length;
    }
    if (
      (block.type === 'heading1' || block.type === 'heading2' || block.type === 'heading3') &&
      headings.length < maxHeadings
    ) {
      headings.push(truncateLine(block.text, 100));
    } else if (block.type === 'paragraph' && leadSummary === null && block.text.trim()) {
      leadSummary = truncateLine(block.text, 240);
    } else if (block.type === 'checklist') {
      checklistTotal += 1;
      if (block.checked) checklistDone += 1;
      if (keySteps.length < maxSteps) {
        keySteps.push(truncateLine(block.text, 120));
      }
    } else if ((block.type === 'numbered' || block.type === 'bullet') && keySteps.length < maxSteps) {
      keySteps.push(truncateLine(block.text, 120));
    }
  }

  const readingMinutes = Math.max(1, Math.min(30, Math.ceil(wordCount / 200)));
  return {
    title: params.title.trim(),
    headings,
    keySteps,
    leadSummary,
    checklistTotal,
    checklistDone,
    readingMinutes,
  };
}

export function buildSopCatchupQuestion(title: string, locale: Locale): string {
  const cleanTitle = title.replace(/\s+/g, ' ').trim().slice(0, 160);
  const raw =
    locale === 'en'
      ? `Summarize "${cleanTitle}" in 30 seconds: goal, key steps, and critical rules.`
      : `Tóm tắt nhanh "${cleanTitle}" trong 30 giây: mục tiêu, các bước chính và lưu ý quan trọng.`;
  return raw.slice(0, SOP_QA_QUESTION_MAX);
}

export function buildLocalProjectCatchupSummary(params: {
  projectName: string;
  summary: CachedProjectPulseItem | null;
  board: CachedProjectBoardSnapshot | null;
  locale: Locale;
}): string {
  const { projectName, summary, board, locale } = params;
  const tasks = board?.tasks ?? [];
  let doneCount = summary?.doneTaskCount ?? 0;
  let openCount = summary?.openTaskCount ?? 0;
  let waitingCount = 0;

  if (board && (!board.truncated || !summary)) {
    doneCount = 0;
    openCount = 0;
    for (const task of tasks) {
      if (task.status === 'done') doneCount += 1;
      else if (task.status !== 'cancelled') openCount += 1;
      if (task.status === 'waiting') waitingCount += 1;
    }
  } else {
    for (const task of tasks) {
      if (task.status === 'waiting') waitingCount += 1;
    }
  }

  const total = openCount + doneCount;
  const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;
  const target = board?.targetOn ?? summary?.targetOn ?? null;

  if (locale === 'en') {
    const parts = [
      `${projectName || 'Project'}: ${pct}% complete (${doneCount}/${total} tasks done, ${openCount} open).`,
    ];
    if (waitingCount > 0) parts.push(`${waitingCount} task(s) currently waiting.`);
    if (target) parts.push(`Target date: ${target}.`);
    return parts.join(' ');
  }

  const parts = [
    `${projectName || 'Dự án'}: đạt ${pct}% (${doneCount}/${total} việc xong, còn ${openCount} việc mở).`,
  ];
  if (waitingCount > 0) parts.push(`Có ${waitingCount} việc đang chờ xử lý.`);
  if (target) parts.push(`Mục tiêu: ${target}.`);
  return parts.join(' ');
}

export function projectCatchupAiStateHintKey(aiState: string): MessageKey | null {
  switch (aiState) {
    case 'used':
      return 'teamwork.catchup.taintedNotice';
    case 'off':
      return 'teamwork.catchup.stateOff';
    case 'paused':
      return 'teamwork.catchup.statePaused';
    case 'budget':
      return 'teamwork.catchup.stateBudget';
    case 'busy':
      return 'teamwork.catchup.stateBusy';
    case 'forbidden':
      return 'teamwork.catchup.stateForbidden';
    case 'refused':
    case 'failed':
      return 'teamwork.catchup.stateUnavailable';
    default:
      return null;
  }
}

export function sopQaAiStateHintKey(aiState: string): MessageKey | null {
  switch (aiState) {
    case 'used':
      return 'teamwork.catchup.taintedNotice';
    case 'off':
      return 'teamwork.catchup.stateOff';
    case 'budget':
      return 'teamwork.catchup.stateBudget';
    case 'unavailable':
      return 'teamwork.catchup.stateUnavailable';
    case 'no_matches':
      return 'teamwork.catchup.stateNoMatches';
    default:
      return null;
  }
}

function normalizeDocKind(value: string | null | undefined): CachedNoteDocKind {
  return value === 'sop' ? 'sop' : 'note';
}

function normalizeSopStatus(value: string | null | undefined): CachedNoteSopStatus | null {
  if (value === 'draft' || value === 'active' || value === 'archived') return value;
  return null;
}

export function toCachedSopListItems(
  sopNotes: NotesListApiResult,
  pinnedNotes: NotesListApiResult,
  governanceItems: SopGovernanceListApiResult,
): CachedSopListItem[] {
  const govById = new Map(governanceItems.map((g) => [g.noteId, g]));
  const merged = new Map<string, NotesListApiResult[number]>();

  for (const note of sopNotes) {
    merged.set(note.id, note);
  }
  for (const note of pinnedNotes) {
    const existing = merged.get(note.id);
    if (existing) {
      merged.set(note.id, { ...existing, pinned: true });
    } else {
      merged.set(note.id, note);
    }
  }

  const items: CachedSopListItem[] = [];
  for (const note of merged.values()) {
    const docKind = normalizeDocKind(note.docKind);
    const sopStatus = normalizeSopStatus(note.sopStatus);
    const activeOrgSop = note.visibility === 'org' && docKind === 'sop' && sopStatus === 'active';
    const gov = govById.get(note.id);
    const myAckStatus: CachedSopAckStatus = gov
      ? gov.myAckStatus
      : activeOrgSop
        ? 'pending'
        : 'na';

    items.push({
      id: note.id,
      title: note.title,
      visibility: note.visibility,
      notebookId: note.notebookId ?? null,
      mine: note.mine,
      docKind,
      sopStatus,
      pinned: note.pinned,
      tainted: note.tainted,
      revision: note.revision,
      reviewDueOn: note.reviewDueOn ?? null,
      reviewOverdue: note.reviewOverdue === true,
      verifiedByName: note.verifiedByName ?? null,
      verifiedAt: note.verifiedAt ?? null,
      lastEditedByName: note.lastEditedByName ?? null,
      tags: [...note.tags],
      updatedAt: note.updatedAt,
      myAckStatus,
      ackCurrentCount: gov?.ackCurrentCount ?? 0,
      ackOutdatedCount: gov?.ackOutdatedCount ?? 0,
      ackTotalMembers: gov?.ackTotalMembers ?? 0,
    });
  }

  // Surface unconfirmed active org SOPs first, then newest updatedAt.
  items.sort((a, b) => {
    const aNeedsAck = canAcknowledgeSop(a) ? 1 : 0;
    const bNeedsAck = canAcknowledgeSop(b) ? 1 : 0;
    if (bNeedsAck !== aNeedsAck) return bNeedsAck - aNeedsAck;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return items;
}

export function toCachedSopDocument(params: {
  note: NoteGetApiResult;
  governance: SopGovernanceListApiResult[number] | null;
  existingItem?: CachedSopListItem | null;
  lastReadAt?: number;
}): CachedSopDocument {
  const { note, governance, existingItem = null, lastReadAt = Date.now() } = params;
  const docKind = normalizeDocKind(note.docKind);
  const sopStatus = normalizeSopStatus(note.sopStatus);
  const activeOrgSop = note.visibility === 'org' && docKind === 'sop' && sopStatus === 'active';
  const myAckStatus: CachedSopAckStatus = governance
    ? governance.myAckStatus
    : activeOrgSop
      ? existingItem && existingItem.revision === note.revision
        ? existingItem.myAckStatus
        : 'pending'
      : 'na';
  const normalizedBody = note.body.replace(/\r\n?/g, '\n');
  const bodyTruncated = normalizedBody.length > MAX_CACHED_SOP_BODY_CHARS;
  let body = bodyTruncated ? normalizedBody.slice(0, MAX_CACHED_SOP_BODY_CHARS) : normalizedBody;
  if (bodyTruncated && body.length > 0) {
    const code = body.charCodeAt(body.length - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      body = body.slice(0, -1);
    }
  }

  return {
    id: note.id,
    title: note.title,
    body,
    bodyTruncated,
    visibility: note.visibility,
    notebookId: note.notebookId !== undefined ? note.notebookId : (existingItem?.notebookId ?? null),
    mine: note.mine,
    docKind,
    sopStatus,
    pinned: note.pinned,
    tainted: note.tainted,
    revision: note.revision,
    reviewDueOn: note.reviewDueOn ?? null,
    reviewOverdue: note.reviewOverdue === true,
    verifiedByName: note.verifiedByName ?? null,
    verifiedAt: note.verifiedAt ?? null,
    lastEditedByName: note.lastEditedByName ?? null,
    tags: [...note.tags],
    updatedAt: note.updatedAt,
    myAckStatus,
    ackCurrentCount: governance?.ackCurrentCount ?? existingItem?.ackCurrentCount ?? 0,
    ackOutdatedCount: governance?.ackOutdatedCount ?? existingItem?.ackOutdatedCount ?? 0,
    ackTotalMembers: governance?.ackTotalMembers ?? existingItem?.ackTotalMembers ?? 0,
    lastReadAt,
  };
}

export function toCachedProjectCatchupItem(
  result: ProjectWeeklyStatusApiResult,
  language: Locale,
  savedAt = Date.now(),
): CachedProjectCatchupItem {
  return {
    projectId: result.project.id,
    projectName: result.project.name,
    language,
    aiState: result.ai,
    tainted: result.ai === 'used',
    sentences: [...result.sentences],
    deterministicSummary: result.deterministicSummary ?? '',
    counts: {
      totalVisible: result.counts.totalVisible,
      doneThisWeek: result.counts.doneThisWeek,
      overdue: result.counts.overdue,
      waiting: result.counts.waiting,
      dueNextWeek: result.counts.dueNextWeek,
    },
    savedAt,
  };
}

export function applySopAcknowledgedToSnapshot(
  snapshot: CachedTeamworkSopSnapshot | null,
  params: { noteId: string; acknowledgedRevision: number },
): CachedTeamworkSopSnapshot | null {
  if (!snapshot) return null;
  const { noteId, acknowledgedRevision } = params;

  function patchItem<T extends CachedSopListItem>(entry: T): T {
    if (entry.id !== noteId) return entry;
    // Never mark a newer server revision as confirmed from an older revision ack.
    if (entry.revision > acknowledgedRevision) return entry;
    const wasCurrent = entry.myAckStatus === 'current';
    const wasOutdated = entry.myAckStatus === 'outdated';
    const nextCurrent = wasCurrent
      ? entry.ackCurrentCount
      : entry.ackTotalMembers > 0
        ? Math.min(entry.ackTotalMembers, entry.ackCurrentCount + 1)
        : entry.ackCurrentCount + 1;
    const nextOutdated = wasOutdated ? Math.max(0, entry.ackOutdatedCount - 1) : entry.ackOutdatedCount;
    const nextTotal = entry.ackTotalMembers > 0 ? entry.ackTotalMembers : nextCurrent;
    return {
      ...entry,
      revision: Math.max(entry.revision, acknowledgedRevision),
      myAckStatus: 'current',
      ackCurrentCount: nextCurrent,
      ackOutdatedCount: nextOutdated,
      ackTotalMembers: nextTotal,
    };
  }

  return {
    ...snapshot,
    items: snapshot.items.map(patchItem),
    docs: snapshot.docs.map(patchItem),
  };
}

export function mergeDocIntoSopSnapshot(
  existing: CachedTeamworkSopSnapshot | null,
  scope: TeamworkSopCacheScope & { orgSlug: string },
  doc: CachedSopDocument,
): CachedTeamworkSopSnapshot {
  const mergedDocs = [doc, ...(existing?.docs ?? []).filter((d) => d.id !== doc.id)]
    .sort((a, b) => b.lastReadAt - a.lastReadAt)
    .slice(0, MAX_CACHED_SOP_DOCS);

  const syncedItems = (existing?.items ?? []).map((item) =>
    item.id === doc.id
      ? {
          ...item,
          title: doc.title,
          visibility: doc.visibility,
          docKind: doc.docKind,
          sopStatus: doc.sopStatus,
          pinned: doc.pinned,
          tainted: doc.tainted,
          revision: doc.revision,
          reviewDueOn: doc.reviewDueOn,
          reviewOverdue: doc.reviewOverdue,
          verifiedByName: doc.verifiedByName,
          verifiedAt: doc.verifiedAt,
          lastEditedByName: doc.lastEditedByName,
          tags: doc.tags,
          updatedAt: doc.updatedAt,
          myAckStatus: doc.myAckStatus,
          ackCurrentCount: doc.ackCurrentCount,
          ackOutdatedCount: doc.ackOutdatedCount,
          ackTotalMembers: doc.ackTotalMembers,
        }
      : item,
  );

  return {
    v: 1,
    serverUrl: existing?.serverUrl ?? scope.serverUrl,
    orgId: existing?.orgId ?? scope.orgId,
    orgSlug: existing?.orgSlug ?? scope.orgSlug,
    userId: existing?.userId ?? scope.userId,
    savedAt: Math.max(existing?.savedAt ?? 0, doc.lastReadAt),
    items: syncedItems,
    docs: mergedDocs,
    projectCatchups: existing?.projectCatchups ?? [],
  };
}

export function mergeProjectCatchupIntoSopSnapshot(
  existing: CachedTeamworkSopSnapshot | null,
  scope: TeamworkSopCacheScope & { orgSlug: string },
  catchup: CachedProjectCatchupItem,
): CachedTeamworkSopSnapshot {
  const mergedCatchups = [
    catchup,
    ...(existing?.projectCatchups ?? []).filter((c) => c.projectId !== catchup.projectId),
  ]
    .sort((a, b) => b.savedAt - a.savedAt)
    .slice(0, MAX_CACHED_PROJECT_CATCHUPS);

  return {
    v: 1,
    serverUrl: existing?.serverUrl ?? scope.serverUrl,
    orgId: existing?.orgId ?? scope.orgId,
    orgSlug: existing?.orgSlug ?? scope.orgSlug,
    userId: existing?.userId ?? scope.userId,
    savedAt: Math.max(existing?.savedAt ?? 0, catchup.savedAt),
    items: existing?.items ?? [],
    docs: existing?.docs ?? [],
    projectCatchups: mergedCatchups,
  };
}

export async function loadSopAndPinnedListFromServer(params: {
  client: TeamworkSopClient;
  role: string | null | undefined;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<SopListLoadValue>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  try {
    const [sopNotes, pinnedNotes] = await Promise.all([
      params.client.notes.list({
        view: 'shared',
        docKind: 'sop',
        sopStatus: 'active',
        limit: SOP_LIST_LIMIT,
      }),
      params.client.notes.list({
        view: 'pinned',
        limit: PINNED_NOTES_LIST_LIMIT,
      }),
    ]);

    const activeOrgSopIds = Array.from(
      new Set(
        [...sopNotes, ...pinnedNotes]
          .filter((n) => n.visibility === 'org' && n.docKind === 'sop' && n.sopStatus === 'active')
          .map((n) => n.id),
      ),
    ).slice(0, 200);

    let governanceItems: SopGovernanceListApiResult = [];
    let governancePartial = false;
    if (activeOrgSopIds.length > 0) {
      try {
        governanceItems = await params.client.notes.sop.governanceList({
          noteIds: activeOrgSopIds,
        });
      } catch (govError) {
        const normalized = normalizeSopRpcError(govError, {
          treatNotFoundAsModuleDisabled: true,
          ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
        });
        if (
          normalized.kind === 'auth' ||
          normalized.kind === 'mfa' ||
          normalized.kind === 'module-disabled'
        ) {
          return normalized;
        }
        governancePartial = true;
      }
    }

    return {
      ok: true,
      value: {
        items: toCachedSopListItems(sopNotes, pinnedNotes, governanceItems),
        governancePartial,
      },
    };
  } catch (error) {
    return normalizeSopRpcError(error, {
      treatNotFoundAsModuleDisabled: true,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function loadSopDocumentFromServer(params: {
  client: TeamworkSopClient;
  role: string | null | undefined;
  noteId: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<SopDocumentLoadValue>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  try {
    const note = await params.client.notes.get({ noteId: params.noteId });
    let governance: SopGovernanceListApiResult[number] | null = null;
    if (note.visibility === 'org' && note.docKind === 'sop' && note.sopStatus === 'active') {
      try {
        const govRows = await params.client.notes.sop.governanceList({ noteIds: [note.id] });
        governance = govRows.find((row) => row.noteId === note.id) ?? null;
      } catch (govError) {
        const normalized = normalizeSopRpcError(govError, {
          treatNotFoundAsModuleDisabled: false,
          ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
        });
        if (normalized.kind === 'auth' || normalized.kind === 'mfa') {
          return normalized;
        }
      }
    }
    return { ok: true, value: { note, governance } };
  } catch (error) {
    return normalizeSopRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function acknowledgeSopOnServer(params: {
  client: TeamworkSopClient;
  role: string | null | undefined;
  noteId: string;
  revision: number;
  isOfflineOrReadOnly: boolean;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<SopAcknowledgeApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  if (params.isOfflineOrReadOnly) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const result = await params.client.notes.sop.acknowledge({
      noteId: params.noteId,
      revision: params.revision,
    });
    return { ok: true, value: result };
  } catch (error) {
    return normalizeSopRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      allowConflict: true,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function loadProjectWeeklyCatchupFromServer(params: {
  client: VyCatchupClient;
  role: string | null | undefined;
  projectId: string;
  language: Locale;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<ProjectWeeklyStatusApiResult>> {
  if (!canUseTeamwork(params.role) || !params.client.projects) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  try {
    const value = await params.client.projects.weeklyStatus({
      projectId: params.projectId,
      language: params.language,
      audience: 'executive',
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSopRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function loadSopVyCatchupFromServer(params: {
  client: VyCatchupClient;
  role: string | null | undefined;
  noteId?: string;
  title: string;
  docKind: CachedNoteDocKind;
  sopStatus: CachedNoteSopStatus | null;
  language: Locale;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<NotesKnowledgeQaApiResult>> {
  if (!canUseTeamwork(params.role) || !params.client.notes) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  const question = buildSopCatchupQuestion(params.title, params.language);
  const scope = params.docKind === 'sop' && params.sopStatus === 'active' ? 'active_sop' : 'all';
  try {
    const value = await params.client.notes.knowledgeQa({
      question,
      scope,
      limit: SOP_QA_CITATION_LIMIT,
      language: params.language,
    });
    if (
      params.noteId &&
      value.answer.trim().length > 0 &&
      !value.citations.some((citation) => citation.noteId === params.noteId)
    ) {
      return {
        ok: true,
        value: {
          ...value,
          ai: 'no_matches',
          answer: '',
          tainted: false,
        },
      };
    }
    return { ok: true, value };
  } catch (error) {
    return normalizeSopRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}
