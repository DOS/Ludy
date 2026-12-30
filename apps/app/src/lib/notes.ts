// SPDX-License-Identifier: AGPL-3.0-only
// The notes screens' small rules (issue #1671, #3559, plan docs/plan/notes.md §3.9 and §3.10, docs/plan/notes-v2.md V2-4).
import {
  NOTE_EMBED_MAX_IDS,
  NOTE_KNOWLEDGE_QA_QUESTION_MAX,
  NOTE_LIST_VIEWS,
  NOTE_MAX_DEPTH,
  NOTE_TAGS_MAX,
  NOTE_TAG_MAX,
  NOTE_TITLE_MAX,
  NOTEBOOK_STACK_MAX,
  TODO_TITLE_MAX,
  isSopReviewOverdue,
  type Note,
  type NoteDocKind,
  type NoteLink,
  type NoteListInput,
  type NoteListView,
  type NoteSopStatusFilter,
  type NoteSummary,
  type NoteVisibility,
  type NotebookSummary,
} from '@ludy/kernel-contract';

// Tags as typed, separated by commas: trimmed, lower case, each once, as many as a note keeps.
export function parseTags(input: string): string[] {
  const tags = input
    .split(',')
    .map((t) => t.trim().toLowerCase().slice(0, NOTE_TAG_MAX))
    .filter((t) => t !== '');
  return [...new Set(tags)].slice(0, NOTE_TAGS_MAX);
}

// A line that looks like it holds a password ("mật khẩu:", "password:", "pass:"): a note is not a password store, so
// the editor warns (notes.md §3.9). Marks are folded first, so "mat khau:" warns too.
export function looksLikePassword(text: string): boolean {
  // It runs on every keystroke, on up to 100,000 characters: a cheap look for "pass" or "kh..u" (marks composed or
  // not) first, and the fold only when one is there.
  if (!/pass|kh\S{0,3}u/i.test(text)) return false;
  const folded = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
  return /(^|\s)(mat khau|password|pass)\s*[:=]/m.test(folded);
}

// ?note= opens a note and ?list= a list on the notes screen, ?tag= keeps the notes with that tag (#1739);
// ?notebook=unfiled|<uuid> and ?stack=<stack> filter by notebook or 2-level stack (#3559);
// ?bucket=daily|meetings filters sidebar buckets (Wave 14D #6953); ?q= searches.
export type NotesBucketFilter = 'daily' | 'meetings';
export type NotesSopFilter = 'sop' | 'review_due';
export type NotesViewMode = 'documents' | 'governance';

export interface NotesSearch {
  view?: NotesViewMode;
  note?: string;
  list?: NoteListView;
  notebook?: string;
  stack?: string;
  bucket?: NotesBucketFilter;
  sop?: NotesSopFilter;
  tag?: string;
  q?: string;
  askVy?: '1';
  askQ?: string;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isNoteUuid(value: string): boolean {
  return ID.test(value);
}

export type NoteEmbedType = 'task' | 'project';

export interface NoteEmbedToken {
  embedType: NoteEmbedType;
  id: string;
}

export function parseNoteEmbedToken(inner: string): NoteEmbedToken | null {
  if (inner.startsWith('task:')) {
    const id = inner.slice(5);
    return ID.test(id) ? { embedType: 'task', id: id.toLowerCase() } : null;
  }
  if (inner.startsWith('project:')) {
    const id = inner.slice(8);
    return ID.test(id) ? { embedType: 'project', id: id.toLowerCase() } : null;
  }
  return null;
}

export function parseNoteEmbedLine(line: string): NoteEmbedToken | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{{') || !trimmed.endsWith('}}')) return null;
  return parseNoteEmbedToken(trimmed.slice(2, -2));
}

