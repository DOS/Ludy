// Members' notes (issue #1671, plan docs/plan/notes.md §3.3 to §3.5, ADR-0037). A note is private to its author or
// shared with the org; the database's row policies decide who reads and changes it, so every query here reads only
// what the caller may, and a note another member cannot read answers NOTE_NOT_FOUND as if it did not exist. The
// commands add the rules a row policy cannot express: only the author edits the text, the visibility and the links;
// owners and admins may also pin, archive and delete a shared note (to take down something wrong).
//
// Audit rows are anchored in the WORM stream and outlive an erasure, so a command's audit facts carry ids, the
// visibility and changed field names, and a marker for the text (auditValue), never the title, body or tags. Command
// results carry ids and the revision only, since idempotency rows keep them.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  addCalendarDaysIso,
  auditValue,
  BUILTIN_NOTE_SOP_TEMPLATE_KEYS,
  DEFAULT_TIME_ZONE,
  formatClippedNoteBody,
  isSopReviewOverdue,
  normalizeSopTitle,
  NOTE_BODY_MAX,
  NOTE_MAX_DEPTH,
  NOTE_TITLE_MAX,
  NOTE_VERSION_RETENTION,
  zId,
  zNoteClip,
  zNoteCreate,
  zNoteInstallSopPack,
  zNoteLinkAdd,
  zNoteLinkRemove,
  zNoteList,
  zNoteLinkTarget,
  zNoteRef,
  zNoteRestoreVersion,
  zNoteSearch,
  zNoteSetSopStatus,
  zNoteSetVisibility,
  zNoteStarterTemplatesInput,
  zNoteTemplateCreate,
  zNoteTemplateRef,
  zNoteTemplateUpdate,
  zNoteUpdate,
  zSopReviewDate,
  zonedDate,
  type BuiltinNoteSopTemplateKey,
  type MeetingDetail,
  type Note,
  type NoteDocKind,
  type NoteInstallSopPackResult,
  type NoteLinkTarget,
  type NotePrivateCount,
  type NoteRecordPanel,
  type NoteSopStatus,
  type NoteStarterTemplatesResult,
  type NoteSummary,
  type NoteTemplate,
  type NoteTemplateDeleted,
  type NoteTemplateWritten,
  type NoteVersion,
  type NoteVisibility,
  type NoteWritten,
  type NotebookWritten,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { loadNoteAttachments } from './attachments.ts';
import { canOpen, insertRecordLink, loadEnrichedLinks, NOTE_TARGET_QUERIES } from './links.ts';
import { lockNote, lockNotebook, lockNotebookReorder, lockNotesEraseShared, lockNotesHierarchy, lockNotesInOrder } from './locks.ts';
import { notesManifest } from './manifest.ts';
import { starterSopNoteTemplates } from './starter-templates.ts';
import { TODO_SUMMARY_COLUMNS, loadSourceNotes, todoSummaryRow } from './todos.ts';
import { resolveWikilinkNoteIds } from './wikilinks.ts';

export { NOTE_TARGET_QUERIES };

// Viewers write no note (notes.md decision N-4). They run the reads, where the row policies show them none but their
// own: a member made a viewer still reads what they wrote (ADR-0037 §2).
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const NOTE = notesManifest.tables.ludy_notes.note;
const NOTE_TEMPLATE = notesManifest.tables.ludy_notes.note_template;

const SUMMARY = ['id', 'author_user_id', 'notebook_id', 'source_meeting_id', 'source_kind', 'visibility', 'editable_by_org', 'parent_note_id', 'last_edited_by', 'doc_kind', 'sop_status', 'review_due_on', 'verified_by', 'verified_at', 'verified_revision', 'verified_content_sha256', 'verified_signoff_note', 'title', 'tags', 'pinned', 'tainted', 'revision', 'created_at', 'updated_at', 'archived_at', 'deleted_at'] as const;
export const NOTE_SUMMARY_COLUMNS = SUMMARY;

interface SummaryRow {
  id: string;
  author_user_id: string;
  notebook_id: string | null;
  source_meeting_id: string | null;
  source_kind: string | null;
  visibility: NoteVisibility;
  editable_by_org: boolean;
  parent_note_id: string | null;
  last_edited_by: string | null;
  doc_kind: string;
  sop_status: string | null;
  review_due_on: string | null;
  verified_by: string | null;
  verified_at: Date | string | null;
  verified_revision: number | null;
  verified_content_sha256: string | null;
  verified_signoff_note: string | null;
  title: string;
  tags: string[];
  pinned: boolean;
  tainted: boolean;
  revision: number;
  created_at: Date | string;
  updated_at: Date | string;
  archived_at: Date | string | null;
  deleted_at: Date | string | null;
}

const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());

async function loadMemberDisplayNames(
  trx: QueryContext['trx'],
  userIds: Iterable<string>,
): Promise<Map<string, string | null>> {
  const ids = [...new Set(userIds)];
  const map = new Map<string, string | null>();
  if (ids.length === 0) return map;
  const { rows: profiles } = await sql<{ user_id: string; email: string | null; display_name: string | null }>`
    SELECT user_id, email, display_name
      FROM ludy_kernel.member_profiles(${ids}::uuid[])`.execute(trx);
  for (const p of profiles) {
    const name = p.display_name?.trim() || p.email?.trim() || null;
    map.set(p.user_id, name);
  }
  return map;
}

export async function loadLastEditedByNames(
  trx: QueryContext['trx'],
  rows: ReadonlyArray<Pick<SummaryRow, 'last_edited_by'> & { verified_by?: string | null }>,
): Promise<Map<string, string | null>> {
  const ids: string[] = [];
  for (const r of rows) {
    if (r.last_edited_by !== null) ids.push(r.last_edited_by);
    if (r.verified_by !== undefined && r.verified_by !== null) ids.push(r.verified_by);
  }
  return loadMemberDisplayNames(trx, ids);
}

function parseDocKind(raw: string): NoteDocKind {
  return raw === 'sop' ? 'sop' : 'note';
}

function parseSopStatus(docKind: NoteDocKind, raw: string | null): NoteSopStatus | null {
  if (docKind !== 'sop') return null;
  return raw === 'draft' || raw === 'active' || raw === 'archived' ? raw : null;
}

function summary(
  r: SummaryRow,
  userId: string,
  editorNames?: ReadonlyMap<string, string | null>,
  todayIso: string = zonedDate(DEFAULT_TIME_ZONE, Date.now()),
): NoteSummary {
  const docKind = parseDocKind(r.doc_kind);
  const sopStatus = parseSopStatus(docKind, r.sop_status);
  const reviewDueOn = docKind === 'sop' ? r.review_due_on : null;
  const verifiedBy = docKind === 'sop' ? r.verified_by : null;
  const verifiedAt = docKind === 'sop' ? iso(r.verified_at) : null;
  const verifiedRevision = docKind === 'sop' ? r.verified_revision : null;
  const verifiedContentSha256 = docKind === 'sop' ? r.verified_content_sha256 : null;
  const verifiedSignoffNote = docKind === 'sop' ? r.verified_signoff_note : null;
  return {
    id: r.id,
    authorUserId: r.author_user_id,
    mine: r.author_user_id === userId,
    notebookId: r.notebook_id,
    sourceMeetingId: r.source_meeting_id,
    sourceKind:
      r.source_meeting_id !== null && (r.source_kind === 'summary' || r.source_kind === 'procedure')
        ? r.source_kind
        : null,
    visibility: r.visibility,
    editableByOrg: r.editable_by_org,
    parentNoteId: r.parent_note_id,
    lastEditedBy: r.last_edited_by,
    lastEditedByName: r.last_edited_by !== null ? (editorNames?.get(r.last_edited_by) ?? null) : null,
    docKind,
    sopStatus,
    reviewDueOn,
    verifiedBy,
    verifiedByName: verifiedBy !== null ? (editorNames?.get(verifiedBy) ?? null) : null,
    verifiedAt,
    verifiedRevision,
    verifiedContentSha256,
    verifiedSignoffNote,
    reviewOverdue: isSopReviewOverdue(docKind, sopStatus, reviewDueOn, todayIso),
    title: r.title,
    tags: r.tags,
    pinned: r.pinned,
    tainted: r.tainted,
    revision: r.revision,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    archivedAt: iso(r.archived_at),
    deletedAt: iso(r.deleted_at),
  };
}
export const noteSummaryRow = summary;

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

export async function hasWholeOrgScope(trx: QueryContext['trx']): Promise<boolean> {
  const { rows } = await sql<{ whole: boolean }>`SELECT ('*' = ANY ((ludy_kernel.ctx_le_scope())::text[])) AS whole`.execute(trx);
  return rows[0]?.whole === true;
}

const notFound = () => new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
const parentNotFound = () => new DomainError('NOTE_PARENT_NOT_FOUND', 404, 'Không tìm thấy ghi chú cha này');
const parentSelf = () => new DomainError('NOTE_PARENT_SELF', 422, 'Ghi chú không thể là trang con của chính nó');
const parentCycle = () => new DomainError('NOTE_PARENT_CYCLE', 422, 'Không thể chọn trang con làm trang cha');
const parentMaxDepth = () => new DomainError('NOTE_PARENT_MAX_DEPTH', 422, 'Trang con chỉ lồng tối đa 5 cấp');
const sharedUnderPrivateParent = () =>
  new DomainError('NOTE_SHARED_UNDER_PRIVATE_PARENT', 422, 'Ghi chú dùng chung không thể đặt dưới ghi chú riêng tư');
const wikiOrgOnly = () =>
  new DomainError('NOTE_WIKI_ORG_ONLY', 422, 'Chỉ ghi chú dùng chung với tổ chức mới bật được chế độ cả nhóm cùng sửa');
const notebookNotFound = () => new DomainError('NOTEBOOK_NOT_FOUND', 404, 'Không tìm thấy sổ tay này');
const sharedNotePrivateNotebook = () =>
  new DomainError('NOTES_SHARED_NOTE_PRIVATE_NOTEBOOK', 422, 'Ghi chú dùng chung không thể đặt trong sổ tay riêng; hãy chọn sổ tay dùng chung hoặc bỏ chọn sổ tay');

export function rethrowNotebookConstraintError(err: unknown): never {
  const pgErr = err as { code?: string; message?: string; constraint?: string } | null;
  if (pgErr?.code === '23514' && pgErr.message?.includes('NOTES_SHARED_NOTE_PRIVATE_NOTEBOOK')) {
    throw sharedNotePrivateNotebook();
  }
  if (pgErr?.code === '42501' && pgErr.message?.includes('NOTES_NOTEBOOK_NOT_ACCESSIBLE')) {
    throw notebookNotFound();
  }
  if (pgErr?.code === '42501' && pgErr.message?.includes('NOTES_PARENT_NOT_ACCESSIBLE')) {
    throw parentNotFound();
  }
  if (pgErr?.code === '42501' && pgErr.message?.includes('NOTES_PARENT_AUTHOR_ONLY')) {
    throw new DomainError('NOTE_AUTHOR_ONLY', 403, 'Chỉ người viết ghi chú cha, quản trị viên, hoặc ghi chú Wiki mới thêm được trang con');
  }
  if (pgErr?.code === '22023' && pgErr.message?.includes('NOTES_PARENT_CYCLE')) {
    throw parentCycle();
  }
  if ((pgErr?.code === '22023' || pgErr?.code === '23514') && pgErr.message?.includes('NOTES_PARENT_MAX_DEPTH')) {
    throw parentMaxDepth();
  }
  if (pgErr?.code === '23514' && pgErr.message?.includes('NOTES_SHARED_UNDER_PRIVATE_PARENT')) {
    throw sharedUnderPrivateParent();
  }
  if (pgErr?.code === '23514' && pgErr.constraint === 'note_wiki_org_only_ck') {
    throw wikiOrgOnly();
  }
  if (pgErr?.code === '23514' && pgErr.constraint === 'note_parent_not_self_ck') {
    throw parentSelf();
  }
  if (pgErr?.code === '42501' && pgErr.message?.includes('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY')) {
    throw new DomainError(
      'NOTE_AUTHOR_ONLY',
      403,
      'Chỉ người viết ghi chú, hoặc chủ sở hữu và quản trị viên với ghi chú dùng chung, mới thay đổi được trạng thái SOP',
    );
  }
  throw err;
}