/** Extracts deduplicated, bounded Task & Project embed UUIDs from standalone `{{task:...}}` / `{{project:...}}` lines outside code fences and backticks. */
export function extractNoteEmbedIds(body: string): { taskIds: string[]; projectIds: string[] } {
  if (!body.includes('{{')) return { taskIds: [], projectIds: [] };
  const taskIds: string[] = [];
  const projectIds: string[] = [];
  const seenTasks = new Set<string>();
  const seenProjects = new Set<string>();
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  let activeFence: { char: '`' | '~'; len: number } | null = null;

  for (const line of lines) {
    if (activeFence !== null) {
      if (isClosingFenceLine(line, activeFence)) activeFence = null;
      continue;
    }
    const opened = fenceMarkerOfLine(line);
    if (opened !== null) {
      activeFence = opened;
      continue;
    }
    const embed = parseNoteEmbedLine(line);
    if (embed === null) continue;
    if (embed.embedType === 'task') {
      if (!seenTasks.has(embed.id) && taskIds.length < NOTE_EMBED_MAX_IDS) {
        seenTasks.add(embed.id);
        taskIds.push(embed.id);
      }
    } else if (!seenProjects.has(embed.id) && projectIds.length < NOTE_EMBED_MAX_IDS) {
      seenProjects.add(embed.id);
      projectIds.push(embed.id);
    }
  }
  return { taskIds, projectIds };
}

export function normalizeWikiTitle(value: string): string {
  let out = '';
  let inSpace = false;
  const trimmed = value.trim();
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (!inSpace) {
        out += ' ';
        inSpace = true;
      }
    } else {
      out += ch;
      inSpace = false;
    }
  }
  return out.toLowerCase();
}

export function parseWikiLinkToken(inner: string): { noteId?: string; title: string } | null {
  if (inner.length === 0 || inner.length > 260 || inner.includes('[') || inner.includes('\n')) return null;
  const pipeIdx = inner.indexOf('|');
  if (pipeIdx !== -1) {
    const left = inner.slice(0, pipeIdx).trim();
    const right = inner.slice(pipeIdx + 1).trim();
    if (isNoteUuid(left)) {
      return { noteId: left.toLowerCase(), title: right.slice(0, NOTE_TITLE_MAX) };
    }
    if (left.length > 0 && left.length <= NOTE_TITLE_MAX) {
      return { title: left };
    }
    return null;
  }
  const trimmed = inner.trim();
  if (isNoteUuid(trimmed)) {
    return { noteId: trimmed.toLowerCase(), title: '' };
  }
  if (trimmed.length > 0 && trimmed.length <= NOTE_TITLE_MAX) {
    return { title: trimmed };
  }
  return null;
}

export function parseNotesSearch(search: Record<string, unknown>): NotesSearch {
  const out: NotesSearch = {};
  if (search.view === 'governance') out.view = 'governance';
  if (typeof search.note === 'string' && ID.test(search.note)) out.note = search.note.toLowerCase();
  if (typeof search.list === 'string' && (NOTE_LIST_VIEWS as readonly string[]).includes(search.list)) out.list = search.list as NoteListView;
  if (typeof search.notebook === 'string') {
    if (search.notebook === 'unfiled') out.notebook = 'unfiled';
    else if (ID.test(search.notebook)) out.notebook = search.notebook.toLowerCase();
  }
  if (!out.notebook && typeof search.stack === 'string') {
    const stack = search.stack.trim().slice(0, NOTEBOOK_STACK_MAX);
    if (stack !== '') out.stack = stack;
  }
  if (!out.notebook && !out.stack && (search.bucket === 'daily' || search.bucket === 'meetings')) {
    out.bucket = search.bucket;
  }
  if (search.sop === 'sop' || search.sop === 'review_due') {
    out.sop = search.sop;
  }
  // One tag, as the server keeps it: trimmed and lower case. A comma belongs to the tag (one made through the API may
  // hold one), so it is not split as the tags field is.
  if (typeof search.tag === 'string') {
    const tag = search.tag.trim().toLowerCase().slice(0, NOTE_TAG_MAX);
    if (tag !== '') out.tag = tag;
  }
  if (typeof search.q === 'string' && search.q.trim() !== '') out.q = search.q.trim().slice(0, 200);
  if (search.askVy === '1' || search.askVy === 1 || search.askVy === true) out.askVy = '1';
  if (typeof search.askQ === 'string') {
    const askQ = search.askQ.trim().slice(0, NOTE_KNOWLEDGE_QA_QUESTION_MAX);
    if (askQ !== '') out.askQ = askQ;
  }
  return out;
}

// The list a note's tag chip shows: the one open when it holds the note, otherwise the one that does (the trash, the
// archive, the caller's own, or the shared notes), so the chip never opens a list without the note in it.
export function listOfNote(
  note: { mine: boolean; visibility: 'private' | 'org'; pinned: boolean; archivedAt: string | null; deletedAt: string | null },
  current: NoteListView | undefined,
): NoteListView {
  const holds = (list: NoteListView): boolean => {
    if (list === 'trash') return note.deletedAt !== null;
    if (note.deletedAt !== null) return false;
    if (list === 'archived') return note.archivedAt !== null;
    if (note.archivedAt !== null) return false;
    if (list === 'mine') return note.mine;
    if (list === 'shared') return note.visibility === 'org';
    return note.pinned;
  };
  if (current && holds(current)) return current;
  return (['trash', 'archived', 'mine', 'shared'] as const).find(holds) ?? 'mine';
}

// The tags of a list, most used first (then by name), for the filter's chips.
export function tagCounts(notes: ReadonlyArray<{ tags: readonly string[] }>, limit = 12): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>();
  for (const n of notes) for (const tag of n.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'vi'))
    .slice(0, limit);
}

// Same inline Markdown syntax as lib/markdown.tsx, stripped cleanly when turning a note line into a private to-do (#1676).
const INLINE_IMAGE_MARKDOWN = /!\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))+\)/g;
export const INLINE_MARKDOWN =
  /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|(?<![\p{L}\p{N}])_([^_]+)_(?![\p{L}\p{N}])|\*(\S(?:[^*]*\S)?)\*/gu;
const BLOCK_PREFIX = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/;

function stripWikiLinksLinear(line: string): string {
  if (!line.includes('[[')) return line;
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '[' && line[i + 1] === '[') {
      const close = line.indexOf(']]', i + 2);
      if (close !== -1 && close - (i + 2) <= 260) {
        const parsed = parseWikiLinkToken(line.slice(i + 2, close));
        if (parsed) {
          out += parsed.title || parsed.noteId || '';
          i = close + 2;
          continue;
        }
      }
    }
    out += line[i]!;
    i++;
  }
  return out;
}

function stripEmbedTokensLinear(line: string): string {
  if (!line.includes('{{')) return line;
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (
      line[i] === '{' &&
      line[i + 1] === '{' &&
      (line.startsWith('task:', i + 2) || line.startsWith('project:', i + 2))
    ) {
      const windowEnd = Math.min(line.length, i + 50);
      const closeOffset = line.slice(i + 2, windowEnd).indexOf('}}');
      if (closeOffset !== -1) {
        const close = i + 2 + closeOffset;
        if (parseNoteEmbedToken(line.slice(i + 2, close)) !== null) {
          i = close + 2;
          continue;
        }
      }
    }
    out += line[i]!;
    i++;
  }
  return out;
}

/** Turns a note line or selection into plain to-do title text, trimmed and clamped to TODO_TITLE_MAX. */
export function cleanNoteLineText(raw: string): string {
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      stripEmbedTokensLinear(
        stripWikiLinksLinear(line.replace(BLOCK_PREFIX, ''))
          .replace(INLINE_IMAGE_MARKDOWN, '$1')
          .replace(
            INLINE_MARKDOWN,
            (_, bold, code, link, _url, under, star) => String(bold ?? code ?? link ?? under ?? star ?? ''),
          ),
      )
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => line !== '');
  return lines.join(' ').trim().slice(0, TODO_TITLE_MAX).trim();
}

/** Extracts a to-do title from the active selection in a note editor, or the line at the cursor when collapsed. */
export function extractNoteTodoTitle(body: string, start: number, end: number): string {
  const len = body.length;
  const a = Math.max(0, Math.min(start, len));
  const b = Math.max(0, Math.min(end, len));
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  if (lo !== hi) return cleanNoteLineText(body.slice(lo, hi));
  const from = lo === 0 ? 0 : body.lastIndexOf('\n', lo - 1) + 1;
  const next = body.indexOf('\n', lo);
  return cleanNoteLineText(body.slice(from, next === -1 ? len : next));
}