// Checks notebook readability under caller SELECT RLS with uniform 404 for missing or unreadable notebooks
// so cross-member private notebook_id probing yields zero existence oracle, takes a shared per-notebook advisory
// lock (SELECT FOR SHARE in PostgreSQL would apply UPDATE RLS and hide shared notebooks from plain members),
// re-reads under the lock, and rejects shared notes in private notebooks.
export async function resolveNotebookForNote(
  ctx: CommandContext,
  notebookId: string,
  noteAuthorUserId: string,
  noteVisibility: NoteVisibility,
): Promise<{ id: string; visibility: NoteVisibility }> {
  const normNotebookId = notebookId.toLowerCase();
  const first = await ctx.trx
    .selectFrom('ludy_notes.notebook')
    .select(['id', 'author_user_id', 'visibility'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', normNotebookId)
    .executeTakeFirst();
  if (!first) throw notebookNotFound();
  await lockNotebook(ctx, normNotebookId, true);
  const nb = await ctx.trx
    .selectFrom('ludy_notes.notebook')
    .select(['id', 'author_user_id', 'visibility'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', normNotebookId)
    .executeTakeFirst();
  if (!nb) throw notebookNotFound();
  if (nb.visibility === 'private' && nb.author_user_id !== noteAuthorUserId) throw notebookNotFound();
  if (nb.visibility === 'private' && noteVisibility === 'org') throw sharedNotePrivateNotebook();
  return { id: nb.id, visibility: nb.visibility };
}

const notebookAuditFact = (noteVisibility: NoteVisibility, notebookId: string | null) =>
  notebookId === null ? { notebookId: null } : noteVisibility === 'org' ? { notebookId } : { notebook: 'private' as const };
const parentAuditFact = (noteVisibility: NoteVisibility, parentNoteId: string | null) =>
  parentNoteId === null ? { parentNoteId: null } : noteVisibility === 'org' ? { parentNoteId } : { parent: 'private' as const };

const MAX_NOTE_TREE_HOPS = 10;

// Validates a parent_note_id under caller SELECT RLS (uniform 404 when missing or unreadable for zero existence oracle):
// enforces same-org non-deleted parent, multi-level nesting up to NOTE_MAX_DEPTH (5 levels) via bounded recursive CTEs,
// cycle prevention (ancestor chain never contains childNoteId), subtree height check on reparenting, and visibility parity
// (shared notes cannot sit under private parents; private notes can only sit under the author's own note).
async function validateParentForNote(
  ctx: CommandContext,
  parentNoteId: string,
  childNoteId: string | null,
  noteAuthorUserId: string,
  noteVisibility: NoteVisibility,
  callerUserId: string,
): Promise<string> {
  const normParentId = parentNoteId.toLowerCase();
  const normChildId = childNoteId !== null ? childNoteId.toLowerCase() : null;
  if (normChildId !== null && normParentId === normChildId) {
    throw parentSelf();
  }
  const parent = await ctx.trx
    .selectFrom('ludy_notes.note')
    .select(['id', 'author_user_id', 'visibility', 'editable_by_org', 'parent_note_id', 'deleted_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', normParentId)
    .executeTakeFirst();
  if (!parent || parent.deleted_at !== null) throw parentNotFound();
  if (noteVisibility === 'private' && parent.author_user_id !== noteAuthorUserId) throw parentNotFound();
  const isParentAuthor = parent.author_user_id === callerUserId;
  const isParentManager = parent.visibility === 'org' && ctx.role !== null && MANAGERS.includes(ctx.role);
  const isParentWiki = parent.visibility === 'org' && parent.editable_by_org;
  if (!isParentAuthor && !isParentManager && !isParentWiki) {
    throw new DomainError('NOTE_AUTHOR_ONLY', 403, 'Chỉ người viết ghi chú cha, quản trị viên, hoặc ghi chú Wiki mới thêm được trang con');
  }
  if (noteVisibility === 'org' && parent.visibility === 'private') throw sharedUnderPrivateParent();

  const { rows: ancestorRows } = await sql<{
    ancestor_depth: number;
    has_cycle: boolean;
    has_loop: boolean;
    capped: boolean;
  }>`
    WITH RECURSIVE ancestors(id, parent_note_id, depth, path) AS (
      SELECT n.id, n.parent_note_id, 1, ARRAY[n.id]
        FROM ludy_notes.note n
       WHERE n.org_id = ${ctx.orgId}::uuid
         AND n.id = ${normParentId}::uuid
      UNION ALL
      SELECT p.id, p.parent_note_id, a.depth + 1, a.path || p.id
        FROM ancestors a
        JOIN ludy_notes.note p
          ON p.org_id = ${ctx.orgId}::uuid
         AND p.id = a.parent_note_id
       WHERE a.parent_note_id IS NOT NULL
         AND a.depth < ${MAX_NOTE_TREE_HOPS}
         AND NOT (p.id = ANY(a.path))
    )
    SELECT COALESCE(MAX(a.depth), 0)::int AS ancestor_depth,
           COALESCE(BOOL_OR(a.id = ${normChildId}::uuid), false) AS has_cycle,
           COALESCE(BOOL_OR(a.parent_note_id = ANY(a.path)), false) AS has_loop,
           COALESCE(BOOL_OR(a.depth >= ${MAX_NOTE_TREE_HOPS} AND a.parent_note_id IS NOT NULL), false) AS capped
      FROM ancestors a
  `.execute(ctx.trx);

  const ancestorInfo = ancestorRows[0];
  if (!ancestorInfo || ancestorInfo.ancestor_depth === 0) throw parentNotFound();
  if (ancestorInfo.has_cycle || ancestorInfo.has_loop) throw parentCycle();

  let subtreeHeight = 0;
  if (normChildId !== null) {
    const { rows: descRows } = await sql<{ subtree_height: number }>`
      WITH RECURSIVE descendants(id, depth, path) AS (
        SELECT c.id, 1, ARRAY[${normChildId}::uuid, c.id]
          FROM ludy_notes.note c
         WHERE c.org_id = ${ctx.orgId}::uuid
           AND c.parent_note_id = ${normChildId}::uuid
           AND c.deleted_at IS NULL
        UNION ALL
        SELECT c.id, d.depth + 1, d.path || c.id
          FROM descendants d
          JOIN ludy_notes.note c
            ON c.org_id = ${ctx.orgId}::uuid
           AND c.parent_note_id = d.id
           AND c.deleted_at IS NULL
         WHERE d.depth < ${MAX_NOTE_TREE_HOPS}
           AND NOT (c.id = ANY(d.path))
      )
      SELECT COALESCE(MAX(d.depth), 0)::int AS subtree_height
        FROM descendants d
    `.execute(ctx.trx);
    subtreeHeight = descRows[0]?.subtree_height ?? 0;
  }

  if (ancestorInfo.capped || ancestorInfo.ancestor_depth + 1 + subtreeHeight > NOTE_MAX_DEPTH) {
    throw parentMaxDepth();
  }
  return parent.id;
}

// The note as the caller may read it (row policies), with its body, locked for a change when `lock` is set.
// Every `lock = true` caller (loadForChange, noteUpdate, noteSetVisibility) already performed a pre-lock read
// via `load(..., false)`, so no extra pre-lock SELECT is needed here.
async function load(ctx: Pick<QueryContext, 'trx' | 'orgId'>, noteId: string, lock: boolean, skipAdvisoryLock = false): Promise<SummaryRow & { body: string }> {
  if (lock && !skipAdvisoryLock) await lockNote(ctx, noteId, false);
  let q = ctx.trx.selectFrom('ludy_notes.note').select([...SUMMARY, 'body']).where('org_id', '=', ctx.orgId).where('id', '=', noteId);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row) throw notFound();
  return row;
}

// The note for a change: checked against what the caller may read, then locked. FOR UPDATE also applies the update
// policy, which hides a shared note from a plain member, so the check comes first and names the refusal.
export async function loadForChange(ctx: CommandContext, noteId: string, check: (row: SummaryRow) => void): Promise<SummaryRow & { body: string }> {
  check(await load(ctx, noteId, false));
  return load(ctx, noteId, true);
}

export function assertAuthor(row: SummaryRow, userId: string): void {
  if (row.author_user_id !== userId) throw new DomainError('NOTE_AUTHOR_ONLY', 403, 'Chỉ người viết ghi chú mới làm được việc này');
}

// The author, or for a shared note an owner or admin of the org.
function assertMayManage(ctx: CommandContext, row: Pick<SummaryRow, 'author_user_id' | 'visibility'>, userId: string): void {
  if (row.author_user_id === userId) return;
  if (row.visibility === 'org' && ctx.role !== null && MANAGERS.includes(ctx.role)) return;
  throw new DomainError('NOTE_AUTHOR_ONLY', 403, 'Chỉ người viết ghi chú, hoặc chủ sở hữu và quản trị viên với ghi chú dùng chung, mới làm được việc này');
}

/** Computes a deterministic domain-separated SHA-256 hex digest over canonicalized SOP title and body (#11751). */
export function computeSopContentSha256(title: string, body: string): string {
  const normTitle = title.replace(/\r\n?/g, '\n');
  const normBody = body.replace(/\r\n?/g, '\n');
  return createHash('sha256')
    .update(`ludy:sop:v1\n${normTitle.length}\n${normTitle}\n${normBody}`, 'utf8')
    .digest('hex');
}

export const CLEAR_SOP_VERIFICATION = {
  verified_by: null,
  verified_at: null,
  verified_revision: null,
  verified_content_sha256: null,
  verified_signoff_note: null,
} as const;

export const CLEAR_SOP_VERIFICATION_CHANGED = [
  'verifiedBy',
  'verifiedAt',
  'verifiedRevision',
  'verifiedContentSha256',
  'verifiedSignoffNote',
] as const;

// A changed title or body of an SOP that carries a verification loses it (#8870, #8878, #11751): the verifier never saw the new text. The SOP keeps its status (the read-receipt
// re-acknowledge flow of #8781 needs an active SOP), so 'active but unverified' is what needs re-verifying. Every path that rewrites the text of a note uses this one rule.
export function clearsSopVerification(
  before: Pick<
    SummaryRow,
    'doc_kind' | 'verified_by' | 'verified_at' | 'verified_revision' | 'verified_content_sha256' | 'verified_signoff_note'
  >,
  textChanged: boolean,
): boolean {
  return (
    textChanged &&
    parseDocKind(before.doc_kind) === 'sop' &&
    (before.verified_by !== null ||
      before.verified_at !== null ||
      before.verified_revision !== null ||
      before.verified_content_sha256 !== null ||
      before.verified_signoff_note !== null)
  );
}

export function assertNotInTrash(row: SummaryRow): void {
  if (row.deleted_at !== null) throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
}

async function addLink(ctx: CommandContext, row: Pick<SummaryRow, 'id' | 'visibility'>, userId: string, targetType: NoteLinkTarget, targetId: string): Promise<string> {
  const linkId = await insertRecordLink(ctx, { kind: 'note', id: row.id }, userId, targetType, targetId);
  // A shared note shows on the party's timeline with a fixed summary; a private one writes nothing there (notes.md §3.6).
  if (row.visibility === 'org' && targetType === 'kernel.party') await ctx.activity('kernel.party', targetId, 'notes.note_linked', 'Thêm ghi chú');
  return linkId;
}

const written = (row: Pick<SummaryRow, 'id' | 'revision'>): NoteWritten => ({ noteId: row.id, revision: row.revision });

// The record a link names, as the audit row keeps it: for a shared note, its type and id; for a private one, only that
// it is private. Audit rows are append-only, exported whole to the owner and kept after the member's notes are purged,
// so they may say which note was linked and when, never which record a private note is about (ADR-0037 §3).
const linkTargetFact = (visibility: NoteVisibility, targetType: string, targetId: string) =>
  visibility === 'org' ? { targetType, targetId } : { target: 'private' as const };

// A link added or removed changes the note as others see it; touching the note sends its stream hint (#69), so open
// apps read the note and the record's panel again.
async function touch(ctx: CommandContext, noteId: string): Promise<void> {
  await ctx.trx
    .updateTable('ludy_notes.note')
    .set({ updated_at: sql<Date>`GREATEST(updated_at, ${ctx.now})` })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', noteId)
    .execute();
}
const target = (input: { noteId: string }) => ({ type: 'notes.note', id: input.noteId });

// Saves the pre-edit state of a note into ludy_notes.note_version (#3562, Notes v2 E3). A database trigger on
// ludy_notes.note_version automatically prunes snapshots beyond the newest NOTE_VERSION_RETENTION (20) per note.
export async function recordNoteVersionSnapshot(
  ctx: CommandContext,
  before: {
    id: string;
    author_user_id: string;
    revision: number;
    title: string;
    body: string;
    tags: string[];
    tainted: boolean;
    updated_at: Date | string;
  },
  actorUserId?: string,
): Promise<void> {
  await ctx.trx
    .insertInto('ludy_notes.note_version')
    .values({
      org_id: ctx.orgId,
      note_id: before.id,
      author_user_id: actorUserId ?? before.author_user_id,
      revision: before.revision,
      title: before.title,
      body: before.body,
      tags: before.tags,
      tainted: before.tainted,
      created_at: new Date(before.updated_at),
    })
    .onConflict((oc) => oc.columns(['org_id', 'note_id', 'revision']).doNothing())
    .execute();
}

export const noteCreate = defineCommand({
  name: 'notes.note.create',
  input: zNoteCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const editableByOrg = input.editableByOrg ?? false;
    if (editableByOrg && input.visibility !== 'org') {
      throw wikiOrgOnly();
    }
    const notebookId = input.notebookId ?? null;
    if (notebookId !== null) {
      await resolveNotebookForNote(ctx, notebookId, userId, input.visibility);
    }
    const rawParentId = input.parentNoteId ?? null;
    let parentNoteId: string | null = null;
    if (rawParentId !== null) {
      if (notebookId === null) await lockNotesEraseShared(ctx);
      await lockNotesHierarchy(ctx);
      await lockNotesInOrder(ctx, [rawParentId]);
      parentNoteId = await validateParentForNote(ctx, rawParentId, null, userId, input.visibility, userId);
    }
    const docKind: NoteDocKind = input.docKind ?? 'note';
    const sopStatus: NoteSopStatus | null = docKind === 'sop' ? (input.sopStatus ?? 'draft') : null;
    const reviewDueOn = docKind === 'sop' ? (input.reviewDueOn ?? null) : null;
    const verifiedBy = docKind === 'sop' && sopStatus === 'active' ? userId : null;
    const verifiedAt = docKind === 'sop' && sopStatus === 'active' ? ctx.now : null;
    const verifiedRevision = docKind === 'sop' && sopStatus === 'active' ? 1 : null;
    const verifiedContentSha256 =
      docKind === 'sop' && sopStatus === 'active' ? computeSopContentSha256(input.title, input.body) : null;
    const linkedNoteIds = await resolveWikilinkNoteIds(ctx.trx, ctx.orgId, null, input.visibility, input.body);
    let row: { id: string; visibility: NoteVisibility; revision: number; verified_content_sha256: string | null };
    try {
      row = await ctx.trx
        .insertInto('ludy_notes.note')
        .values({
          org_id: ctx.orgId,
          author_user_id: userId,
          notebook_id: notebookId,
          visibility: input.visibility,
          editable_by_org: editableByOrg,
          parent_note_id: parentNoteId,
          doc_kind: docKind,
          sop_status: sopStatus,
          review_due_on: reviewDueOn,
          verified_by: verifiedBy,
          verified_at: verifiedAt,
          verified_revision: verifiedRevision,
          verified_content_sha256: verifiedContentSha256,
          verified_signoff_note: null,
          linked_note_ids: linkedNoteIds,
          title: input.title,
          body: input.body,
          tags: input.tags,
          tainted: input.tainted ?? false,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'visibility', 'revision', 'verified_content_sha256'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowNotebookConstraintError(err);
    }
    const linkId = input.link ? await addLink(ctx, row, userId, input.link.targetType, input.link.targetId) : null;
    ctx.audit({
      noteId: row.id,
      visibility: row.visibility,
      title: auditValue(NOTE, 'title', input.title),
      tags: auditValue(NOTE, 'tags', input.tags.length > 0 ? input.tags : null),
      ...(editableByOrg ? { editableByOrg: true } : {}),
      ...(docKind === 'sop'
        ? {
            docKind,
            sopStatus,
            reviewDueOn,
            ...(sopStatus === 'active'
              ? {
                  verifiedBy: userId,
                  verifiedRevision,
                  verifiedContentSha256: row.verified_content_sha256,
                  hasSignoffNote: false,
                }
              : {}),
          }
        : {}),
      ...(linkedNoteIds.length > 0 ? { wikilinkCount: linkedNoteIds.length } : {}),
      ...(notebookId !== null ? notebookAuditFact(row.visibility, notebookId) : {}),
      ...(parentNoteId !== null ? parentAuditFact(row.visibility, parentNoteId) : {}),
      ...(input.tainted !== undefined ? { tainted: input.tainted } : {}),
      ...(input.link ? { linkId, ...linkTargetFact(row.visibility, input.link.targetType, input.link.targetId) } : {}),
    });
    return written(row);
  },
});

// Extension Quick Capture and 1-click Web Clipper (#3560, Notes v2 E4): writes one private, tainted note for the
// caller. Visibility is fixed to 'private' and tainted to true on the server regardless of input, so extension captures
// never expose clipped text to other members or to Vy before the author reviews or edits it.
export const noteClip = defineCommand({
  name: 'notes.note.clip',
  input: zNoteClip,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  extension: { scope: 'notes' },
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const body = formatClippedNoteBody(input.body, input.sourceUrl ?? null);
    const row = await ctx.trx
      .insertInto('ludy_notes.note')
      .values({
        org_id: ctx.orgId,
        author_user_id: userId,
        visibility: 'private',
        title: input.title,
        body,
        tags: input.tags,
        tainted: true,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'visibility', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      noteId: row.id,
      visibility: row.visibility,
      title: auditValue(NOTE, 'title', input.title),
      tags: auditValue(NOTE, 'tags', input.tags.length > 0 ? input.tags : null),
      tainted: true,
    });
    return written(row);
  },
});

// Audits an extension token exchange when the token carries the 'notes' scope without 'meetings' (#3560).
export const notesExtensionExchanged = defineCommand({
  name: 'notes.extension.exchanged',
  input: z.strictObject({ codeId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  extension: { scope: 'notes' },
  writes: [],
  handler: async (ctx, input): Promise<{ recorded: true }> => {
    if (ctx.actor.type !== 'user' || !ctx.actor.extension) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ mã của tiện ích mới ghi nhận được lượt đổi mã');
    }
    ctx.audit({ codeId: input.codeId });
    return { recorded: true as const };
  },
});

export const noteUpdate = defineCommand({
  name: 'notes.note.update',
  input: zNoteUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const wholeOrg = await hasWholeOrgScope(ctx.trx);
    const editsText = input.title !== undefined || input.body !== undefined || input.tags !== undefined;
    const editsNotebook = input.notebookId !== undefined;
    const editsParent = input.parentNoteId !== undefined;
    const togglesWiki = input.editableByOrg !== undefined;

    const assertUpdateAllowed = (row: SummaryRow): void => {
      const isAuthor = row.author_user_id === userId;
      const isOrgManager = row.visibility === 'org' && wholeOrg && ctx.role !== null && MANAGERS.includes(ctx.role);
      const isOrgWikiWriter = row.visibility === 'org' && row.editable_by_org && wholeOrg && ctx.role !== null && WRITERS.includes(ctx.role);
      if (togglesWiki) {
        if (!isAuthor && !isOrgManager) {
          throw new DomainError('NOTE_AUTHOR_ONLY', 403, 'Chỉ người viết ghi chú, hoặc chủ sở hữu và quản trị viên với ghi chú dùng chung, mới bật hoặc tắt chế độ cùng sửa');
        }
        if (input.editableByOrg === true && row.visibility !== 'org') {
          throw wikiOrgOnly();
        }
      }
      if (editsNotebook || editsParent) {
        if (!isAuthor && !isOrgManager) {
          throw new DomainError('NOTE_AUTHOR_ONLY', 403, 'Chỉ người viết ghi chú, hoặc chủ sở hữu và quản trị viên với ghi chú dùng chung, mới làm được việc này');
        }
      }
      if (editsText) {
        if (!isAuthor && !isOrgWikiWriter) assertAuthor(row, userId);
      }
      if (!togglesWiki && !editsNotebook && !editsParent && !editsText) {
        if (!isAuthor && !isOrgManager && !isOrgWikiWriter) assertMayManage(ctx, row, userId);
      }
    };

    const peek = await load(ctx, input.noteId, false);
    assertUpdateAllowed(peek);
    assertNotInTrash(peek);
    if (input.parentNoteId !== undefined && input.parentNoteId !== null && input.parentNoteId.toLowerCase() === input.noteId.toLowerCase()) {
      throw parentSelf();
    }

    // Acquire shared notebook advisory lock before locking note(s) (canonical erase -> notebook -> note lock order).
    const resolvedNotebook =
      input.notebookId !== undefined && input.notebookId !== null
        ? await resolveNotebookForNote(ctx, input.notebookId, peek.author_user_id, peek.visibility)
        : null;
    if (resolvedNotebook === null && input.parentNoteId !== undefined && input.parentNoteId !== null) {
      await lockNotesEraseShared(ctx);
    }

    let before: SummaryRow & { body: string };
    if (input.parentNoteId !== undefined && input.parentNoteId !== null) {
      await lockNotesHierarchy(ctx);
      await lockNotesInOrder(ctx, [input.noteId, input.parentNoteId]);
      before = await load(ctx, input.noteId, true, true);
    } else {
      before = await load(ctx, input.noteId, true);
    }
    assertUpdateAllowed(before);
    assertNotInTrash(before);
    if (before.revision !== input.revision) {
      throw new DomainError('NOTE_REVISION_CONFLICT', 409, 'Ghi chú vừa được sửa ở nơi khác; hãy tải lại trước khi lưu', { revision: before.revision });
    }
    if (resolvedNotebook !== null && resolvedNotebook.visibility === 'private' && before.visibility === 'org') {
      throw sharedNotePrivateNotebook();
    }
    const resolvedParentId =
      input.parentNoteId !== undefined
        ? input.parentNoteId === null
          ? null
          : await validateParentForNote(ctx, input.parentNoteId, before.id, before.author_user_id, before.visibility, userId)
        : before.parent_note_id;

    const nextTitle = input.title ?? before.title;
    const nextBody = input.body ?? before.body;
    const nextTags = input.tags ?? before.tags;
    const nextNotebookId = input.notebookId !== undefined ? input.notebookId : before.notebook_id;
    const nextEditableByOrg = input.editableByOrg !== undefined ? input.editableByOrg : before.editable_by_org;
    const nextParentNoteId = resolvedParentId;

    const contentEdited = before.title !== nextTitle || before.body !== nextBody;
    const tagsChanged = before.tags.join('\u0000') !== nextTags.join('\u0000');
    // Only the author clears tainted (enforced by note_taint_guard trigger in DB).
    const clearTaint = before.tainted && contentEdited && before.author_user_id === userId;
    // A changed title or body of a verified SOP loses its verification (#8870): the verifier never saw the new text. The SOP stays active (its read-receipt re-acknowledge flow, #8781,
    // depends on that), so 'active but unverified' is what needs re-verifying. The editor is last_edited_by. Anyone who may edit the text may do this, because the SOP guard trigger lets a
    // change that only clears the verification through.
    const clearsVerification = clearsSopVerification(before, contentEdited);
    const changed = [
      ...(before.title !== nextTitle ? ['title'] : []),
      ...(before.body !== nextBody ? ['body'] : []),
      ...(clearsVerification ? CLEAR_SOP_VERIFICATION_CHANGED : []),
      ...(tagsChanged ? ['tags'] : []),
      ...(before.notebook_id !== nextNotebookId ? ['notebookId'] : []),
      ...(before.editable_by_org !== nextEditableByOrg ? ['editableByOrg'] : []),
      ...(before.parent_note_id !== nextParentNoteId ? ['parentNoteId'] : []),
      ...(clearTaint ? ['tainted'] : []),
    ];
    const linkedNoteIds =
      input.body !== undefined
        ? await resolveWikilinkNoteIds(ctx.trx, ctx.orgId, before.id, before.visibility, nextBody)
        : undefined;
    if (contentEdited || tagsChanged) {
      await recordNoteVersionSnapshot(ctx, before, userId);
    }
    let row: { id: string; revision: number };
    try {
      row = await ctx.trx
        .updateTable('ludy_notes.note')
        .set({
          ...(input.title !== undefined ? { title: nextTitle } : {}),
          ...(input.body !== undefined ? { body: nextBody } : {}),
          ...(linkedNoteIds !== undefined ? { linked_note_ids: linkedNoteIds } : {}),
          ...(input.tags !== undefined ? { tags: nextTags } : {}),
          ...(input.notebookId !== undefined ? { notebook_id: nextNotebookId } : {}),
          ...(input.editableByOrg !== undefined ? { editable_by_org: nextEditableByOrg } : {}),
          ...(input.parentNoteId !== undefined ? { parent_note_id: nextParentNoteId } : {}),
          ...(clearTaint ? { tainted: false } : {}),
          ...(clearsVerification ? CLEAR_SOP_VERIFICATION : {}),
          last_edited_by: userId,
          revision: before.revision + 1,
          updated_at: sql<Date>`GREATEST(updated_at, ${ctx.now})`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.noteId)
        .returning(['id', 'revision'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowNotebookConstraintError(err);
    }
    ctx.audit({
      noteId: row.id,
      revision: row.revision,
      changed,
      ...(clearsVerification ? { needsReview: true } : {}),
      ...(linkedNoteIds !== undefined ? { wikilinkCount: linkedNoteIds.length } : {}),
      ...(before.notebook_id !== nextNotebookId ? notebookAuditFact(before.visibility, nextNotebookId) : {}),
      ...(before.parent_note_id !== nextParentNoteId ? parentAuditFact(before.visibility, nextParentNoteId) : {}),
    });
    return written(row);
  },
});

// SOP status lifecycle transition (Wave 18A Slice 1, Refs #8532, Refs #8531):
// Author or whole-org owner/admin (on a shared note) promotes/demotes a note to SOP, updates its status
// ('draft' | 'active' | 'archived') and review due date, and stamps verified_by/verified_at on activation/verification.
export const noteSetSopStatus = defineCommand({
  name: 'notes.note.set_sop_status',
  input: zNoteSetSopStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const wholeOrg = await hasWholeOrgScope(ctx.trx);
    const assertSopAllowed = (row: SummaryRow): void => {
      if (row.author_user_id === userId) return;
      if (row.visibility === 'org' && wholeOrg && ctx.role !== null && MANAGERS.includes(ctx.role)) return;
      throw new DomainError(
        'NOTE_AUTHOR_ONLY',
        403,
        'Chỉ người viết ghi chú, hoặc chủ sở hữu và quản trị viên với ghi chú dùng chung, mới thay đổi được trạng thái SOP',
      );
    };

    const before = await loadForChange(ctx, input.noteId, (row) => {
      assertSopAllowed(row);
      assertNotInTrash(row);
    });
    assertSopAllowed(before);
    assertNotInTrash(before);
    if (before.revision !== input.expectedRevision) {
      throw new DomainError('NOTE_REVISION_CONFLICT', 409, 'Ghi chú vừa được sửa ở nơi khác; hãy tải lại trước khi lưu', {
        revision: before.revision,
      });
    }

    const beforeDocKind = parseDocKind(before.doc_kind);
    const beforeSopStatus = parseSopStatus(beforeDocKind, before.sop_status);
    const nextDocKind: NoteDocKind = input.docKind;
    const nextSopStatus: NoteSopStatus | null =
      nextDocKind === 'note' ? null : (input.sopStatus ?? beforeSopStatus ?? 'draft');
    const nextReviewDueOn: string | null =
      nextDocKind === 'note' ? null : input.reviewDueOn !== undefined ? input.reviewDueOn : before.review_due_on;
    const verifyingNow = nextDocKind === 'sop' && input.sopStatus === 'active';
    const nextRevision = before.revision + 1;
    const nextVerifiedBy: string | null =
      nextDocKind === 'note' ? null : verifyingNow ? userId : before.verified_by;
    const nextVerifiedAt: Date | string | null =
      nextDocKind === 'note' ? null : verifyingNow ? ctx.now : before.verified_at;
    const nextVerifiedRevision: number | null =
      nextDocKind === 'note' ? null : verifyingNow ? before.revision : before.verified_revision;
    const nextVerifiedContentSha256: string | null =
      nextDocKind === 'note'
        ? null
        : verifyingNow
          ? computeSopContentSha256(before.title, before.body)
          : before.verified_content_sha256;
    const nextVerifiedSignoffNote: string | null =
      nextDocKind === 'note'
        ? null
        : verifyingNow
          ? (input.signoffNote ?? null)
          : before.verified_signoff_note;

    const verificationChanged =
      verifyingNow ||
      before.verified_by !== nextVerifiedBy ||
      before.verified_at !== nextVerifiedAt ||
      before.verified_revision !== nextVerifiedRevision ||
      before.verified_content_sha256 !== nextVerifiedContentSha256 ||
      before.verified_signoff_note !== nextVerifiedSignoffNote;

    const changed = [
      ...(beforeDocKind !== nextDocKind ? ['docKind'] : []),
      ...(beforeSopStatus !== nextSopStatus ? ['sopStatus'] : []),
      ...(before.review_due_on !== nextReviewDueOn ? ['reviewDueOn'] : []),
      ...(verificationChanged ? CLEAR_SOP_VERIFICATION_CHANGED : []),
    ];

    let row: { id: string; revision: number; verified_content_sha256: string | null };
    try {
      row = await ctx.trx
        .updateTable('ludy_notes.note')
        .set({
          doc_kind: nextDocKind,
          sop_status: nextSopStatus,
          review_due_on: nextReviewDueOn,
          verified_by: nextVerifiedBy,
          verified_at: nextVerifiedAt,
          verified_revision: nextVerifiedRevision,
          verified_content_sha256: nextVerifiedContentSha256,
          verified_signoff_note: nextVerifiedSignoffNote,
          last_edited_by: userId,
          revision: nextRevision,
          updated_at: sql<Date>`GREATEST(updated_at, ${ctx.now})`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.noteId)
        .returning(['id', 'revision', 'verified_content_sha256'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowNotebookConstraintError(err);
    }

    // Never log verifiedSignoffNote (PII) in audit payloads (#11751).
    ctx.audit({
      noteId: row.id,
      revision: row.revision,
      visibility: before.visibility,
      docKind: nextDocKind,
      sopStatus: nextSopStatus,
      reviewDueOn: nextReviewDueOn,
      ...(verifyingNow
        ? {
            verifiedBy: userId,
            verifiedRevision: nextVerifiedRevision,
            verifiedContentSha256: row.verified_content_sha256,
            hasSignoffNote: nextVerifiedSignoffNote !== null,
          }
        : {}),
      changed,
    });
    return written(row);
  },
});

const zNoteFromMeetingSummaryCommand = z
  .strictObject({
    meetingId: zNoteRef.shape.noteId,
    title: z.string().trim().min(1).max(NOTE_TITLE_MAX),
    body: z.string().max(NOTE_BODY_MAX),
    notebookId: zId.nullable().optional(),
    asSop: z.boolean().optional(),
    reviewDueOn: zSopReviewDate.nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.reviewDueOn !== undefined && v.reviewDueOn !== null && v.asSop !== true) {
      ctx.addIssue({ code: 'custom', path: ['reviewDueOn'], message: 'reviewDueOn requires asSop to be true' });
    }
  });

// Saves a meeting's summary as a note linked to the meeting (#1679, step N10). The note is shared with the org only when the meeting itself is open to the org; the summary of a meeting for its attendees
// only becomes the author's PRIVATE note, so saving it never widens who reads it (#6108). The author may share it later like any note. Always starts tainted until the author edits its title or body.
// Sensitive summary text is read by the API handler via Runtime.query before calling this command, since Runtime.lookup refuses sensitive queries inside a command transaction. The note is text copied from
// the meeting, so it carries source_meeting_id (kind 'summary', #6036): the meeting's delete, retention purge, replay shred, the recorder's redaction and the owner's personal-data erasure remove it, as they
// remove a procedure note. Once the author edits it, it is still a copy of the meeting's words, so it still goes; a note written or linked by hand does not.
export const noteFromMeetingSummary = defineCommand({
  name: 'notes.note.from_meeting_summary',
  input: zNoteFromMeetingSummaryCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const meetingRes = await ctx.query<MeetingDetail>('meetings.meeting.get', { meetingId: input.meetingId });
    if (meetingRes.status !== 'ok') {
      throw new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');
    }
    // The audience is the meeting's own, read here from the meeting the caller may read; nothing the caller sends can widen it.
    const visibility: NoteVisibility = meetingRes.value.visibility === 'org' ? 'org' : 'private';
    const notebookId = input.notebookId ?? null;
    await lockNotesEraseShared(ctx);
    if (notebookId !== null) {
      await resolveNotebookForNote(ctx, notebookId, userId, visibility);
    }
    const summaryLockKey = `notes.summary_note:${ctx.orgId.toLowerCase()}:${userId.toLowerCase()}:${input.meetingId.toLowerCase()}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${summaryLockKey}, 0))`.execute(ctx.trx);
    const existing = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'visibility', 'revision', 'doc_kind', 'sop_status', 'review_due_on'])
      .where('org_id', '=', ctx.orgId)
      .where('author_user_id', '=', userId)
      .where('source_meeting_id', '=', input.meetingId)
      .where('source_kind', '=', 'summary')
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (existing) {
      if (input.asSop === true && parseDocKind(existing.doc_kind) !== 'sop') {
        const locked = await ctx.trx
          .selectFrom('ludy_notes.note')
          .select(['id', 'visibility', 'revision', 'doc_kind', 'deleted_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .forUpdate()
          .executeTakeFirst();
        if (locked && locked.deleted_at === null && parseDocKind(locked.doc_kind) !== 'sop') {
          const nextReviewDueOn = input.reviewDueOn ?? null;
          const promoted = await ctx.trx
            .updateTable('ludy_notes.note')
            .set({
              doc_kind: 'sop',
              sop_status: 'draft',
              review_due_on: nextReviewDueOn,
              last_edited_by: userId,
              revision: locked.revision + 1,
              updated_at: sql<Date>`GREATEST(updated_at, ${ctx.now})`,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', locked.id)
            .where('deleted_at', 'is', null)
            .where('doc_kind', '<>', 'sop')
            .returning(['id', 'visibility', 'revision'])
            .executeTakeFirst();
          if (promoted) {
            ctx.audit({
              noteId: promoted.id,
              visibility: promoted.visibility,
              idempotent: true,
              promotedToSop: true,
              docKind: 'sop' as const,
              sopStatus: 'draft' as const,
              ...(nextReviewDueOn !== null ? { reviewDueOn: nextReviewDueOn } : {}),
              ...linkTargetFact(promoted.visibility as NoteVisibility, 'meetings.meeting', input.meetingId),
            });
            return written(promoted);
          }
        }
        if (locked && locked.deleted_at === null) {
          ctx.audit({
            noteId: locked.id,
            visibility: locked.visibility,
            idempotent: true,
            ...linkTargetFact(locked.visibility as NoteVisibility, 'meetings.meeting', input.meetingId),
          });
          return written(locked);
        }
      } else {
        ctx.audit({
          noteId: existing.id,
          visibility: existing.visibility,
          idempotent: true,
          ...linkTargetFact(existing.visibility as NoteVisibility, 'meetings.meeting', input.meetingId),
        });
        return written(existing);
      }
    }
    const asSop = input.asSop === true;
    const docKind: NoteDocKind = asSop ? 'sop' : 'note';
    const sopStatus: NoteSopStatus | null = asSop ? 'draft' : null;
    const reviewDueOn: string | null = asSop ? (input.reviewDueOn ?? null) : null;
    const title = input.title.trim().slice(0, NOTE_TITLE_MAX) || 'Tóm tắt cuộc họp';
    const body = input.body.slice(0, NOTE_BODY_MAX);
    let row: { id: string; visibility: NoteVisibility; revision: number };
    try {
      row = await ctx.trx
        .insertInto('ludy_notes.note')
        .values({
          org_id: ctx.orgId,
          author_user_id: userId,
          notebook_id: notebookId,
          visibility,
          doc_kind: docKind,
          sop_status: sopStatus,
          review_due_on: reviewDueOn,
          title,
          body,
          tags: [],
          tainted: true,
          source_meeting_id: input.meetingId,
          source_kind: 'summary',
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'visibility', 'revision'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowNotebookConstraintError(err);
    }
    const linkId = await addLink(ctx, row, userId, 'meetings.meeting', input.meetingId);
    ctx.audit({
      noteId: row.id,
      visibility: row.visibility,
      title: auditValue(NOTE, 'title', title),
      tainted: true,
      linkId,
      ...(asSop ? { docKind, sopStatus, ...(reviewDueOn !== null ? { reviewDueOn } : {}) } : {}),
      ...(notebookId !== null ? notebookAuditFact(row.visibility, notebookId) : {}),
      // A private note's audit row never says which record the note is about (ADR-0037 section 3).
      ...linkTargetFact(row.visibility, 'meetings.meeting', input.meetingId),
    });
    return written(row);
  },
});

const zNoteRefreshFromMeetingSummaryCommand = z.strictObject({
  noteId: zId,
  meetingId: zId,
  title: z.string().trim().min(1).max(NOTE_TITLE_MAX),
  body: z.string().max(NOTE_BODY_MAX),
});

// Refreshes an existing meeting-summary note from updated minutes (#7084): snapshots the current title/body into
// ludy_notes.note_version first so user edits are never lost, preserves #6108 visibility, source_meeting_id,
// source_kind, notebook placement, and tags, and re-marks the refreshed text tainted until a human reviews/edits it.
export const noteRefreshFromMeetingSummary = defineCommand({
  name: 'notes.note.refresh_from_meeting_summary',
  input: zNoteRefreshFromMeetingSummaryCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const meetingRes = await ctx.query<MeetingDetail>('meetings.meeting.get', { meetingId: input.meetingId });
    if (meetingRes.status !== 'ok') {
      throw new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');
    }
    await lockNotesEraseShared(ctx);
    const before = await loadForChange(ctx, input.noteId, (row) => {
      assertAuthor(row, userId);
      assertNotInTrash(row);
    });
    if (
      before.source_meeting_id === null ||
      before.source_kind !== 'summary' ||
      before.source_meeting_id.toLowerCase() !== input.meetingId.toLowerCase()
    ) {
      throw new DomainError('NOTE_NOT_MEETING_SUMMARY', 409, 'Ghi chú này không phải là ghi chú tóm tắt của cuộc họp này');
    }
    if (meetingRes.value.visibility !== 'org' && before.visibility === 'org') {
      throw new DomainError(
        'NOTES_MEETING_VISIBILITY_RESTRICTED',
        409,
        'Cuộc họp chỉ dành cho người tham dự nên không thể cập nhật trực tiếp vào ghi chú dùng chung; hãy chuyển ghi chú về riêng tư trước',
      );
    }
    const nextTitle = input.title.trim().slice(0, NOTE_TITLE_MAX) || 'Tóm tắt cuộc họp';
    const nextBody = input.body.slice(0, NOTE_BODY_MAX);
    if (before.title === nextTitle && before.body === nextBody) {
      return written(before);
    }
    const linkedNoteIds =
      before.body !== nextBody
        ? await resolveWikilinkNoteIds(ctx.trx, ctx.orgId, before.id, before.visibility, nextBody)
        : undefined;
    await recordNoteVersionSnapshot(ctx, before);
    // The refreshed text is new and unreviewed (#8860): a verified SOP goes back to needs-review. An active one returns to draft; a verification left on any SOP is cleared,
    // so the org never reads a verification of text nobody checked. The refresher is the author (assertAuthor above), recorded as last_edited_by and by the audit actor.
    const beforeSopStatus = parseSopStatus(parseDocKind(before.doc_kind), before.sop_status);
    const isSop = parseDocKind(before.doc_kind) === 'sop';
    const dropsToDraft = isSop && beforeSopStatus === 'active';
    const clearsVerification = clearsSopVerification(before, true);
    const changed = [
      ...(before.title !== nextTitle ? ['title'] : []),
      ...(before.body !== nextBody ? ['body'] : []),
      ...(!before.tainted ? ['tainted'] : []),
      ...(dropsToDraft ? ['sopStatus'] : []),
      ...(clearsVerification ? CLEAR_SOP_VERIFICATION_CHANGED : []),
    ];
    const row = await ctx.trx
      .updateTable('ludy_notes.note')
      .set({
        title: nextTitle,
        body: nextBody,
        ...(linkedNoteIds !== undefined ? { linked_note_ids: linkedNoteIds } : {}),
        ...(dropsToDraft ? { sop_status: 'draft' } : {}),
        ...(clearsVerification ? CLEAR_SOP_VERIFICATION : {}),
        tainted: true,
        last_edited_by: userId,
        revision: before.revision + 1,
        updated_at: sql<Date>`GREATEST(updated_at, ${ctx.now})`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      noteId: row.id,
      revision: row.revision,
      tainted: true,
      refreshedFromMeeting: true,
      ...(dropsToDraft || clearsVerification ? { needsReview: true } : {}),
      changed,
      ...linkTargetFact(before.visibility, 'meetings.meeting', input.meetingId),
    });
    return written(row);
  },
});

const zNoteFromMeetingProcedureCommand = z.strictObject({
  meetingId: zNoteRef.shape.noteId,
  // The Vy run whose stored proposal this is (the Meetings command that reads it has checked it is the recorder's own finished run of this meeting): kept on the note like the run of an accepted summary.
  runId: zNoteRef.shape.noteId,
  title: z.string().trim().min(1).max(NOTE_TITLE_MAX),
  body: z.string().min(1).max(NOTE_BODY_MAX),
});

// Saves a written procedure that Vy drafted from a meeting's transcript as the author's PRIVATE, tainted note linked to the meeting (#5888). The note is derived from the transcript, so it carries
// source_meeting_id and the meeting's delete, retention purge and replay shred remove it (the delete trigger of a meeting). Only the Meetings command meetings.procedure.save runs this (no route of
// its own): it has checked that the author recorded the meeting, and that the text is the checked proposal the recorder saw. Nothing here shares the note; the author may share it later like any note.
export const noteFromMeetingProcedure = defineCommand({
  name: 'notes.note.from_meeting_procedure',
  input: zNoteFromMeetingProcedureCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const meetingRes = await ctx.query<MeetingDetail>('meetings.meeting.get', { meetingId: input.meetingId });
    if (meetingRes.status === 'not_installed') {
      throw new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');
    }
    // The note is made from the transcript, which only the recorder may use for this: asked again here, not left to the caller (a reader of the meeting is refused).
    if (!meetingRes.value.isRecorder) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới lưu được quy trình từ cuộc họp này');
    }
    // One note a run: the run is the proposal the recorder read, and saving it twice (two tabs, a retry) would write the same text twice.
    const already = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('author_user_id', '=', userId)
      .where('source_meeting_id', '=', input.meetingId)
      .where(sql<boolean>`${input.runId}::uuid = ANY(summary_run_ids)`)
      // A note in the trash is no note: the person removed it, and the same proposal may be saved again (#7513), as the summary note is (it filters the trash too).
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (already) throw new DomainError('PROCEDURE_ALREADY_SAVED', 409, 'Quy trình này đã được lưu thành ghi chú rồi');
    const row = await ctx.trx
      .insertInto('ludy_notes.note')
      .values({
        org_id: ctx.orgId,
        author_user_id: userId,
        summary_run_ids: sql`ARRAY[${input.runId}::uuid]`,
        visibility: 'private',
        doc_kind: 'sop',
        sop_status: 'draft',
        title: input.title,
        body: input.body,
        tags: [],
        tainted: true,
        source_meeting_id: input.meetingId,
        source_kind: 'procedure',
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'visibility', 'revision'])
      .executeTakeFirstOrThrow();
    const linkId = await addLink(ctx, row, userId, 'meetings.meeting', input.meetingId);
    ctx.audit({
      noteId: row.id,
      visibility: row.visibility,
      docKind: 'sop' as const,
      sopStatus: 'draft' as const,
      title: auditValue(NOTE, 'title', input.title),
      tainted: true,
      linkId,
      // A private note's audit row never says which record the note is about (ADR-0037 section 3): the note is private, so only that is recorded.
      ...linkTargetFact(row.visibility, 'meetings.meeting', input.meetingId),
    });
    return written(row);
  },
});

export const noteSetVisibility = defineCommand({
  name: 'notes.note.set_visibility',
  input: zNoteSetVisibility,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const peek = await load(ctx, input.noteId, false);
    assertAuthor(peek, userId);
    if (peek.visibility === input.visibility) return written(peek);
    if (peek.notebook_id !== null) {
      if (input.visibility === 'org') {
        await resolveNotebookForNote(ctx, peek.notebook_id, peek.author_user_id, 'org');
      } else {
        // Turning a note private while inside a notebook triggers b_note_notebook_integrity FOR SHARE on that notebook;
        // acquire shared notes.erase + notebook lock first to keep canonical notebook -> note lock order.
        await lockNotebook(ctx, peek.notebook_id, true);
      }
    } else {
      // Acquire shared notes.erase even when peek.notebook_id is null so a concurrent move into a notebook
      // cannot trigger b_note_notebook_integrity FOR SHARE against personalDataErase without serialization.
      await lockNotesEraseShared(ctx);
    }
    const before = await load(ctx, input.noteId, true);
    assertAuthor(before, userId);
    if (before.visibility === input.visibility) return written(before);
    if (before.notebook_id !== null && before.notebook_id !== peek.notebook_id) {
      // Do not acquire a new notebook lock while already holding note FOR UPDATE (canonical lock order is notebook -> note);
      // preserve 404/422 refusal on private/unreadable notebooks and fail with retryable 409 otherwise so
      // b_note_notebook_integrity never locks an unlocked notebook FOR SHARE while holding note FOR UPDATE.
      if (input.visibility === 'org') {
        const movedNb = await ctx.trx
          .selectFrom('ludy_notes.notebook')
          .select(['id', 'author_user_id', 'visibility'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', before.notebook_id)
          .executeTakeFirst();
        if (!movedNb || (movedNb.visibility === 'private' && movedNb.author_user_id !== before.author_user_id)) {
          throw notebookNotFound();
        }
        if (movedNb.visibility === 'private') throw sharedNotePrivateNotebook();
      }
      throw new DomainError('NOTE_REVISION_CONFLICT', 409, 'Ghi chú vừa được chuyển sang sổ tay khác; hãy thử lại', {
        revision: before.revision,
      });
    }
    let nextParentId = before.parent_note_id;
    if (input.visibility === 'private' && before.parent_note_id !== null) {
      const parent = await ctx.trx
        .selectFrom('ludy_notes.note')
        .select(['visibility', 'author_user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', before.parent_note_id)
        .executeTakeFirst();
      if (!parent || parent.visibility === 'org' || parent.author_user_id !== before.author_user_id) {
        nextParentId = null;
      }
    } else if (input.visibility === 'org' && before.parent_note_id !== null) {
      const parent = await ctx.trx
        .selectFrom('ludy_notes.note')
        .select(['visibility'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', before.parent_note_id)
        .executeTakeFirst();
      if (!parent || parent.visibility === 'private') {
        throw sharedUnderPrivateParent();
      }
    }
    // Re-resolve linked_note_ids under the new visibility so promoting private -> org immediately strips any private note UUID.
    const nextLinkedNoteIds = await resolveWikilinkNoteIds(ctx.trx, ctx.orgId, before.id, input.visibility, before.body);
    let row: { id: string; revision: number };
    try {
      row = await ctx.trx
        .updateTable('ludy_notes.note')
        .set({
          visibility: input.visibility,
          ...(input.visibility === 'private' ? { editable_by_org: false } : {}),
          ...(nextParentId !== before.parent_note_id ? { parent_note_id: nextParentId } : {}),
          linked_note_ids: nextLinkedNoteIds,
          revision: before.revision + 1,
          updated_at: sql<Date>`GREATEST(updated_at, ${ctx.now})`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.noteId)
        .returning(['id', 'revision'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowNotebookConstraintError(err);
    }
    ctx.audit({
      noteId: row.id,
      visibility: input.visibility,
      previousVisibility: before.visibility,
      ...(input.visibility === 'private' && before.editable_by_org ? { editableByOrg: false } : {}),
      ...(nextParentId !== before.parent_note_id ? { parentNoteId: null } : {}),
    });
    return written(row);
  },
});

// Pin, archive, delete and their reverses: the author, or an owner or admin for a shared note. They leave the text
// and the revision alone, so they never conflict with the author's edit in progress.
function stateCommand(name: string, change: (now: Date) => { pinned?: boolean; archived_at?: Date | null; deleted_at?: Date | null }, allowInTrash: boolean) {
  return defineCommand({
    name,
    input: zNoteRef,
    risk: 'R1',
    sideEffect: 'internal',
    access: WRITERS,
    target,
    handler: async (ctx, input): Promise<NoteWritten> => {
      const userId = userOf(ctx.actor);
      const isRestore = name === 'notes.note.restore';
      const sourceMeta = isRestore
        ? await ctx.trx
            .selectFrom('ludy_notes.note')
            .select(['author_user_id', 'visibility', 'parent_note_id', 'source_meeting_id', 'source_kind', 'deleted_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.noteId)
            .executeTakeFirst()
        : undefined;
      if (isRestore && sourceMeta && sourceMeta.deleted_at !== null && sourceMeta.source_meeting_id !== null && sourceMeta.source_kind === 'summary') {
        await lockNotesEraseShared(ctx);
        const summaryLockKey = `notes.summary_note:${ctx.orgId.toLowerCase()}:${sourceMeta.author_user_id.toLowerCase()}:${sourceMeta.source_meeting_id.toLowerCase()}`;
        await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${summaryLockKey}, 0))`.execute(ctx.trx);
      }
      if (isRestore && sourceMeta && sourceMeta.deleted_at !== null && sourceMeta.parent_note_id !== null) {
        assertMayManage(ctx, sourceMeta, userId);
        if (!(sourceMeta.source_meeting_id !== null && sourceMeta.source_kind === 'summary')) {
          await lockNotesEraseShared(ctx);
        }
        await lockNotesHierarchy(ctx);
        await lockNotesInOrder(ctx, [input.noteId, sourceMeta.parent_note_id]);
      }
      const before = await loadForChange(ctx, input.noteId, (row) => assertMayManage(ctx, row, userId));
      if (!allowInTrash) assertNotInTrash(before);
      if (isRestore && before.deleted_at !== null && sourceMeta?.source_meeting_id && sourceMeta.source_kind === 'summary') {
        const activeReplacement = await ctx.trx
          .selectFrom('ludy_notes.note')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('author_user_id', '=', before.author_user_id)
          .where('source_meeting_id', '=', sourceMeta.source_meeting_id)
          .where('source_kind', '=', 'summary')
          .where('deleted_at', 'is', null)
          .where('id', '<>', input.noteId)
          .executeTakeFirst();
        if (activeReplacement) {
          throw new DomainError(
            'MEETING_SUMMARY_NOTE_ALREADY_EXISTS',
            409,
            'Bạn đã có ghi chú tóm tắt đang hoạt động cho cuộc họp này; hãy xóa ghi chú đó trước khi khôi phục',
          );
        }
      }
      // One live note a run (#7513): a procedure note in the trash can be saved again from the same proposal, so restoring one while another live note holds the same run would make two of it.
      if (isRestore && before.deleted_at !== null && before.source_meeting_id && before.source_kind === 'procedure') {
        const runIds = (await ctx.trx.selectFrom('ludy_notes.note').select('summary_run_ids').where('org_id', '=', ctx.orgId).where('id', '=', input.noteId).executeTakeFirst())?.summary_run_ids ?? [];
        const sameRun =
          runIds.length === 0
            ? undefined
            : await ctx.trx
                .selectFrom('ludy_notes.note')
                .select('id')
                .where('org_id', '=', ctx.orgId)
                .where('author_user_id', '=', before.author_user_id)
                .where('source_meeting_id', '=', before.source_meeting_id)
                .where('source_kind', '=', 'procedure')
                .where('deleted_at', 'is', null)
                .where('id', '<>', input.noteId)
                .where(sql<boolean>`summary_run_ids && ${sql.val(runIds)}::uuid[]`)
                .executeTakeFirst();
        if (sameRun) throw new DomainError('PROCEDURE_ALREADY_SAVED', 409, 'Quy trình này đã được lưu thành một ghi chú khác đang hoạt động; hãy xóa ghi chú đó trước khi khôi phục');
      }
      const set = change(ctx.now);
      if (isRestore) {
        await sql`SAVEPOINT note_restore_uq`.execute(ctx.trx);
        try {
          await ctx.trx.updateTable('ludy_notes.note').set(set).where('org_id', '=', ctx.orgId).where('id', '=', input.noteId).execute();
          await sql`RELEASE SAVEPOINT note_restore_uq`.execute(ctx.trx);
        } catch (error: unknown) {
          await sql`ROLLBACK TO SAVEPOINT note_restore_uq`.execute(ctx.trx);
          await sql`RELEASE SAVEPOINT note_restore_uq`.execute(ctx.trx);
          const pgErr = error as { code?: string; constraint?: string } | null | undefined;
          if (pgErr?.code === '23505' && pgErr.constraint === 'note_author_meeting_summary_uq') {
            throw new DomainError(
              'MEETING_SUMMARY_NOTE_ALREADY_EXISTS',
              409,
              'Bạn đã có ghi chú tóm tắt đang hoạt động cho cuộc họp này; hãy xóa ghi chú đó trước khi khôi phục',
            );
          }
          throw error;
        }
      } else {
        await ctx.trx.updateTable('ludy_notes.note').set(set).where('org_id', '=', ctx.orgId).where('id', '=', input.noteId).execute();
      }
      ctx.audit({ noteId: input.noteId, visibility: before.visibility, authorUserId: before.author_user_id, changed: Object.keys(set) });
      return written(before);
    },
  });
}

export const notePin = stateCommand('notes.note.pin', () => ({ pinned: true }), false);
export const noteUnpin = stateCommand('notes.note.unpin', () => ({ pinned: false }), false);
export const noteArchive = stateCommand('notes.note.archive', (now) => ({ archived_at: now }), false);
// Back from the archive or the trash.
export const noteRestore = stateCommand('notes.note.restore', () => ({ archived_at: null, deleted_at: null }), true);
// To the trash, which the daily job empties after NOTE_TRASH_DAYS.
export const noteDelete = stateCommand('notes.note.delete', (now) => ({ deleted_at: now }), false);

export const linkAdd = defineCommand({
  name: 'notes.link.add',
  input: zNoteLinkAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<{ noteId: string; linkId: string }> => {
    const userId = userOf(ctx.actor);
    const note = await loadForChange(ctx, input.noteId, (row) => assertAuthor(row, userId));
    assertNotInTrash(note);
    const linkId = await addLink(ctx, note, userId, input.targetType, input.targetId);
    await touch(ctx, input.noteId);
    ctx.audit({ noteId: input.noteId, linkId, ...linkTargetFact(note.visibility, input.targetType, input.targetId) });
    return { noteId: input.noteId, linkId };
  },
});

export const linkRemove = defineCommand({
  name: 'notes.link.remove',
  input: zNoteLinkRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<{ noteId: string; linkId: string }> => {
    const userId = userOf(ctx.actor);
    const link = await ctx.trx
      .selectFrom('ludy_notes.link')
      .select(['note_id', 'target_type', 'target_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.linkId)
      .executeTakeFirst();
    if (!link || link.note_id === null) throw new DomainError('NOTE_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết này');
    const note = await loadForChange(ctx, link.note_id, (row) => assertAuthor(row, userId));
    await ctx.trx.deleteFrom('ludy_notes.link').where('org_id', '=', ctx.orgId).where('id', '=', input.linkId).execute();
    await touch(ctx, link.note_id);
    ctx.audit({ noteId: link.note_id, linkId: input.linkId, ...linkTargetFact(note.visibility, link.target_type, link.target_id) });
    return { noteId: link.note_id, linkId: input.linkId };
  },
});

export const noteList = defineQuery({
  name: 'notes.note.list',
  input: zNoteList,
  access: READERS,
  handler: async (ctx, input): Promise<NoteSummary[]> => {
    const userId = userOf(ctx.actor);
    let q = ctx.trx.selectFrom('ludy_notes.note as n').select(SUMMARY.map((c) => `n.${c}` as const)).where('n.org_id', '=', ctx.orgId);
    if (input.view === 'trash') q = q.where('n.deleted_at', 'is not', null);
    else {
      q = q.where('n.deleted_at', 'is', null);
      if (input.view === 'archived') q = q.where('n.archived_at', 'is not', null);
      else q = q.where('n.archived_at', 'is', null);
      if (input.view === 'mine') q = q.where('n.author_user_id', '=', userId);
      if (input.view === 'shared') q = q.where('n.visibility', '=', 'org');
      if (input.view === 'pinned') q = q.where('n.pinned', '=', true);
    }
    if (input.notebookId === 'unfiled') q = q.where('n.notebook_id', 'is', null);
    else if (input.notebookId !== undefined) q = q.where('n.notebook_id', '=', input.notebookId);
    const stackName = input.stackName;
    if (stackName !== undefined) {
      q = q.where(({ exists, selectFrom }) =>
        exists(
          selectFrom('ludy_notes.notebook as b')
            .select('b.id')
            .whereRef('b.org_id', '=', 'n.org_id')
            .whereRef('b.id', '=', 'n.notebook_id')
            .where('b.stack_name', '=', stackName),
        ),
      );
    }
    if (input.tag !== undefined) q = q.where(sql<boolean>`${input.tag} = ANY (n.tags)`);
    const t = input.target;
    if (t) {
      q = q.where(({ exists, selectFrom }) =>
        exists(
          selectFrom('ludy_notes.link as l')
            .select('l.id')
            .whereRef('l.org_id', '=', 'n.org_id')
            .whereRef('l.note_id', '=', 'n.id')
            .where('l.target_type', '=', t.targetType)
            .where('l.target_id', '=', t.targetId),
        ),
      );
    }
    const todayIso = zonedDate(DEFAULT_TIME_ZONE, Date.now());
    if (input.docKind !== undefined) q = q.where('n.doc_kind', '=', input.docKind);
    if (input.sopStatus === 'review_due') {
      q = q
        .where('n.doc_kind', '=', 'sop')
        .where('n.sop_status', '=', 'active')
        .where('n.review_due_on', 'is not', null)
        .where('n.review_due_on', '<', todayIso);
    } else if (input.sopStatus !== undefined) {
      q = q.where('n.doc_kind', '=', 'sop').where('n.sop_status', '=', input.sopStatus);
    }
    const rows = await q.orderBy('n.pinned', 'desc').orderBy('n.updated_at', 'desc').orderBy('n.id').limit(input.limit).execute();
    const editorNames = await loadLastEditedByNames(ctx.trx, rows);
    return rows.map((r) => summary(r, userId, editorNames, todayIso));
  },
});

const zNoteSharedBodies = z.strictObject({
  noteIds: z.array(zId).max(200),
});

/** Batch caller-scoped read of active org-shared note bodies for internal cross-module callers (e.g. HR policy acknowledgements, #5449). */
export const noteSharedBodies = defineQuery({
  name: 'notes.note.shared_bodies',
  input: zNoteSharedBodies,
  access: READERS,
  handler: async (ctx, input): Promise<Array<{ id: string; body: string }>> => {
    const ids = [...new Set(input.noteIds)];
    if (ids.length === 0) return [];
    const rows = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'body'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ids)
      .where('visibility', '=', 'org')
      .where('deleted_at', 'is', null)
      .where('archived_at', 'is', null)
      .execute();
    return rows.map((r) => ({ id: r.id, body: r.body }));
  },
});

export const noteGet = defineQuery({
  name: 'notes.note.get',
  input: zNoteRef,
  access: READERS,
  handler: async (ctx, input): Promise<Note> => {
    const userId = userOf(ctx.actor);
    const row = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select([...SUMMARY, 'body'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (!row) throw notFound();
    const [shown, attachments, editorNames] = await Promise.all([
      loadEnrichedLinks(ctx, { kind: 'note', id: input.noteId }),
      loadNoteAttachments(ctx, input.noteId),
      loadLastEditedByNames(ctx.trx, [row]),
    ]);
    return { ...summary(row, userId, editorNames), body: row.body, links: shown, attachments };
  },
});

// Words typed without Vietnamese marks find them ("hoa don" finds "hóa đơn"), each as a prefix, in the title, tags and
// body of the notes the caller may read, outside the trash, or in the file name or extracted text of one of their
// attachments (#3561): the row policies decide, so another member's private note is never found, and the attachments'
// own policy keeps their words from any agent. The closest matches first, then the latest.
export const noteSearch = defineQuery({
  name: 'notes.note.search',
  input: zNoteSearch,
  access: READERS,
  handler: async (ctx, input): Promise<NoteSummary[]> => {
    const userId = userOf(ctx.actor);
    const rows = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(SUMMARY)
      .where('org_id', '=', ctx.orgId)
      .where('deleted_at', 'is', null)
      .where(
        sql<boolean>`(note.search @@ ludy_kernel.search_query(${input.q}) OR EXISTS (
          SELECT 1 FROM ludy_notes.attachment a
           WHERE a.org_id = note.org_id AND a.note_id = note.id AND a.search @@ ludy_kernel.search_query(${input.q})))`,
      )
      .orderBy(sql`pg_catalog.ts_rank(note.search, ludy_kernel.search_query(${input.q}))`, 'desc')
      .orderBy('updated_at', 'desc')
      .orderBy('id')
      .limit(input.limit)
      .execute();
    const todayIso = zonedDate(DEFAULT_TIME_ZONE, Date.now());
    const editorNames = await loadLastEditedByNames(ctx.trx, rows);
    return rows.map((r) => summary(r, userId, editorNames, todayIso));
  },
});

// The notes and private to-dos of one record (its panel): pinned notes first, then the latest PANEL_LATEST others,
// outside the archive and the trash, plus the viewer's own linked private to-dos.
const PANEL_PINNED = 20;
const PANEL_LATEST = 3;
const PANEL_TODOS = 20;
export const recordPanel = defineQuery({
  name: 'notes.record.panel',
  input: zNoteLinkTarget,
  access: READERS,
  handler: async (ctx, input): Promise<NoteRecordPanel> => {
    const userId = userOf(ctx.actor);
    if (
      input.targetType === 'kernel.task' ||
      (input.targetType === 'projects.project' && ctx.installed('projects'))
    ) {
      if (!(await canOpen(ctx, input.targetType, input.targetId))) {
        return { pinned: [], latest: [], todos: [] };
      }
    }
    const base = ctx.trx
      .selectFrom('ludy_notes.note as n')
      .innerJoin('ludy_notes.link as l', (j) => j.onRef('l.org_id', '=', 'n.org_id').onRef('l.note_id', '=', 'n.id'))
      .select(SUMMARY.map((c) => `n.${c}` as const))
      .where('n.org_id', '=', ctx.orgId)
      .where('l.target_type', '=', input.targetType)
      .where('l.target_id', '=', input.targetId)
      .where('n.archived_at', 'is', null)
      .where('n.deleted_at', 'is', null);
    const pinned = await base.where('n.pinned', '=', true).orderBy('n.updated_at', 'desc').orderBy('n.id').limit(PANEL_PINNED).execute();
    const latest = await base.where('n.pinned', '=', false).orderBy('n.updated_at', 'desc').orderBy('n.id').limit(PANEL_LATEST).execute();
    const todoRows = await ctx.trx
      .selectFrom('ludy_notes.todo as t')
      .innerJoin('ludy_notes.link as l', (j) => j.onRef('l.org_id', '=', 't.org_id').onRef('l.todo_id', '=', 't.id'))
      .select(TODO_SUMMARY_COLUMNS.map((c) => `t.${c}` as const))
      .where('t.org_id', '=', ctx.orgId)
      .where('l.target_type', '=', input.targetType)
      .where('l.target_id', '=', input.targetId)
      .where('t.deleted_at', 'is', null)
      .where('t.status', 'in', ['open', 'done'])
      .orderBy(sql`t.status = 'open'`, 'desc')
      .orderBy('t.sort_key')
      .orderBy('t.id')
      .limit(PANEL_TODOS)
      .execute();
    const sourceNotes = await loadSourceNotes(ctx, todoRows);
    const editorNames = await loadLastEditedByNames(ctx.trx, [...pinned, ...latest]);
    const now = new Date();
    const todayIso = zonedDate(DEFAULT_TIME_ZONE, now.getTime());
    return {
      pinned: pinned.map((r) => summary(r, userId, editorNames, todayIso)),
      latest: latest.map((r) => summary(r, userId, editorNames, todayIso)),
      todos: todoRows.map((r) => todoSummaryRow(r, now, sourceNotes)),
    };
  },
});

// How many private notes each member has, for an owner or admin before removing one (ADR-0037 §4): a count from
// ludy_notes.private_counts(), which checks the caller's role itself, never the text.
export const privateCounts = defineQuery({
  name: 'notes.private_counts',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<NotePrivateCount[]> => {
    const { rows } = await sql<{ author_user_id: string; notes: string }>`SELECT author_user_id, notes FROM ludy_notes.private_counts()`.execute(ctx.trx);
    return rows.map((r) => ({ userId: r.author_user_id, notes: Number(r.notes) }));
  },
});

// ---------------------------------------------------------------------------
// Rolling 20-snapshot version history (#3562, Notes v2 E3)
// ---------------------------------------------------------------------------

export const noteVersions = defineQuery({
  name: 'notes.note.versions',
  input: zNoteRef,
  access: READERS,
  handler: async (ctx, input): Promise<NoteVersion[]> => {
    userOf(ctx.actor);
    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (!note) throw notFound();
    const rows = await ctx.trx
      .selectFrom('ludy_notes.note_version')
      .select(['id', 'note_id', 'author_user_id', 'revision', 'title', 'body', 'tags', 'tainted', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('note_id', '=', input.noteId)
      .orderBy('revision', 'desc')
      .orderBy('id', 'desc')
      .limit(NOTE_VERSION_RETENTION)
      .execute();
    const authorNames = await loadMemberDisplayNames(
      ctx.trx,
      rows.map((r) => r.author_user_id),
    );
    return rows.map((r) => ({
      id: r.id,
      noteId: r.note_id,
      authorUserId: r.author_user_id,
      authorName: authorNames.get(r.author_user_id) ?? null,
      revision: r.revision,
      title: r.title,
      body: r.body,
      tags: r.tags,
      tainted: r.tainted,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  },
});

export const noteRestoreVersion = defineCommand({
  name: 'notes.note.restore_version',
  input: zNoteRestoreVersion,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const wholeOrg = await hasWholeOrgScope(ctx.trx);
    const assertRestoreAllowed = (row: SummaryRow): void => {
      if (row.author_user_id === userId) return;
      if (
        row.visibility === 'org' &&
        row.editable_by_org &&
        wholeOrg &&
        ctx.role !== null &&
        MANAGERS.includes(ctx.role)
      ) {
        return;
      }
      throw new DomainError(
        'NOTE_AUTHOR_ONLY',
        403,
        'Chỉ người viết ghi chú, hoặc chủ sở hữu và quản trị viên với ghi chú Wiki dùng chung, mới khôi phục được phiên bản trước',
      );
    };
    const before = await loadForChange(ctx, input.noteId, (row) => assertRestoreAllowed(row));
    assertRestoreAllowed(before);
    assertNotInTrash(before);
    if (before.revision !== input.revision) {
      throw new DomainError('NOTE_REVISION_CONFLICT', 409, 'Ghi chú vừa được sửa ở nơi khác; hãy tải lại trước khi khôi phục', {
        revision: before.revision,
      });
    }
    const version = await ctx.trx
      .selectFrom('ludy_notes.note_version')
      .select(['id', 'revision', 'title', 'body', 'tags', 'tainted'])
      .where('org_id', '=', ctx.orgId)
      .where('note_id', '=', input.noteId)
      .where('id', '=', input.versionId)
      .executeTakeFirst();
    if (!version) {
      throw new DomainError('NOTE_VERSION_NOT_FOUND', 404, 'Không tìm thấy phiên bản ghi chú này');
    }
    // Never clear taint on restore: a tainted note stays tainted until a human edits its text, and restoring a tainted
    // snapshot re-marks the note tainted so Vy does not read unreviewed AI/clipped text as clean.
    const nextTainted = before.tainted || version.tainted;
    // The DB trigger `note_taint_guard` strictly restricts any change to `tainted` to `author_user_id`.
    if (nextTainted !== before.tainted && before.author_user_id !== userId) {
      throw new DomainError(
        'NOTE_AUTHOR_ONLY',
        403,
        'Chỉ người viết ghi chú mới khôi phục được phiên bản có nội dung do AI tạo về bản đã kiểm duyệt',
      );
    }
    const contentDiffers =
      before.title !== version.title ||
      before.body !== version.body ||
      before.tags.join('\u0000') !== version.tags.join('\u0000');
    if (contentDiffers) {
      await recordNoteVersionSnapshot(ctx, before, userId);
    }
    const clearsVerification = clearsSopVerification(before, before.title !== version.title || before.body !== version.body);
    const changed = [
      ...(before.title !== version.title ? ['title'] : []),
      ...(before.body !== version.body ? ['body'] : []),
      ...(clearsVerification ? CLEAR_SOP_VERIFICATION_CHANGED : []),
      ...(before.tags.join('\u0000') !== version.tags.join('\u0000') ? ['tags'] : []),
      ...(nextTainted !== before.tainted ? ['tainted'] : []),
    ];
    const linkedNoteIds =
      before.body !== version.body
        ? await resolveWikilinkNoteIds(ctx.trx, ctx.orgId, before.id, before.visibility, version.body)
        : undefined;
    const row = await ctx.trx
      .updateTable('ludy_notes.note')
      .set({
        title: version.title,
        body: version.body,
        ...(linkedNoteIds !== undefined ? { linked_note_ids: linkedNoteIds } : {}),
        tags: version.tags,
        ...(nextTainted !== before.tainted ? { tainted: nextTainted } : {}),
        ...(clearsVerification ? CLEAR_SOP_VERIFICATION : {}),
        last_edited_by: userId,
        revision: before.revision + 1,
        updated_at: sql<Date>`GREATEST(updated_at, ${ctx.now})`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      noteId: row.id,
      revision: row.revision,
      restoredVersionId: version.id,
      restoredFromRevision: version.revision,
      changed,
      ...(clearsVerification ? { needsReview: true } : {}),
      ...(nextTainted !== before.tainted ? { tainted: nextTainted } : {}),
    });
    return written(row);
  },
});

// ---------------------------------------------------------------------------
// Quick note templates (#3562, Notes v2 E3, ADR-0037)
// ---------------------------------------------------------------------------

interface TemplateRow {
  id: string;
  author_user_id: string;
  visibility: NoteVisibility;
  name: string;
  title: string;
  body: string;
  tags: string[];
  revision: number;
  created_at: Date | string;
  updated_at: Date | string;
}

const TEMPLATE_COLUMNS = ['id', 'author_user_id', 'visibility', 'name', 'title', 'body', 'tags', 'revision', 'created_at', 'updated_at'] as const;

const templateNotFound = () => new DomainError('NOTE_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu ghi chú này');

function templateView(r: TemplateRow, userId: string): NoteTemplate {
  return {
    id: r.id,
    authorUserId: r.author_user_id,
    mine: r.author_user_id === userId,
    visibility: r.visibility,
    name: r.name,
    title: r.title,
    body: r.body,
    tags: r.tags,
    revision: r.revision,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

async function loadTemplate(ctx: Pick<QueryContext, 'trx' | 'orgId'>, templateId: string, lock: boolean): Promise<TemplateRow> {
  let q = ctx.trx.selectFrom('ludy_notes.note_template').select(TEMPLATE_COLUMNS).where('org_id', '=', ctx.orgId).where('id', '=', templateId);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row) throw templateNotFound();
  return row as TemplateRow;
}

async function loadTemplateForChange(ctx: CommandContext, templateId: string, check: (row: TemplateRow) => void): Promise<TemplateRow> {
  check(await loadTemplate(ctx, templateId, false));
  return loadTemplate(ctx, templateId, true);
}

function assertMayManageTemplate(ctx: CommandContext, row: TemplateRow, userId: string, wholeOrg: boolean): void {
  if (row.author_user_id === userId) return;
  if (row.visibility === 'org' && wholeOrg && ctx.role !== null && MANAGERS.includes(ctx.role)) return;
  throw new DomainError('NOTE_TEMPLATE_AUTHOR_ONLY', 403, 'Chỉ người tạo mẫu, hoặc chủ sở hữu và quản trị viên với mẫu dùng chung, mới sửa hoặc xóa được mẫu này');
}

const templateTarget = (input: { templateId: string }) => ({ type: 'notes.template', id: input.templateId });

export const noteTemplateStarters = defineQuery({
  name: 'notes.template.starters',
  input: zNoteStarterTemplatesInput,
  access: READERS,
  handler: async (ctx, input): Promise<NoteStarterTemplatesResult> => {
    userOf(ctx.actor);
    return { templates: starterSopNoteTemplates(input.language ?? 'vi') };
  },
});

export const noteTemplateList = defineQuery({
  name: 'notes.template.list',
  input: z.strictObject({}),
  access: READERS,
  handler: async (ctx): Promise<NoteTemplate[]> => {
    const userId = userOf(ctx.actor);
    const rows = await ctx.trx
      .selectFrom('ludy_notes.note_template')
      .select(TEMPLATE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .orderBy('updated_at', 'desc')
      .orderBy('id')
      .limit(200)
      .execute();
    return rows.map((r) => templateView(r as TemplateRow, userId));
  },
});

export const noteTemplateCreate = defineCommand({
  name: 'notes.template.create',
  input: zNoteTemplateCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteTemplateWritten> => {
    const userId = userOf(ctx.actor);
    if (input.visibility === 'org' && !(await hasWholeOrgScope(ctx.trx))) {
      throw new DomainError('FORBIDDEN', 403, 'Thành viên giới hạn theo pháp nhân không tạo được mẫu ghi chú dùng chung');
    }
    const row = await ctx.trx
      .insertInto('ludy_notes.note_template')
      .values({
        org_id: ctx.orgId,
        author_user_id: userId,
        visibility: input.visibility,
        name: input.name,
        title: input.title,
        body: input.body,
        tags: input.tags,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'visibility', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      templateId: row.id,
      visibility: row.visibility,
      name: auditValue(NOTE_TEMPLATE, 'name', input.name),
      title: auditValue(NOTE_TEMPLATE, 'title', input.title),
      tags: auditValue(NOTE_TEMPLATE, 'tags', input.tags.length > 0 ? input.tags : null),
    });
    return { templateId: row.id, revision: row.revision };
  },
});

export const noteTemplateUpdate = defineCommand({
  name: 'notes.template.update',
  input: zNoteTemplateUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: templateTarget,
  handler: async (ctx, input): Promise<NoteTemplateWritten> => {
    const userId = userOf(ctx.actor);
    const wholeOrg = await hasWholeOrgScope(ctx.trx);
    const before = await loadTemplateForChange(ctx, input.templateId, (row) => {
      assertMayManageTemplate(ctx, row, userId, wholeOrg);
      if (row.author_user_id !== userId && input.visibility !== 'org') {
        throw new DomainError('NOTE_TEMPLATE_AUTHOR_ONLY', 403, 'Chỉ người tạo mẫu mới chuyển được mẫu dùng chung về riêng tư');
      }
      if (input.visibility === 'org' && !wholeOrg) {
        throw new DomainError('FORBIDDEN', 403, 'Thành viên giới hạn theo pháp nhân không chia sẻ được mẫu ghi chú dùng chung');
      }
    });
    if (before.revision !== input.revision) {
      throw new DomainError('NOTE_TEMPLATE_REVISION_CONFLICT', 409, 'Mẫu ghi chú vừa được sửa ở nơi khác; hãy tải lại trước khi lưu', {
        revision: before.revision,
      });
    }
    const changed = [
      ...(before.name !== input.name ? ['name'] : []),
      ...(before.title !== input.title ? ['title'] : []),
      ...(before.body !== input.body ? ['body'] : []),
      ...(before.tags.join('\u0000') !== input.tags.join('\u0000') ? ['tags'] : []),
      ...(before.visibility !== input.visibility ? ['visibility'] : []),
    ];
    const row = await ctx.trx
      .updateTable('ludy_notes.note_template')
      .set({
        name: input.name,
        title: input.title,
        body: input.body,
        tags: input.tags,
        visibility: input.visibility,
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      templateId: row.id,
      revision: row.revision,
      visibility: input.visibility,
      ...(before.visibility !== input.visibility ? { previousVisibility: before.visibility } : {}),
      changed,
    });
    return { templateId: row.id, revision: row.revision };
  },
});

export const noteTemplateDelete = defineCommand({
  name: 'notes.template.delete',
  input: zNoteTemplateRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: templateTarget,
  handler: async (ctx, input): Promise<NoteTemplateDeleted> => {
    const userId = userOf(ctx.actor);
    const wholeOrg = await hasWholeOrgScope(ctx.trx);
    const before = await loadTemplateForChange(ctx, input.templateId, (row) => assertMayManageTemplate(ctx, row, userId, wholeOrg));
    await ctx.trx.deleteFrom('ludy_notes.note_template').where('org_id', '=', ctx.orgId).where('id', '=', input.templateId).execute();
    ctx.audit({ templateId: input.templateId, visibility: before.visibility, authorUserId: before.author_user_id });
    return { templateId: input.templateId };
  },
});

const DEFAULT_SOP_HUB_NAMES = {
  vi: 'Kho SOP công ty',
  en: 'Company SOP Hub',
} as const;

// Idempotent 1-click starter SME SOP Hub pack installer (Wave 26 Slice 1, #9587, Refs #9586):
// Creates or reuses the org's SOP Hub notebook (falling back cleanly to a private notebook for branch-scoped callers;
// viewers are rejected by WRITERS access) and batch-creates selected built-in SOP templates as draft SOPs with
// review_due_on pre-populated from defaultReviewCycleDays, skipping any non-trashed SOP with a matching normalized title.
export const noteInstallSopPack = defineCommand({
  name: 'notes.note.install_sop_pack',
  input: zNoteInstallSopPack,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteInstallSopPackResult> => {
    const userId = userOf(ctx.actor);
    const wholeOrg = await hasWholeOrgScope(ctx.trx);
    const targetVisibility: NoteVisibility = wholeOrg ? 'org' : 'private';
    const allowEditableByOrg = wholeOrg;

    // Canonical lock order: notes.erase (shared) -> notes.notebook.reorder (exclusive) -> notes.notebook (shared).
    await lockNotebookReorder(ctx);

    const requestedHubName = input.notebookName?.trim() || DEFAULT_SOP_HUB_NAMES[input.language];
    const normalizedRequested = normalizeSopTitle(requestedHubName);
    const defaultHubNormalized = new Set([
      normalizeSopTitle(DEFAULT_SOP_HUB_NAMES.vi),
      normalizeSopTitle(DEFAULT_SOP_HUB_NAMES.en),
    ]);
    const fallbackNormalized =
      input.notebookName === undefined || defaultHubNormalized.has(normalizedRequested)
        ? defaultHubNormalized
        : new Set([normalizedRequested]);

    let notebookQuery = ctx.trx
      .selectFrom('ludy_notes.notebook')
      .select(['id', 'name', 'visibility', 'author_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('visibility', '=', targetVisibility)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc');
    if (targetVisibility === 'private') {
      notebookQuery = notebookQuery.where('author_user_id', '=', userId);
    }
    const existingNotebooks = await notebookQuery.execute();

    const matchedNotebook =
      existingNotebooks.find((nb) => normalizeSopTitle(nb.name) === normalizedRequested) ??
      existingNotebooks.find((nb) => fallbackNormalized.has(normalizeSopTitle(nb.name))) ??
      null;

    let notebookId: string | null = null;
    let notebookCreated = false;

    if (matchedNotebook) {
      await lockNotebook(ctx, matchedNotebook.id, true);
      const verified = await ctx.trx
        .selectFrom('ludy_notes.notebook')
        .select(['id', 'visibility', 'author_user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', matchedNotebook.id)
        .executeTakeFirst();
      if (
        verified &&
        verified.visibility === targetVisibility &&
        (targetVisibility === 'org' || verified.author_user_id === userId)
      ) {
        notebookId = verified.id;
      }
    }

    if (notebookId === null) {
      const createdNotebook = await ctx.run<NotebookWritten>('notes.notebook.create', {
        name: requestedHubName,
        stackName: null,
        visibility: targetVisibility,
        pinned: false,
      });
      notebookId = createdNotebook.notebookId;
      notebookCreated = true;
      await lockNotebook(ctx, notebookId, true);
    }

    const existingSopRows = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['title'])
      .where('org_id', '=', ctx.orgId)
      .where('notebook_id', '=', notebookId)
      .where('visibility', '=', targetVisibility)
      .where('doc_kind', '=', 'sop')
      .where('deleted_at', 'is', null)
      .execute();
    const existingTitles = new Set(existingSopRows.map((row) => normalizeSopTitle(row.title)));

    const selectedKeys: readonly BuiltinNoteSopTemplateKey[] = input.keys ?? BUILTIN_NOTE_SOP_TEMPLATE_KEYS;
    const starterByKey = new Map(starterSopNoteTemplates(input.language).map((tpl) => [tpl.key, tpl] as const));
    const todayIso = zonedDate(DEFAULT_TIME_ZONE, ctx.now.getTime());

    const skippedKeys: BuiltinNoteSopTemplateKey[] = [];
    const rowsToInsert: Array<{
      org_id: string;
      author_user_id: string;
      notebook_id: string;
      visibility: NoteVisibility;
      editable_by_org: boolean;
      parent_note_id: null;
      doc_kind: 'sop';
      sop_status: 'draft';
      review_due_on: string;
      verified_by: null;
      verified_at: null;
      linked_note_ids: string[];
      title: string;
      body: string;
      tags: string[];
      tainted: false;
      created_at: Date;
      updated_at: Date;
    }> = [];

    for (const key of selectedKeys) {
      const tpl = starterByKey.get(key);
      if (!tpl) continue;
      const normalizedTitle = normalizeSopTitle(tpl.title);
      if (existingTitles.has(normalizedTitle)) {
        skippedKeys.push(key);
        continue;
      }
      existingTitles.add(normalizedTitle);
      rowsToInsert.push({
        org_id: ctx.orgId,
        author_user_id: userId,
        notebook_id: notebookId,
        visibility: targetVisibility,
        editable_by_org: allowEditableByOrg && tpl.editableByOrg,
        parent_note_id: null,
        doc_kind: 'sop',
        sop_status: 'draft',
        review_due_on: addCalendarDaysIso(todayIso, tpl.defaultReviewCycleDays),
        verified_by: null,
        verified_at: null,
        linked_note_ids: [],
        title: tpl.title,
        body: tpl.body,
        tags: [...tpl.tags],
        tainted: false,
        created_at: ctx.now,
        updated_at: ctx.now,
      });
    }

    let createdIds: string[] = [];
    if (rowsToInsert.length > 0) {
      try {
        const inserted = await ctx.trx.insertInto('ludy_notes.note').values(rowsToInsert).returning(['id']).execute();
        createdIds = inserted.map((row) => row.id);
      } catch (err) {
        rethrowNotebookConstraintError(err);
      }
    }

    ctx.audit({
      ...notebookAuditFact(targetVisibility, notebookId),
      notebookCreated,
      visibility: targetVisibility,
      language: input.language,
      createdCount: createdIds.length,
      skippedCount: skippedKeys.length,
      createdIds,
      skippedKeys,
    });

    return { notebookId, createdIds, skippedKeys };
  },
});

export const noteCommands = [
  noteCreate,
  noteInstallSopPack,
  noteClip,
  notesExtensionExchanged,
  noteFromMeetingSummary,
  noteRefreshFromMeetingSummary,
  noteFromMeetingProcedure,
  noteUpdate,
  noteSetSopStatus,
  noteRestoreVersion,
  noteSetVisibility,
  notePin,
  noteUnpin,
  noteArchive,
  noteRestore,
  noteDelete,
  linkAdd,
  linkRemove,
  noteTemplateCreate,
  noteTemplateUpdate,
  noteTemplateDelete,
];
export const noteQueries = [noteList, noteGet, noteSharedBodies, noteVersions, noteSearch, recordPanel, privateCounts, noteTemplateList, noteTemplateStarters];