export function fenceMarkerOfLine(line: string): { char: '`' | '~'; len: number } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === ' ') i++;
  const ch = line[i];
  if (ch !== '`' && ch !== '~') return null;
  let len = 0;
  while (i + len < line.length && line[i + len] === ch) len++;
  if (len < 3) return null;
  if (ch === '`') {
    for (let k = i + len; k < line.length; k++) {
      if (line[k] === '`') return null;
    }
  }
  return { char: ch, len };
}

export function isClosingFenceLine(line: string, fence: { char: '`' | '~'; len: number }): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === ' ') i++;
  let len = 0;
  while (i + len < line.length && line[i + len] === fence.char) len++;
  if (len < fence.len) return false;
  for (let k = i + len; k < line.length; k++) {
    if (line[k] !== ' ' && line[k] !== '\t') return false;
  }
  return true;
}

/** Finds an open `[[query` token before `cursor` on the current line when outside fenced or inline code. */
export function findActiveWikiAutocomplete(body: string, cursor: number): { from: number; query: string } | null {
  const pos = Math.max(0, Math.min(cursor, body.length));
  const lineStart = pos === 0 ? 0 : body.lastIndexOf('\n', pos - 1) + 1;
  const prefix = body.slice(0, lineStart);
  if (prefix.includes('```') || prefix.includes('~~~')) {
    const prevLines = prefix.split('\n');
    let fence: { char: '`' | '~'; len: number } | null = null;
    for (let idx = 0; idx < prevLines.length - 1; idx++) {
      const l = prevLines[idx]!.endsWith('\r') ? prevLines[idx]!.slice(0, -1) : prevLines[idx]!;
      if (fence !== null) {
        if (isClosingFenceLine(l, fence)) fence = null;
      } else {
        fence = fenceMarkerOfLine(l);
      }
    }
    if (fence !== null) return null;
  }

  const lineBeforeCursor = body.slice(lineStart, pos);
  if (fenceMarkerOfLine(lineBeforeCursor) !== null) return null;

  // Walk left-to-right on lineBeforeCursor skipping closed inline backtick spans and closed [[...]] tokens.
  let openAt = -1;
  let i = 0;
  while (i < lineBeforeCursor.length) {
    const ch = lineBeforeCursor[i];
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < lineBeforeCursor.length && lineBeforeCursor[i + ticks] === '`') ticks++;
      const delim = '`'.repeat(ticks);
      const close = lineBeforeCursor.indexOf(delim, i + ticks);
      if (close === -1) return null; // cursor is inside an unclosed inline code span
      i = close + ticks;
      continue;
    }
    if (ch === '[' && lineBeforeCursor[i + 1] === '[') {
      const close = lineBeforeCursor.indexOf(']]', i + 2);
      if (close !== -1) {
        i = close + 2;
        continue;
      }
      openAt = i;
      i += 2;
      continue;
    }
    if (openAt !== -1 && ch === '[') {
      openAt = -1;
    }
    i++;
  }
  if (openAt === -1) return null;
  const query = lineBeforeCursor.slice(openAt + 2);
  if (query.length > NOTE_TITLE_MAX || query.includes(']')) return null;
  return { from: lineStart + openAt, query };
}

/** Inserts a wiki-link at `[from, cursor]`, disambiguating with `[[id|Title]]` when multiple readable notes share a title. */
export function insertWikiLinkAt(
  body: string,
  from: number,
  cursor: number,
  target: { id: string; title: string },
  duplicateTitle = false,
): { value: string; caret: number } {
  const safeTitle = target.title.replace(/[[\]|]/g, ' ').replace(/\s+/g, ' ').trim();
  // A title that had to change to fit in [[...]] no longer names its note, so the link keeps the id.
  const needsId = duplicateTitle || normalizeWikiTitle(safeTitle) !== normalizeWikiTitle(target.title);
  const token = safeTitle === '' ? `[[${target.id}]]` : needsId ? `[[${target.id}|${safeTitle}]]` : `[[${safeTitle}]]`;
  const after = body.slice(cursor);
  // Consume an immediately following `]]` if the user had typed a closing bracket pair already.
  const skipClose = after.startsWith(']]') ? 2 : 0;
  const nextValue = `${body.slice(0, from)}${token}${body.slice(cursor + skipClose)}`;
  return { value: nextValue, caret: from + token.length };
}

function foldVietnamese(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

const DAILY_TAG_SET = new Set(['daily', 'daily-note', 'nhat ky', 'nhat-ky', 'nhat ky ngay', 'journal']);
const MEETING_TAG_SET = new Set(['meeting', 'meetings', 'hop', 'cuoc hop', 'cuoc-hop', 'bien ban', 'bien-ban', 'minutes']);

/** Client-side matcher for the nested Notes sidebar smart buckets (Wave 14D Slice 1 #6953, Wave 15C Slice 1 #7084). */
export function matchesNotesBucket(
  note: { title: string; tags: readonly string[]; sourceMeetingId?: string | null | undefined },
  bucket: NotesBucketFilter,
): boolean {
  if (bucket === 'meetings' && typeof note.sourceMeetingId === 'string' && note.sourceMeetingId !== '') {
    return true;
  }
  const foldedTitle = foldVietnamese(note.title);
  const foldedTags = note.tags.map(foldVietnamese);
  if (bucket === 'daily') {
    if (foldedTags.some((tag) => DAILY_TAG_SET.has(tag))) return true;
    return /\b\d{4}-\d{2}-\d{2}\b/.test(foldedTitle) || foldedTitle.includes('nhat ky') || foldedTitle.includes('daily');
  }
  if (foldedTags.some((tag) => MEETING_TAG_SET.has(tag))) return true;
  return (
    foldedTitle.includes('bien ban') ||
    foldedTitle.includes('cuoc hop') ||
    foldedTitle.includes('meeting') ||
    /\bhop\b/.test(foldedTitle)
  );
}

export interface NoteTreeNode<T extends { id: string; parentNoteId?: string | null | undefined }> {
  note: T;
  depth: number;
  children: Array<NoteTreeNode<T>>;
}

const MAX_TREE_WALK_HOPS = 10;

/**
 * Groups a flat list of notes into a recursive multi-level parent -> sub-pages tree up to `maxDepth` (default 5).
 * Cycle-safe via visited tracking; orphaned sub-pages, cycles, and malformed nodes deeper than `maxDepth` stay visible as roots.
 */
export function buildNoteTree<T extends { id: string; parentNoteId?: string | null | undefined }>(
  notes: readonly T[],
  maxDepth = NOTE_MAX_DEPTH,
): Array<NoteTreeNode<T>> {
  const cap = Math.max(1, maxDepth);
  const byId = new Map<string, T>();
  for (const n of notes) byId.set(n.id, n);

  const rawChildren = new Map<string, T[]>();
  const initialRoots: T[] = [];

  for (const n of notes) {
    const pid = n.parentNoteId ?? null;
    if (pid !== null && pid !== n.id && byId.has(pid)) {
      const list = rawChildren.get(pid);
      if (list) list.push(n);
      else rawChildren.set(pid, [n]);
    } else {
      initialRoots.push(n);
    }
  }

  const visited = new Set<string>();
  const buildNode = (note: T, depth: number): NoteTreeNode<T> => {
    visited.add(note.id);
    const children: Array<NoteTreeNode<T>> = [];
    if (depth < cap) {
      for (const child of rawChildren.get(note.id) ?? []) {
        if (!visited.has(child.id)) {
          children.push(buildNode(child, depth + 1));
        }
      }
    }
    return { note, depth, children };
  };

  const roots: Array<NoteTreeNode<T>> = [];
  for (const root of initialRoots) {
    if (!visited.has(root.id)) {
      roots.push(buildNode(root, 1));
    }
  }
  // Surface any cycle members or malformed nodes deeper than `maxDepth` as top-level roots so no note disappears.
  for (const n of notes) {
    if (!visited.has(n.id)) {
      roots.push(buildNode(n, 1));
    }
  }

  return roots;
}

/** Counts all descendants recursively beneath a tree node (excluding the node itself). */
export function countNoteTreeDescendants<T extends { id: string; parentNoteId?: string | null | undefined }>(
  node: NoteTreeNode<T>,
): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + countNoteTreeDescendants(child);
  }
  return total;
}

/** Builds the ancestor breadcrumb chain from root to `noteId` (`[root, ..., parent, current]`), cycle-safe. */
export function buildNoteBreadcrumbs<T extends { id: string; parentNoteId?: string | null | undefined }>(
  noteId: string,
  notes: readonly T[],
): T[] {
  const byId = new Map<string, T>();
  for (const n of notes) byId.set(n.id, n);

  const trail: T[] = [];
  const visited = new Set<string>();
  let cur: string | null = noteId;
  let hops = 0;

  while (cur !== null && hops < MAX_TREE_WALK_HOPS) {
    if (visited.has(cur)) break;
    const item = byId.get(cur);
    if (!item) break;
    visited.add(cur);
    trail.push(item);
    cur = item.parentNoteId ?? null;
    hops += 1;
  }

  trail.reverse();
  return trail;
}

/** Returns the set containing `noteId` and every descendant note ID under it (cycle-safe). */
export function getNoteSubtreeIds<T extends { id: string; parentNoteId?: string | null | undefined }>(
  noteId: string,
  notes: readonly T[],
): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const n of notes) {
    const pid = n.parentNoteId ?? null;
    if (pid !== null && pid !== n.id) {
      const list = childrenByParent.get(pid);
      if (list) list.push(n.id);
      else childrenByParent.set(pid, [n.id]);
    }
  }

  const ids = new Set<string>([noteId]);
  const queue: string[] = [noteId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const childId of childrenByParent.get(current) ?? []) {
      if (!ids.has(childId)) {
        ids.add(childId);
        queue.push(childId);
      }
    }
  }
  return ids;
}

/** Computes the maximum depth of descendants below `noteId` (0 for a leaf, 1 for direct children, etc.), cycle-safe. */
export function getNoteSubtreeHeight<T extends { id: string; parentNoteId?: string | null | undefined }>(
  noteId: string,
  notes: readonly T[],
): number {
  const childrenByParent = new Map<string, string[]>();
  for (const n of notes) {
    const pid = n.parentNoteId ?? null;
    if (pid !== null && pid !== n.id) {
      const list = childrenByParent.get(pid);
      if (list) list.push(n.id);
      else childrenByParent.set(pid, [n.id]);
    }
  }

  const walk = (id: string, path: ReadonlySet<string>, hops: number): number => {
    if (hops >= MAX_TREE_WALK_HOPS) return 0;
    const children = childrenByParent.get(id);
    if (!children || children.length === 0) return 0;
    let maxChild = 0;
    for (const childId of children) {
      if (path.has(childId)) continue;
      const nextPath = new Set(path);
      nextPath.add(childId);
      const h = 1 + walk(childId, nextPath, hops + 1);
      if (h > maxChild) maxChild = h;
    }
    return maxChild;
  };

  return walk(noteId, new Set([noteId]), 0);
}

/** Builds an immediate placeholder Note from an already-loaded NoteSummary while the full body loads. */
export function buildNotePlaceholderFromSummary(summary: NoteSummary): Note {
  return {
    ...summary,
    body: '',
    links: [],
    attachments: [],
  };
}

export interface NoteListFilterInput {
  view?: NoteListView | undefined;
  notebookId?: NoteListInput['notebookId'] | undefined;
  stackName?: string | undefined;
  tag?: string | undefined;
  target?: NoteListInput['target'] | undefined;
  docKind?: NoteDocKind | undefined;
  docType?: NoteDocKind | undefined;
  sopStatus?: NoteSopStatusFilter | undefined;
  visibility?: NoteVisibility | undefined;
  parentId?: string | null | undefined;
  parentNoteId?: string | null | undefined;
  limit?: number | undefined;
  [key: string]: unknown;
}

export interface NoteListFilterContext {
  notebooks?: readonly Pick<NotebookSummary, 'id' | 'stackName'>[] | undefined;
  links?: readonly Pick<NoteLink, 'targetType' | 'targetId'>[] | undefined;
  todayIso?: string | undefined;
}

const KNOWN_NOTE_LIST_FILTER_KEYS = new Set([
  'view',
  'notebookId',
  'stackName',
  'tag',
  'target',
  'docKind',
  'docType',
  'sopStatus',
  'visibility',
  'parentId',
  'parentNoteId',
  'limit',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extracts the active list filter parameters from either an oRPC queryKey or a direct test queryKey. */
export function extractNoteListFilterFromKey(queryKey: readonly unknown[]): NoteListFilterInput | undefined {
  const last = queryKey[queryKey.length - 1];
  if (!isPlainRecord(last)) return undefined;
  if ('input' in last) {
    return isPlainRecord(last.input) ? (last.input as NoteListFilterInput) : undefined;
  }
  const hasAnyListKey = Object.keys(last).some((k) => KNOWN_NOTE_LIST_FILTER_KEYS.has(k));
  return hasAnyListKey ? (last as NoteListFilterInput) : undefined;
}

/** Checks whether a note summary satisfies every active filter on a cached `notes.list` query key. */
export function matchesNoteListFilter(
  noteSummary: NoteSummary,
  filter: NoteListFilterInput,
  context?: NoteListFilterContext,
): boolean {
  for (const [key, value] of Object.entries(filter)) {
    if (value !== undefined && !KNOWN_NOTE_LIST_FILTER_KEYS.has(key)) {
      return false;
    }
  }

  if (filter.view !== undefined) {
    if (filter.view === 'trash') {
      if (noteSummary.deletedAt === null) return false;
    } else {
      if (noteSummary.deletedAt !== null) return false;
      if (filter.view === 'archived') {
        if (noteSummary.archivedAt === null) return false;
      } else {
        if (noteSummary.archivedAt !== null) return false;
        if (filter.view === 'mine' && !noteSummary.mine) return false;
        if (filter.view === 'shared' && noteSummary.visibility !== 'org') return false;
        if (filter.view === 'pinned' && !noteSummary.pinned) return false;
      }
    }
  }

  if (filter.notebookId !== undefined) {
    const noteNotebookId = noteSummary.notebookId ?? null;
    if (filter.notebookId === 'unfiled') {
      if (noteNotebookId !== null) return false;
    } else if (noteNotebookId !== filter.notebookId) {
      return false;
    }
  }

  if (filter.stackName !== undefined) {
    const noteNotebookId = noteSummary.notebookId ?? null;
    if (!noteNotebookId || !context?.notebooks) return false;
    const notebook = context.notebooks.find((b) => b.id === noteNotebookId);
    if (!notebook || notebook.stackName !== filter.stackName) return false;
  }

  if (filter.tag !== undefined) {
    const expectedTag = filter.tag.trim().toLowerCase();
    if (!noteSummary.tags.some((t) => t.toLowerCase() === expectedTag)) return false;
  }

  if (filter.docKind !== undefined && filter.docType !== undefined && filter.docKind !== filter.docType) {
    return false;
  }
  const expectedDocKind = filter.docKind ?? filter.docType;
  if (expectedDocKind !== undefined && (noteSummary.docKind ?? 'note') !== expectedDocKind) {
    return false;
  }

  if (filter.sopStatus !== undefined) {
    if ((noteSummary.docKind ?? 'note') !== 'sop') return false;
    if (filter.sopStatus === 'review_due') {
      if (noteSummary.sopStatus !== 'active') return false;
      const overdueByDate =
        typeof context?.todayIso === 'string' &&
        context.todayIso !== '' &&
        isSopReviewOverdue(noteSummary.docKind, noteSummary.sopStatus, noteSummary.reviewDueOn, context.todayIso);
      if (noteSummary.reviewOverdue !== true && !overdueByDate) {
        return false;
      }
    } else if ((noteSummary.sopStatus ?? null) !== filter.sopStatus) {
      return false;
    }
  }

  if (filter.target !== undefined) {
    const expectedTarget: unknown = filter.target;
    const links = context?.links;
    if (
      !isPlainRecord(expectedTarget) ||
      typeof expectedTarget.targetType !== 'string' ||
      typeof expectedTarget.targetId !== 'string' ||
      !links
    ) {
      return false;
    }
    const { targetType, targetId } = expectedTarget;
    if (!links.some((l) => l.targetType === targetType && l.targetId === targetId)) {
      return false;
    }
  }

  if (filter.visibility !== undefined && noteSummary.visibility !== filter.visibility) {
    return false;
  }

  if (filter.parentId !== undefined && filter.parentNoteId !== undefined && filter.parentId !== filter.parentNoteId) {
    return false;
  }
  const expectedParentId = filter.parentId !== undefined ? filter.parentId : filter.parentNoteId;
  if (expectedParentId !== undefined && (noteSummary.parentNoteId ?? null) !== expectedParentId) {
    return false;
  }

  return true;
}

function resolveFilterArg(filterOrView: NoteListView | NoteListFilterInput | undefined): NoteListFilterInput | undefined {
  if (filterOrView === undefined) return undefined;
  return typeof filterOrView === 'string' ? { view: filterOrView } : filterOrView;
}

function prependRespectingLimit(
  items: readonly NoteSummary[],
  entry: NoteSummary,
  limit: number | undefined,
): NoteSummary[] {
  const next = [entry, ...items];
  return typeof limit === 'number' && limit > 0 && next.length > limit ? next.slice(0, limit) : next;
}

/** Applies an optimistic pin/unpin update to a cached Notes list view while preserving active query filters. */
export function applyOptimisticPinToNoteList(
  items: readonly NoteSummary[],
  noteSummary: NoteSummary,
  pinned: boolean,
  filterOrView?: NoteListView | NoteListFilterInput,
  context?: NoteListFilterContext,
): NoteSummary[] {
  const filter = resolveFilterArg(filterOrView);
  const view = filter?.view;
  const updatedItem: NoteSummary = { ...noteSummary, pinned };
  const existsInList = items.some((item) => item.id === noteSummary.id);

  if (view === 'pinned') {
    const matches = filter
      ? matchesNoteListFilter(updatedItem, filter, context)
      : pinned && updatedItem.deletedAt === null && updatedItem.archivedAt === null;
    if (!pinned || !matches) {
      return existsInList ? items.filter((item) => item.id !== noteSummary.id) : (items as NoteSummary[]);
    }
    if (existsInList) {
      return items.some((item) => item.id === noteSummary.id && !item.pinned)
        ? items.map((item) => (item.id === noteSummary.id ? { ...item, pinned: true } : item))
        : (items as NoteSummary[]);
    }
    return prependRespectingLimit(items, updatedItem, filter?.limit);
  }

  if (!items.some((item) => item.id === noteSummary.id && item.pinned !== pinned)) {
    return items as NoteSummary[];
  }
  return items.map((item) => (item.id === noteSummary.id ? { ...item, pinned } : item));
}

/** Applies an optimistic archive update to a cached Notes list view while preserving active query filters. */
export function applyOptimisticArchiveToNoteList(
  items: readonly NoteSummary[],
  noteSummary: NoteSummary,
  archivedAt: string,
  filterOrView?: NoteListView | NoteListFilterInput,
  context?: NoteListFilterContext,
): NoteSummary[] {
  const filter = resolveFilterArg(filterOrView);
  const view = filter?.view;
  const archivedItem: NoteSummary = { ...noteSummary, archivedAt, pinned: false };
  const existsInList = items.some((item) => item.id === noteSummary.id);

  if (view === 'archived') {
    const matches = filter
      ? matchesNoteListFilter(archivedItem, filter, context)
      : archivedItem.deletedAt === null;
    if (!matches) {
      return existsInList ? items.filter((item) => item.id !== noteSummary.id) : (items as NoteSummary[]);
    }
    if (existsInList) {
      return items.map((item) => (item.id === noteSummary.id ? { ...item, archivedAt, pinned: false } : item));
    }
    return prependRespectingLimit(items, archivedItem, filter?.limit);
  }

  return existsInList ? items.filter((item) => item.id !== noteSummary.id) : (items as NoteSummary[]);
}
