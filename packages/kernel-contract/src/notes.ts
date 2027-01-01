// The notes module (issue #1671, plan docs/plan/notes.md §3, ADR-0037): members' notes, private to their author or
// shared with the org, linked to records. The inputs its commands and queries take and the views they return; the app
// reads the same types.
import { z } from 'zod';
import { DEFAULT_TIME_ZONE, isTimeZone, zTimeZone, zonedDate, zonedInstant, zoneOffsetMs } from './calendar.ts';
import { zSalesWeekStart } from './crm-sales-week.ts';
import type { ProjectHealthStatus, ProjectStatus } from './projects.ts';
import { zId, zTaskStatus } from './schemas.ts';

export const NOTE_VISIBILITIES = ['private', 'org'] as const;
export type NoteVisibility = (typeof NOTE_VISIBILITIES)[number];
export const NOTE_DOC_KINDS = ['note', 'sop'] as const;
export type NoteDocKind = (typeof NOTE_DOC_KINDS)[number];
export const NOTE_SOP_STATUSES = ['draft', 'active', 'archived'] as const;
export type NoteSopStatus = (typeof NOTE_SOP_STATUSES)[number];
export const NOTE_SOP_STATUS_FILTERS = ['draft', 'active', 'archived', 'review_due'] as const;
export type NoteSopStatusFilter = (typeof NOTE_SOP_STATUS_FILTERS)[number];
export const NOTE_SOP_REVIEW_CYCLE_DAYS = [90, 180, 365] as const;
export const NOTE_SOP_SIGNOFF_NOTE_MAX = 300;

const SOP_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Adds `days` calendar days to a YYYY-MM-DD date string using UTC calendar arithmetic. */
export function addCalendarDaysIso(baseIso: string, days: number): string {
  const match = SOP_ISO_DATE_RE.exec(baseIso.trim());
  if (!match) return baseIso;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/** Normalizes a note/SOP title for case-insensitive, whitespace-collapsed, Unicode NFC comparisons. */
export function normalizeSopTitle(title: string): string {
  return title.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Whether an active SOP has passed its scheduled review date (`reviewDueOn < todayIso`). */
export function isSopReviewOverdue(
  docKind: NoteDocKind | null | undefined,
  sopStatus: NoteSopStatus | null | undefined,
  reviewDueOn: string | null | undefined,
  todayIso: string,
): boolean {
  return docKind === 'sop' && sopStatus === 'active' && typeof reviewDueOn === 'string' && reviewDueOn.length > 0 && reviewDueOn < todayIso;
}
// The records a note links to (notes.md §3.4): the kernel's parties, files and tasks, and targets owned by finance,
// crm, projects (#1672, #2595) and meetings (#1679), which another module owns and may be off.
export const NOTE_LINK_TARGETS = ['kernel.party', 'kernel.file', 'kernel.task', 'finance.purchase_document', 'finance.journal_entry', 'crm.booking', 'projects.project', 'meetings.meeting'] as const;
export type NoteLinkTarget = (typeof NOTE_LINK_TARGETS)[number];
// The lists of the notes screen (notes.md §3.10).
export const NOTE_LIST_VIEWS = ['mine', 'shared', 'pinned', 'archived', 'trash'] as const;
export type NoteListView = (typeof NOTE_LIST_VIEWS)[number];

export const NOTE_TITLE_MAX = 200;
export const NOTE_BODY_MAX = 100_000;
export const NOTE_MAX_DEPTH = 5;
export const NOTE_TEMPLATE_NAME_MAX = 120;
export const NOTE_VERSION_RETENTION = 20;
export const NOTE_CLIP_SOURCE_URL_MAX = 2048;
export const NOTE_TAGS_MAX = 20;
export const NOTE_TAG_MAX = 40;
export const NOTEBOOK_NAME_MAX = 120;
export const NOTEBOOK_STACK_MAX = 80;
export const NOTEBOOKS_MAX = 200;
// Links one note keeps: each read of the note checks every link through its module (#1672).
export const NOTE_LINKS_MAX = 50;
// Isolated note attachments (#3561, docs/plan/notes-v2.md V2-5, owner decision A3): <= 25 MiB per file.
export const NOTE_ATTACHMENT_MAX_BYTES = 26_214_400;
export const NOTE_ATTACHMENTS_PER_NOTE_MAX = 50;
export const NOTE_ATTACHMENT_FILENAME_MAX = 255;
export const NOTE_ATTACHMENT_EXTRACTED_TEXT_MAX = 200_000;
export const NOTE_ATTACHMENT_EXTRACT_STATUSES = ['pending', 'done', 'skipped', 'failed'] as const;
export type NoteAttachmentExtractStatus = (typeof NOTE_ATTACHMENT_EXTRACT_STATUSES)[number];
export const NOTE_ATTACHMENT_INLINE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/mp4',
  'audio/webm',
] as const;
export type NoteAttachmentInlineType = (typeof NOTE_ATTACHMENT_INLINE_TYPES)[number];
// Days a deleted note stays in the trash, and a former member's private notes stay sealed (ADR-0037 §4).
export const NOTE_TRASH_DAYS = 30;
export const NOTE_MEMBER_PURGE_DAYS = 30;

const zTitle = z.string().trim().min(1).max(NOTE_TITLE_MAX);
const zBody = z.string().max(NOTE_BODY_MAX);
const zNotebookName = z.string().trim().min(1).max(NOTEBOOK_NAME_MAX);
const zNotebookStack = z.string().trim().min(1).max(NOTEBOOK_STACK_MAX);
// Lower case, trimmed, each once, at most NOTE_TAGS_MAX.
const zTags = z
  .array(z.string().trim().toLowerCase().min(1).max(NOTE_TAG_MAX))
  .max(NOTE_TAGS_MAX)
  .transform((tags) => [...new Set(tags)]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validates and normalizes an http/https source URL for extension clips, returning null for unsafe or invalid values. */
export function sanitizeClipSourceUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > NOTE_CLIP_SOURCE_URL_MAX) return null;
  if (hasControlChar(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.length === 0) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  return parsed.toString();
}

export const zClipSourceUrl = z
  .string()
  .trim()
  .min(1)
  .max(NOTE_CLIP_SOURCE_URL_MAX)
  .transform((raw, ctx) => {
    const safe = sanitizeClipSourceUrl(raw);
    if (!safe) {
      ctx.addIssue({ code: 'custom', message: 'sourceUrl must be a valid http or https URL' });
      return z.NEVER;
    }
    return safe;
  });

/** Builds a bounded Markdown body for an extension clip, safely escaping the validated source link. */
export function formatClippedNoteBody(body: string, sourceUrl: string | null): string {
  const cleanBody = body.replace(/\r\n?/g, '\n').replaceAll('\u0000', '').trim();
  if (sourceUrl === null) {
    return cleanBody.length > NOTE_BODY_MAX ? `${cleanBody.slice(0, NOTE_BODY_MAX - 3)}...` : cleanBody;
  }
  const safeLabel = sourceUrl.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
  const safeHref = sourceUrl.replace(/\(/g, '%28').replace(/\)/g, '%29');
  const sourceHeader = `[${safeLabel}](${safeHref})`;
  if (cleanBody === '') return sourceHeader.slice(0, NOTE_BODY_MAX);
  const prefix = `${sourceHeader}\n\n`;
  const maxRest = NOTE_BODY_MAX - prefix.length;
  if (maxRest <= 0) return sourceHeader.slice(0, NOTE_BODY_MAX);
  const bounded = cleanBody.length > maxRest ? `${cleanBody.slice(0, Math.max(0, maxRest - 3))}...` : cleanBody;
  return `${prefix}${bounded}`;
}

export const zNoteLinkTarget = z.strictObject({ targetType: z.enum(NOTE_LINK_TARGETS), targetId: zId });
export type NoteLinkTargetInput = z.infer<typeof zNoteLinkTarget>;

// Narrow create-only MCP AI draft note contract (#6826, #8181; scope `ludy.notes.draft_write`):
// - `marketing_month` (default): Uy creates one unpublished, AI-marked (`tainted: true`) draft note per `(org_id, reportMonth)`.
// - `sales_week`: Dy creates one unpublished, AI-marked (`tainted: true`) weekly sales draft note per `(org_id, weekStart)` after deterministic figure verification against `ludy_sales_week_summary`.
export const NOTE_MCP_COWORKERS = ['uy', 'dy'] as const;
export type NoteMcpCoworker = (typeof NOTE_MCP_COWORKERS)[number];
export const NOTE_MCP_DRAFT_KINDS = ['marketing_month', 'sales_week'] as const;
export type NoteMcpDraftKind = (typeof NOTE_MCP_DRAFT_KINDS)[number];
export const zReportMonth = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'reportMonth must be YYYY-MM')
  .describe('Calendar month covered by the marketing report (YYYY-MM).');

export function mcpMonthlyReportDedupeKey(reportMonth: string, coworker: NoteMcpCoworker = 'uy'): string {
  return `${coworker}:monthly_marketing_report:${reportMonth}`;
}

export function mcpSalesWeekNoteDedupeKey(weekStart: string, coworker: NoteMcpCoworker = 'dy'): string {
  return `${coworker}:sales_week:${weekStart}`;
}

export const zMcpNoteDraftCreate = z
  .strictObject({
    kind: z
      .enum(NOTE_MCP_DRAFT_KINDS)
      .default('marketing_month')
      .describe("Kind of AI draft note: 'marketing_month' (Uy's monthly marketing report, requires reportMonth) or 'sales_week' (Dy's weekly sales note, requires weekStart). Defaults to 'marketing_month'."),
    reportMonth: zReportMonth.optional(),
    weekStart: zSalesWeekStart
      .optional()
      .describe('Monday (YYYY-MM-DD, Vietnam calendar Asia/Ho_Chi_Minh) of the sales week when kind is sales_week.'),
    title: zTitle.describe('Title of the draft note (1 to 200 characters).'),
    body: zBody.describe(
      'Markdown body of the draft note. For marketing_month, unmatched figures are flagged visibly on the draft for human review. For sales_week, every number is checked against ludy_sales_week_summary and any mismatch is refused naming the field.',
    ),
    tags: zTags.optional().describe('Optional lowercase tags (at most 20).'),
    coworker: z
      .enum(NOTE_MCP_COWORKERS)
      .optional()
      .describe("AI coworker attribution: 'uy' for marketing_month (default), 'dy' for sales_week (default)."),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'sales_week') {
      if (v.weekStart === undefined) {
        ctx.addIssue({ code: 'custom', path: ['weekStart'], message: 'weekStart is required when kind is sales_week' });
      }
      if (v.reportMonth !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['reportMonth'], message: 'reportMonth is not allowed when kind is sales_week' });
      }
      if (v.coworker !== undefined && v.coworker !== 'dy') {
        ctx.addIssue({ code: 'custom', path: ['coworker'], message: "coworker must be 'dy' when kind is sales_week" });
      }
      return;
    }
    if (v.reportMonth === undefined) {
      ctx.addIssue({ code: 'custom', path: ['reportMonth'], message: 'reportMonth is required when kind is marketing_month' });
    }
    if (v.weekStart !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['weekStart'], message: 'weekStart is not allowed when kind is marketing_month' });
    }
    if (v.coworker !== undefined && v.coworker !== 'uy') {
      ctx.addIssue({ code: 'custom', path: ['coworker'], message: "coworker must be 'uy' when kind is marketing_month" });
    }
  });
export type McpNoteDraftCreateInput = z.input<typeof zMcpNoteDraftCreate>;

export const zMcpNoteDraftCreated = z.object({
  noteId: z.string().nullable(),
  revision: z.number().int().nullable(),
  created: z.boolean(),
  kind: z.enum(NOTE_MCP_DRAFT_KINDS),
  reportMonth: zReportMonth.optional(),
  weekStart: zSalesWeekStart.optional(),
  dedupeKey: z.string(),
});
export type McpNoteDraftCreated = z.infer<typeof zMcpNoteDraftCreated>;

// Notebooks and 2-level stacks (#3559, notes-v2.md V2-4 / E1): private to their author or shared with the org.
export const zNotebookCreate = z.strictObject({
  name: zNotebookName,
  stackName: zNotebookStack.nullable().default(null),
  visibility: z.enum(NOTE_VISIBILITIES).default('private'),
  pinned: z.boolean().default(false),
});
export type NotebookCreateInput = z.input<typeof zNotebookCreate>;

export const zNotebookReorder = z.strictObject({
  place: z.enum(['before', 'after']),
  anchorId: zId,
});
export type NotebookReorderInput = z.input<typeof zNotebookReorder>;

export const zNotebookUpdate = z
  .strictObject({
    notebookId: zId,
    revision: z.number().int().positive(),
    name: zNotebookName.optional(),
    stackName: zNotebookStack.nullable().optional(),
    visibility: z.enum(NOTE_VISIBILITIES).optional(),
    pinned: z.boolean().optional(),
    reorder: zNotebookReorder.optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.stackName !== undefined ||
      v.visibility !== undefined ||
      v.pinned !== undefined ||
      v.reorder !== undefined,
    { message: 'At least one notebook change is required' },
  )
  .refine((v) => !v.reorder || v.reorder.anchorId !== v.notebookId, {
    message: 'A notebook is not moved next to itself',
    path: ['reorder', 'anchorId'],
  });
export type NotebookUpdateInput = z.input<typeof zNotebookUpdate>;

export const zNotebookRef = z.strictObject({ notebookId: zId });
export const zNotebookWritten = z.object({ notebookId: z.string(), revision: z.number().int() });
export type NotebookWritten = z.infer<typeof zNotebookWritten>;
export const zNotebookDeleted = z.object({ notebookId: z.string() });
export type NotebookDeleted = z.infer<typeof zNotebookDeleted>;

export const zNotebookView = z.object({
  id: z.string(),
  authorUserId: z.string(),
  mine: z.boolean(),
  editable: z.boolean(),
  visibility: z.enum(NOTE_VISIBILITIES),
  name: z.string(),
  stackName: z.string().nullable(),
  pinned: z.boolean(),
  sortKey: z.string(),
  noteCount: z.number().int().nonnegative(),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NotebookSummary = z.infer<typeof zNotebookView>;

export const zNotebooksResponse = z.object({
  notebooks: z.array(zNotebookView),
  allCount: z.number().int().nonnegative(),
  unfiledCount: z.number().int().nonnegative(),
});
export type NotebooksResponse = z.infer<typeof zNotebooksResponse>;

export const zNoteBacklinksInput = z.strictObject({
  noteId: zId,
  limit: z.number().int().min(1).max(100).default(50),
});
export type NoteBacklinksInput = z.input<typeof zNoteBacklinksInput>;

export const zNoteOutgoingLinksInput = z.strictObject({
  noteId: zId,
  limit: z.number().int().min(1).max(100).default(50),
});
export type NoteOutgoingLinksInput = z.input<typeof zNoteOutgoingLinksInput>;

export const zSopReviewDate = z.iso.date();
export const zSopSignoffNote = z
  .string()
  .max(NOTE_SOP_SIGNOFF_NOTE_MAX * 2)
  .refine((raw) => !raw.includes('\u0000'), { message: 'signoffNote must not contain NUL bytes' })
  .transform((raw) => raw.trim())
  .refine((trimmed) => trimmed.length <= NOTE_SOP_SIGNOFF_NOTE_MAX, {
    message: `signoffNote must be at most ${NOTE_SOP_SIGNOFF_NOTE_MAX} characters`,
  })
  .transform((trimmed) => (trimmed.length === 0 ? null : trimmed));

// A new note: private unless the caller shares it (a panel on a record shares by default, notes.md decision N-7),
// optionally filed in a notebook, marked as an SOP, and linked to one record at once.
const zNoteCreateFields = z.strictObject({
  title: zTitle,
  body: zBody.default(''),
  tags: zTags.default([]),
  visibility: z.enum(NOTE_VISIBILITIES).default('private'),
  editableByOrg: z.boolean().optional(),
  parentNoteId: zId.nullable().optional(),
  notebookId: zId.nullable().optional(),
  docKind: z.enum(NOTE_DOC_KINDS).optional(),
  sopStatus: z.enum(NOTE_SOP_STATUSES).nullable().optional(),
  reviewDueOn: zSopReviewDate.nullable().optional(),
  tainted: z.boolean().optional(),
  link: zNoteLinkTarget.optional(),
});

function checkNoteCreateSop(
  v: { docKind?: NoteDocKind | undefined; sopStatus?: NoteSopStatus | null | undefined; reviewDueOn?: string | null | undefined },
  ctx: z.RefinementCtx,
): void {
  const kind = v.docKind ?? 'note';
  if (kind === 'note') {
    if (v.sopStatus !== undefined && v.sopStatus !== null) {
      ctx.addIssue({ code: 'custom', path: ['sopStatus'], message: 'sopStatus is only allowed when docKind is sop' });
    }
    if (v.reviewDueOn !== undefined && v.reviewDueOn !== null) {
      ctx.addIssue({ code: 'custom', path: ['reviewDueOn'], message: 'reviewDueOn is only allowed when docKind is sop' });
    }
  }
}

export const zNoteCreate = zNoteCreateFields.superRefine(checkNoteCreateSop);
export const zNoteCreateCall = zNoteCreateFields.extend({ idempotencyKey: zId.optional() }).superRefine(checkNoteCreateSop);
export type NoteCreateInput = z.input<typeof zNoteCreate>;

export const zNoteSetSopStatus = z
  .strictObject({
    noteId: zId,
    expectedRevision: z.number().int().positive(),
    docKind: z.enum(NOTE_DOC_KINDS),
    sopStatus: z.enum(NOTE_SOP_STATUSES).nullable().optional(),
    reviewDueOn: zSopReviewDate.nullable().optional(),
    signoffNote: zSopSignoffNote.nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.docKind === 'note') {
      if (v.sopStatus !== undefined && v.sopStatus !== null) {
        ctx.addIssue({ code: 'custom', path: ['sopStatus'], message: 'sopStatus must be null when docKind is note' });
      }
      if (v.reviewDueOn !== undefined && v.reviewDueOn !== null) {
        ctx.addIssue({ code: 'custom', path: ['reviewDueOn'], message: 'reviewDueOn must be null when docKind is note' });
      }
      if (v.signoffNote !== undefined && v.signoffNote !== null) {
        ctx.addIssue({ code: 'custom', path: ['signoffNote'], message: 'signoffNote must be null when docKind is note' });
      }
    } else {
      if (v.sopStatus === null) {
        ctx.addIssue({ code: 'custom', path: ['sopStatus'], message: 'sopStatus cannot be null when docKind is sop' });
      }
      if (v.signoffNote !== undefined && v.signoffNote !== null && v.sopStatus !== 'active') {
        ctx.addIssue({
          code: 'custom',
          path: ['signoffNote'],
          message: 'signoffNote is only allowed when activating/verifying an SOP',
        });
      }
    }
  });
export type NoteSetSopStatusInput = z.input<typeof zNoteSetSopStatus>;
// Extension Quick Capture / Web Clipper (#3560): always stored private and tainted on the server.
export const zNoteClip = z.strictObject({
  title: zTitle,
  body: zBody.default(''),
  tags: zTags.default([]),
  sourceUrl: zClipSourceUrl.nullable().optional(),
});
export type NoteClipInput = z.input<typeof zNoteClip>;
// The author's (or Wiki collaborator's) edit of the text, notebook, Wiki toggle, or parent page against the revision read (NOTE_REVISION_CONFLICT when it moved on).
export const zNoteUpdate = z
  .strictObject({
    noteId: zId,
    revision: z.number().int().positive(),
    title: zTitle.optional(),
    body: zBody.optional(),
    tags: zTags.optional(),
    notebookId: zId.nullable().optional(),
    editableByOrg: z.boolean().optional(),
    parentNoteId: zId.nullable().optional(),
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.body !== undefined ||
      v.tags !== undefined ||
      v.notebookId !== undefined ||
      v.editableByOrg !== undefined ||
      v.parentNoteId !== undefined,
    { message: 'At least one note field is required' },
  );
export type NoteUpdateInput = z.input<typeof zNoteUpdate>;
export const zNoteSetVisibility = z.strictObject({ noteId: zId, visibility: z.enum(NOTE_VISIBILITIES) });
export const zNoteRef = z.strictObject({ noteId: zId });
export const zNoteFromMeetingSummary = z
  .strictObject({
    meetingId: zId,
    title: zTitle.optional(),
    notebookId: zId.nullable().optional(),
    includeHeldAt: z.boolean().optional(),
    asSop: z.boolean().optional(),
    reviewDueOn: zSopReviewDate.nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.reviewDueOn !== undefined && v.reviewDueOn !== null && v.asSop !== true) {
      ctx.addIssue({ code: 'custom', path: ['reviewDueOn'], message: 'reviewDueOn requires asSop to be true' });
    }
  });
export type NoteFromMeetingSummaryInput = z.input<typeof zNoteFromMeetingSummary>;
export const zNoteRefreshFromMeetingSummary = z.strictObject({ noteId: zId });
export type NoteRefreshFromMeetingSummaryInput = z.input<typeof zNoteRefreshFromMeetingSummary>;

function formatMeetingHeldAt(heldAt: string | Date | null | undefined, locale: 'vi' | 'en'): string {
  if (heldAt == null) return '';
  const date = heldAt instanceof Date ? heldAt : new Date(heldAt);
  if (Number.isNaN(date.getTime())) {
    const raw = typeof heldAt === 'string' ? heldAt.trim() : '';
    if (raw === '') return '';
    return locale === 'en' ? `_Meeting time: ${raw}_` : `_Thời gian họp: ${raw}_`;
  }
  const parts = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
    timeZone: DEFAULT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const formatted = `${part('day')}/${part('month')}/${part('year')} ${part('hour')}:${part('minute')}`;
  return locale === 'en' ? `_Meeting time: ${formatted}_` : `_Thời gian họp: ${formatted}_`;
}

function formatChapterTimestamp(startMs: number | null | undefined): string {
  if (startMs == null || !Number.isFinite(startMs) || startMs < 0) return '';
  const totalSeconds = Math.floor(startMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Formats a meeting's summary, decisions, held time, action items, and optional chapters into a bounded Markdown note body and title, returning null when all content sections are empty. */
export function formatMeetingSummaryNote(input: {
  meetingTitle: string;
  summary: string;
  decisions: readonly string[];
  overrideTitle?: string | undefined;
  heldAt?: string | Date | null | undefined;
  actionItems?:
    | ReadonlyArray<{
        title: string;
        dueOn?: string | null | undefined;
        ownerName?: string | null | undefined;
      }>
    | undefined;
  chapters?:
    | ReadonlyArray<{
        title: string;
        startMs?: number | null | undefined;
      }>
    | undefined;
  locale?: 'vi' | 'en' | undefined;
}): { title: string; body: string } | null {
  const locale = input.locale ?? 'vi';
  const summaryText = input.summary.trim();
  const decisions = input.decisions.map((d) => d.trim()).filter(Boolean);
  const actionItems = (input.actionItems ?? [])
    .map((item) => ({
      title: item.title.trim(),
      dueOn: item.dueOn?.trim() || null,
      ownerName: item.ownerName?.trim() || null,
    }))
    .filter((item) => item.title !== '');
  const chapters = (input.chapters ?? [])
    .map((chapter) => ({
      title: chapter.title.trim(),
      startMs: chapter.startMs ?? null,
    }))
    .filter((chapter) => chapter.title !== '');
  if (summaryText === '' && decisions.length === 0 && actionItems.length === 0 && chapters.length === 0) return null;
  const heldAtLine = formatMeetingHeldAt(input.heldAt, locale);
  const decisionsHeading = locale === 'en' ? '## Decisions' : '## Quyết định';
  const decisionsText = decisions.length > 0 ? `${decisionsHeading}\n${decisions.map((d) => `- ${d}`).join('\n')}` : '';
  const actionItemsHeading = locale === 'en' ? '## Action items' : '## Công việc cần làm';
  const actionItemsText =
    actionItems.length > 0
      ? `${actionItemsHeading}\n${actionItems
          .map((item) => {
            const meta = [item.ownerName, item.dueOn].filter((v): v is string => Boolean(v));
            return meta.length > 0 ? `- [ ] ${item.title} (${meta.join(', ')})` : `- [ ] ${item.title}`;
          })
          .join('\n')}`
      : '';
  const chaptersHeading = locale === 'en' ? '## Chapters' : '## Mục lục cuộc họp';
  const chaptersText =
    chapters.length > 0
      ? `${chaptersHeading}\n${chapters
          .map((chapter) => {
            const ts = formatChapterTimestamp(chapter.startMs);
            return ts ? `- ${ts} ${chapter.title}` : `- ${chapter.title}`;
          })
          .join('\n')}`
      : '';
  const body = [heldAtLine, summaryText, decisionsText, actionItemsText, chaptersText].filter(Boolean).join('\n\n').slice(0, NOTE_BODY_MAX);
  const title = (input.overrideTitle?.trim() || input.meetingTitle.trim() || 'Tóm tắt cuộc họp').slice(0, NOTE_TITLE_MAX);
  return { title, body };
}

export const TODO_STATUSES = ['open', 'done', 'handed_over', 'cancelled'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];
const zDay = z.iso.date();
// A time of day, 24-hour HH:mm, on the due day in the to-do's time zone.
const TODO_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const zTime = z.string().regex(TODO_TIME_RE);

export const zNoteMeetingHandoffActionItemTodo = z.object({
  actionItemId: z.string(),
  todoId: z.string(),
  revision: z.number().int().positive().optional(),
  status: z.enum(TODO_STATUSES).optional(),
  dueOn: zDay.nullable().optional(),
  dueTime: zTime.nullable().optional(),
  durationMinutes: z.number().int().positive().nullable().optional(),
  timeZone: zTimeZone.optional(),
  calendarEventId: z.string().nullable().optional(),
});
export type NoteMeetingHandoffActionItemTodo = z.infer<typeof zNoteMeetingHandoffActionItemTodo>;

export const zNoteMeetingHandoffStateInput = z.strictObject({ meetingId: zId });
export type NoteMeetingHandoffStateInput = z.input<typeof zNoteMeetingHandoffStateInput>;
export const zNoteMeetingHandoffState = z.object({
  summaryNoteId: z.string().nullable(),
  summaryNoteRevision: z.number().int().positive().nullable().optional(),
  summaryNoteDocKind: z.enum(NOTE_DOC_KINDS).nullable().optional(),
  summaryNoteSopStatus: z.enum(NOTE_SOP_STATUSES).nullable().optional(),
  summaryNoteReviewDueOn: zSopReviewDate.nullable().optional(),
  actionItemTodos: z.array(zNoteMeetingHandoffActionItemTodo),
});
export type NoteMeetingHandoffState = z.infer<typeof zNoteMeetingHandoffState>;
export const zNoteLinkAdd = z.strictObject({ noteId: zId, targetType: z.enum(NOTE_LINK_TARGETS), targetId: zId });
export const zNoteLinkRemove = z.strictObject({ linkId: zId });
export const zNoteList = z.strictObject({
  view: z.enum(NOTE_LIST_VIEWS),
  notebookId: z.union([zId, z.literal('unfiled')]).optional(),
  stackName: zNotebookStack.optional(),
  tag: z.string().trim().toLowerCase().min(1).max(NOTE_TAG_MAX).optional(),
  target: zNoteLinkTarget.optional(),
  docKind: z.enum(NOTE_DOC_KINDS).optional(),
  sopStatus: z.enum(NOTE_SOP_STATUS_FILTERS).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type NoteListInput = z.input<typeof zNoteList>;
export const zNoteSearch = z.strictObject({ q: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(50).default(20) });

// What a command returns: ids and the new revision, never text (idempotency rows keep results, notes.md §3.5).
export const zNoteWritten = z.object({ noteId: z.string(), revision: z.number().int() });
export type NoteWritten = z.infer<typeof zNoteWritten>;
export const zNoteLinkWritten = z.object({ noteId: z.string(), linkId: z.string() });

// A note in a list: its title and tags, not its body. `mine`: the caller wrote it.
export const zNoteSummary = z.object({
  id: z.string(),
  authorUserId: z.string(),
  mine: z.boolean(),
  notebookId: z.string().nullable().optional(),
  sourceMeetingId: z.string().nullable().optional(),
  sourceKind: z.enum(['summary', 'procedure']).nullable().optional(),
  visibility: z.enum(NOTE_VISIBILITIES),
  editableByOrg: z.boolean().optional(),
  parentNoteId: z.string().nullable().optional(),
  lastEditedBy: z.string().nullable().optional(),
  lastEditedByName: z.string().nullable().optional(),
  docKind: z.enum(NOTE_DOC_KINDS).optional(),
  sopStatus: z.enum(NOTE_SOP_STATUSES).nullable().optional(),
  reviewDueOn: z.string().nullable().optional(),
  verifiedBy: z.string().nullable().optional(),
  verifiedByName: z.string().nullable().optional(),
  verifiedAt: z.string().nullable().optional(),
  verifiedRevision: z.number().int().positive().nullable().optional(),
  verifiedContentSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  verifiedSignoffNote: z.string().max(NOTE_SOP_SIGNOFF_NOTE_MAX).nullable().optional(),
  reviewOverdue: z.boolean().optional(),
  title: z.string(),
  tags: z.array(z.string()),
  pinned: z.boolean(),
  tainted: z.boolean(),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
});
export type NoteSummary = z.infer<typeof zNoteSummary>;

// available: the reader can open the record now, checked in their context through its module's own query (its row
// policies, role and legal entities apply); false when they cannot, or its module is off ("Bản ghi không mở được").
export const zNoteLinkView = z.object({ id: z.string(), targetType: z.enum(NOTE_LINK_TARGETS), targetId: z.string(), createdAt: z.string(), available: z.boolean() });
export type NoteLink = z.infer<typeof zNoteLinkView>;

export const zNoteAttachment = z.object({
  id: z.string(),
  noteId: z.string(),
  authorUserId: z.string(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int(),
  sha256: z.string(),
  extractStatus: z.enum(NOTE_ATTACHMENT_EXTRACT_STATUSES),
  createdAt: z.string(),
});
export type NoteAttachment = z.infer<typeof zNoteAttachment>;

export const zNoteAttachmentRef = z.strictObject({ attachmentId: zId });
export type NoteAttachmentRefInput = z.input<typeof zNoteAttachmentRef>;

export const zNoteAttachmentCreate = z.strictObject({
  attachmentId: zId,
  noteId: zId,
  filename: z.string().trim().min(1).max(NOTE_ATTACHMENT_FILENAME_MAX),
  contentType: z.string().trim().min(1).max(128),
  sizeBytes: z.number().int().min(1).max(NOTE_ATTACHMENT_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().min(1).max(128),
  extractStatus: z.enum(['pending', 'skipped']),
  storageReservationId: zId.optional(),
});
export type NoteAttachmentCreateInput = z.input<typeof zNoteAttachmentCreate>;

export const zNoteAttachmentCreated = z.object({
  attachmentId: z.string(),
  noteId: z.string(),
  extractStatus: z.enum(NOTE_ATTACHMENT_EXTRACT_STATUSES),
  createdAt: z.string(),
});
export type NoteAttachmentCreated = z.infer<typeof zNoteAttachmentCreated>;

export const zNoteAttachmentDeleted = z.object({
  noteId: z.string(),
  attachmentId: z.string(),
});
export type NoteAttachmentDeleted = z.infer<typeof zNoteAttachmentDeleted>;

export const zNote = zNoteSummary.extend({
  body: z.string(),
  links: z.array(zNoteLinkView),
  attachments: z.array(zNoteAttachment).optional(),
});
export type Note = z.infer<typeof zNote>;

// How many private notes a member has, for an owner or admin before removing them (ADR-0037 §4). No text.
export const zNotePrivateCount = z.object({ userId: z.string(), notes: z.number().int() });
export type NotePrivateCount = z.infer<typeof zNotePrivateCount>;

// Quick note templates and rolling 20-snapshot version history (#3562, Notes v2 E3).
const zTemplateName = z.string().trim().min(1).max(NOTE_TEMPLATE_NAME_MAX);
const zTemplateTitle = z.string().trim().max(NOTE_TITLE_MAX);

export const zNoteTemplateCreate = z.strictObject({
  name: zTemplateName,
  title: zTemplateTitle.default(''),
  body: zBody.default(''),
  tags: zTags.default([]),
  visibility: z.enum(NOTE_VISIBILITIES).default('private'),
});
export type NoteTemplateCreateInput = z.input<typeof zNoteTemplateCreate>;

export const zNoteTemplateUpdate = z.strictObject({
  templateId: zId,
  revision: z.number().int().positive(),
  name: zTemplateName,
  title: zTemplateTitle,
  body: zBody,
  tags: zTags,
  visibility: z.enum(NOTE_VISIBILITIES),
});
export type NoteTemplateUpdateInput = z.input<typeof zNoteTemplateUpdate>;

export const zNoteTemplateRef = z.strictObject({ templateId: zId });
export type NoteTemplateRefInput = z.input<typeof zNoteTemplateRef>;

export const zNoteTemplateWritten = z.object({ templateId: z.string(), revision: z.number().int() });
export type NoteTemplateWritten = z.infer<typeof zNoteTemplateWritten>;

export const zNoteTemplateDeleted = z.object({ templateId: z.string() });
export type NoteTemplateDeleted = z.infer<typeof zNoteTemplateDeleted>;

export const zNoteTemplate = z.object({
  id: z.string(),
  authorUserId: z.string(),
  mine: z.boolean(),
  visibility: z.enum(NOTE_VISIBILITIES),
  name: z.string(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NoteTemplate = z.infer<typeof zNoteTemplate>;

// Built-in read-only Vietnamese & English SME SOP starter templates (#8533, Wave 18A Slice 2; expanded to 9 SOPs in Wave 26 Slice 1 #9587).
export const BUILTIN_NOTE_SOP_TEMPLATE_KEYS = [
  'sop-standard',
  'handover-checklist',
  'decision-record',
  'team-policy',
  'employee-onboarding',
  'weekly-team-meeting',
  'contract-signing-handover',
  'incident-complaint-handling',
  'expense-advance-approval',
] as const;
export type BuiltinNoteSopTemplateKey = (typeof BUILTIN_NOTE_SOP_TEMPLATE_KEYS)[number];
export const zBuiltinNoteSopTemplateKey = z.enum(BUILTIN_NOTE_SOP_TEMPLATE_KEYS);

export const NOTE_SOP_TEMPLATE_CATEGORIES = ['operations', 'hr', 'sales', 'finance'] as const;
export type NoteSopTemplateCategory = (typeof NOTE_SOP_TEMPLATE_CATEGORIES)[number];
export const zNoteSopTemplateCategory = z.enum(NOTE_SOP_TEMPLATE_CATEGORIES);

export const zNoteStarterTemplate = z.object({
  key: zBuiltinNoteSopTemplateKey,
  category: zNoteSopTemplateCategory,
  docKind: z.literal('sop'),
  defaultReviewCycleDays: z.number().int().positive(),
  name: z.string(),
  description: z.string(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  defaultVisibility: z.enum(NOTE_VISIBILITIES),
  editableByOrg: z.boolean(),
  readOnly: z.literal(true),
});
export type NoteStarterTemplate = z.infer<typeof zNoteStarterTemplate>;

export const zNoteStarterTemplatesInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
});
export type NoteStarterTemplatesInput = z.input<typeof zNoteStarterTemplatesInput>;

export const zNoteStarterTemplatesResult = z.object({
  templates: z.array(zNoteStarterTemplate),
});
export type NoteStarterTemplatesResult = z.infer<typeof zNoteStarterTemplatesResult>;

// Idempotent 1-click starter SME SOP Hub installer (Wave 26 Slice 1, #9587, Refs #9586).
export const zNoteInstallSopPack = z.strictObject({
  keys: z
    .array(zBuiltinNoteSopTemplateKey)
    .min(1)
    .max(BUILTIN_NOTE_SOP_TEMPLATE_KEYS.length)
    .transform((keys) => [...new Set(keys)])
    .optional(),
  language: z.enum(['vi', 'en']).default('vi'),
  notebookName: zNotebookName.optional(),
});
export type NoteInstallSopPackInput = z.input<typeof zNoteInstallSopPack>;

export const zNoteInstallSopPackResult = z.object({
  notebookId: z.string(),
  createdIds: z.array(z.string()),
  skippedKeys: z.array(zBuiltinNoteSopTemplateKey),
});
export type NoteInstallSopPackResult = z.infer<typeof zNoteInstallSopPackResult>;

export const zNoteVersion = z.object({
  id: z.string(),
  noteId: z.string(),
  authorUserId: z.string(),
  authorName: z.string().nullable().optional(),
  revision: z.number().int(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  tainted: z.boolean(),
  createdAt: z.string(),
});
export type NoteVersion = z.infer<typeof zNoteVersion>;

export const zNoteRestoreVersion = z.strictObject({
  noteId: zId,
  revision: z.number().int().positive(),
  versionId: zId,
});
export type NoteRestoreVersionInput = z.input<typeof zNoteRestoreVersion>;

// ---------------------------------------------------------------------------
// Personal to-dos (#1673, notes.md §3.2, §3.8 and step N4): a member's own list, always private (ADR-0037). A to-do
// has a due day and, optionally, a time on that day, both in the to-do's own time zone (the member's browser's when
// it was written), so "today" is the day of that zone.
// ---------------------------------------------------------------------------

// The lists of the to-do screen: what is left to do, what is done, and the trash.
export const TODO_LIST_VIEWS = ['open', 'done', 'trash'] as const;
export type TodoListView = (typeof TODO_LIST_VIEWS)[number];
// The groups of My work (notes.md §3.10), by the due day in the to-do's time zone: before today, today, the next 7
// days, later, and no day.
export const TODO_DUE_GROUPS = ['overdue', 'today', 'next7', 'later', 'none'] as const;
export type TodoDueGroup = (typeof TODO_DUE_GROUPS)[number];

// A task title's and description's limits, so a hand-over (N5) never truncates.
export const TODO_TITLE_MAX = 300;
export const TODO_DETAILS_MAX = 10_000;
export const TODO_STEPS_MAX = 50;
export const TODO_STEP_MAX = 300;
export const TODO_DURATION_MIN = 15;
export const TODO_DURATION_MAX = 480;
export const TODO_DURATION_PRESETS = [15, 30, 60, 120] as const;
export const zTodoDurationMinutes = z.number().int().min(TODO_DURATION_MIN).max(TODO_DURATION_MAX);
export const TODO_PRIORITIES = [1, 2, 3, 4] as const;
export type TodoPriority = (typeof TODO_PRIORITIES)[number];
export const zTodoPriority = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);

export const TODO_LIST_NAME_MAX = 120;
export const TODO_LIST_SECTIONS_MAX = 50;
export const TODO_LIST_SECTION_NAME_MAX = 100;
export const TODO_LIST_SECTION_ID_MAX = 64;
export const TODO_LISTS_MAX = 100;
export const TODO_LIST_COLORS = ['slate', 'blue', 'emerald', 'amber', 'rose', 'violet'] as const;
export type TodoListColor = (typeof TODO_LIST_COLORS)[number];
export const TODO_LIST_SORTS = ['manual', 'priority'] as const;
export type TodoListSort = (typeof TODO_LIST_SORTS)[number];

export const zTodoSectionId = z
  .string()
  .trim()
  .min(1)
  .max(TODO_LIST_SECTION_ID_MAX)
  .regex(/^[0-9A-Za-z_-]+$/);

export const zTodoListSectionInput = z.strictObject({
  id: zTodoSectionId.optional(),
  name: z.string().trim().min(1).max(TODO_LIST_SECTION_NAME_MAX),
});
export type TodoListSectionInput = z.input<typeof zTodoListSectionInput>;

export const zTodoListSection = z.strictObject({
  id: zTodoSectionId,
  name: z.string().trim().min(1).max(TODO_LIST_SECTION_NAME_MAX),
});
export type TodoListSection = z.infer<typeof zTodoListSection>;

const uniqueSectionIds = (sections: ReadonlyArray<{ id?: string | undefined }>) => {
  const ids = sections.map((s) => s.id).filter((id): id is string => id !== undefined);
  return new Set(ids).size === ids.length;
};
const UNIQUE_SECTION_IDS = { message: 'Section ids must be unique', path: ['sections'] };

const zTodoListSectionsInput = z.array(zTodoListSectionInput).max(TODO_LIST_SECTIONS_MAX).refine(uniqueSectionIds, UNIQUE_SECTION_IDS);

export const zTodoListCreate = z.strictObject({
  name: z.string().trim().min(1).max(TODO_LIST_NAME_MAX),
  color: z.enum(TODO_LIST_COLORS).nullable().default(null),
  sections: zTodoListSectionsInput.default([]),
});
export type TodoListCreateInput = z.input<typeof zTodoListCreate>;

export const zTodoListUpdate = z.strictObject({
  listId: zId,
  revision: z.number().int().positive(),
  name: z.string().trim().min(1).max(TODO_LIST_NAME_MAX),
  color: z.enum(TODO_LIST_COLORS).nullable(),
  sections: zTodoListSectionsInput,
});
export type TodoListUpdateInput = z.input<typeof zTodoListUpdate>;

export const zTodoListRef = z.strictObject({ listId: zId });
export const zTodoListWritten = z.object({ listId: z.string(), revision: z.number().int() });
export type TodoListWritten = z.infer<typeof zTodoListWritten>;

export const zTodoListView = z.object({
  id: z.string(),
  name: z.string(),
  color: z.enum(TODO_LIST_COLORS).nullable(),
  sections: z.array(zTodoListSection),
  sortKey: z.string(),
  openCount: z.number().int(),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TodoListSummary = z.infer<typeof zTodoListView>;

export const zTodoListsResponse = z.object({
  lists: z.array(zTodoListView),
  inboxCount: z.number().int(),
});
export type TodoListsResponse = z.infer<typeof zTodoListsResponse>;

// Author-only saved smart filters on My Work (#8350, Refs #8339; ADR-0037).
export const TODO_FILTER_COLORS = ['slate', 'blue', 'emerald', 'amber', 'rose', 'violet'] as const;
export type TodoFilterColor = (typeof TODO_FILTER_COLORS)[number];
export const TODO_FILTER_PRIORITIES = ['p1', 'p2', 'p3', 'p4'] as const;
export type TodoFilterPriority = (typeof TODO_FILTER_PRIORITIES)[number];
export const TODO_FILTER_DUE_BUCKETS = ['overdue', 'today', 'next7', 'no_date', 'all'] as const;
export type TodoFilterDueBucket = (typeof TODO_FILTER_DUE_BUCKETS)[number];
export const TODO_FILTER_SCOPES = ['all', 'personal', 'team'] as const;
export type TodoFilterScope = (typeof TODO_FILTER_SCOPES)[number];
export const TODO_FILTER_NAME_MAX = 80;
export const TODO_FILTER_ICON_MAX = 32;
const TODO_FILTER_ICON_RE = /^[a-z][a-z-]{0,31}$/;
export const TODO_FILTER_QUERY_MAX = 200;
export const TODO_FILTER_TAGS_MAX = 20;
export const TODO_FILTERS_MAX = 50;

const zTodoFilterTag = z
  .string()
  .trim()
  .min(1)
  .max(NOTE_TAG_MAX)
  .transform((t) => t.toLowerCase());

export const zTodoFilterCriteria = z.strictObject({
  priorities: z.array(z.enum(TODO_FILTER_PRIORITIES)).max(4).optional(),
  tags: z.array(zTodoFilterTag).max(TODO_FILTER_TAGS_MAX).optional(),
  listId: z.union([zId, z.literal('inbox')]).nullable().optional(),
  projectId: z.union([zId, z.literal('none')]).nullable().optional(),
  dueBucket: z.enum(TODO_FILTER_DUE_BUCKETS).optional(),
  query: z.string().trim().max(TODO_FILTER_QUERY_MAX).optional(),
  scope: z.enum(TODO_FILTER_SCOPES).optional(),
});
export type TodoFilterCriteria = z.infer<typeof zTodoFilterCriteria>;
export type TodoFilterCriteriaInput = z.input<typeof zTodoFilterCriteria>;

export const zTodoFilterCreate = z.strictObject({
  name: z.string().trim().min(1).max(TODO_FILTER_NAME_MAX),
  icon: z.string().trim().min(1).max(TODO_FILTER_ICON_MAX).regex(TODO_FILTER_ICON_RE).nullable().default(null),
  color: z.enum(TODO_FILTER_COLORS).nullable().default(null),
  pinned: z.boolean().default(false),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  criteria: zTodoFilterCriteria.default({}),
});
export type TodoFilterCreateInput = z.input<typeof zTodoFilterCreate>;

export const zTodoFilterUpdate = z.strictObject({
  filterId: zId,
  revision: z.number().int().positive(),
  name: z.string().trim().min(1).max(TODO_FILTER_NAME_MAX),
  icon: z.string().trim().min(1).max(TODO_FILTER_ICON_MAX).regex(TODO_FILTER_ICON_RE).nullable(),
  color: z.enum(TODO_FILTER_COLORS).nullable(),
  pinned: z.boolean(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  criteria: zTodoFilterCriteria,
});
export type TodoFilterUpdateInput = z.input<typeof zTodoFilterUpdate>;

export const zTodoFilterRef = z.strictObject({ filterId: zId });
export const zTodoFilterWritten = z.object({ filterId: z.string(), revision: z.number().int() });
export type TodoFilterWritten = z.infer<typeof zTodoFilterWritten>;
export const zTodoFilterDeleted = z.object({ filterId: z.string(), deleted: z.literal(true) });
export type TodoFilterDeleted = z.infer<typeof zTodoFilterDeleted>;

export const zTodoFilterView = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  color: z.enum(TODO_FILTER_COLORS).nullable(),
  pinned: z.boolean(),
  sortOrder: z.number().int(),
  criteria: zTodoFilterCriteria,
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TodoFilterSummary = z.infer<typeof zTodoFilterView>;

export const zTodoFiltersResponse = z.object({
  filters: z.array(zTodoFilterView),
});
export type TodoFiltersResponse = z.infer<typeof zTodoFiltersResponse>;

const zTodoTagFilter = z
  .string()
  .trim()
  .min(1)
  .max(NOTE_TAG_MAX)
  .transform((t) => t.toLowerCase());

const sectionNeedsList = (v: { listId?: string | null; sectionId?: string | null }) => v.sectionId == null || v.listId != null;
const SECTION_NEEDS_LIST = { message: 'A section needs a list', path: ['sectionId'] };

export const TODO_RECURRENCE_FREQS = ['daily', 'weekly', 'monthly'] as const;
export type TodoRecurrenceFreq = (typeof TODO_RECURRENCE_FREQS)[number];
export const TODO_RECURRENCE_INTERVAL_MAX = 365;
export const TODO_RESCHEDULE_BATCH_MAX = 50;

export const zTodoRecurrence = z
  .strictObject({
    freq: z.enum(TODO_RECURRENCE_FREQS),
    interval: z.number().int().min(1).max(TODO_RECURRENCE_INTERVAL_MAX).default(1),
    byWeekday: z.number().int().min(0).max(6).nullable().optional(),
    byMonthDay: z
      .number()
      .int()
      .refine((v) => v === -1 || (v >= 1 && v <= 31), 'byMonthDay must be 1..31 or -1')
      .nullable()
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.freq !== 'weekly' && v.byWeekday !== undefined && v.byWeekday !== null) {
      ctx.addIssue({ code: 'custom', path: ['byWeekday'], message: 'byWeekday is only allowed for weekly recurrence' });
    }
    if (v.freq !== 'monthly' && v.byMonthDay !== undefined && v.byMonthDay !== null) {
      ctx.addIssue({ code: 'custom', path: ['byMonthDay'], message: 'byMonthDay is only allowed for monthly recurrence' });
    }
  });
export type TodoRecurrence = z.infer<typeof zTodoRecurrence>;
export type TodoRecurrenceInput = z.input<typeof zTodoRecurrence>;

const zTodoTitle = z.string().trim().min(1).max(TODO_TITLE_MAX);
const zTodoDetails = z.string().max(TODO_DETAILS_MAX);
export const zTodoStep = z.strictObject({ text: z.string().trim().min(1).max(TODO_STEP_MAX), done: z.boolean() });
export type TodoStep = z.infer<typeof zTodoStep>;
const zChecklist = z.array(zTodoStep).max(TODO_STEPS_MAX);
const dueTimeNeedsDay = (v: { dueOn: string | null; dueTime: string | null }) => v.dueTime === null || v.dueOn !== null;
const DUE_TIME_NEEDS_DAY = { message: 'A due time needs a due day', path: ['dueTime'] };

// The reminder (notes.md §3.8): 'auto' reminds at TODO_REMIND_TIME on the due day, or TODO_REMIND_BEFORE_MINUTES
// before a due time, and not at all without a due day or once that time has passed; 'off' never; { at } at that
// instant, which must be ahead.
export const TODO_REMIND_TIME = '08:00';
export const TODO_REMIND_BEFORE_MINUTES = 30;
export const zTodoReminder = z.union([z.enum(['auto', 'off']), z.strictObject({ at: z.iso.datetime({ offset: true }) })]);
export type TodoReminder = z.infer<typeof zTodoReminder>;

// A new to-do: the title, and optionally its details, steps, priority, tags, personal list/section, due day and time, and source note, in the caller's time zone.
const zTodoCreateFields = z.strictObject({
  title: zTodoTitle,
  details: zTodoDetails.default(''),
  checklist: zChecklist.default([]),
  priority: zTodoPriority.default(4),
  tags: zTags.default([]),
  listId: zId.nullable().default(null),
  sectionId: zTodoSectionId.nullable().default(null),
  dueOn: zDay.nullable().default(null),
  dueTime: zTime.nullable().default(null),
  deadlineDate: zDay.nullable().optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  reminder: zTodoReminder.default('auto'),
  recurrence: zTodoRecurrence.nullable().optional(),
  link: zNoteLinkTarget.optional(),
  sourceNoteId: zId.optional(),
});

export const zTodoCreate = zTodoCreateFields
  .refine(dueTimeNeedsDay, DUE_TIME_NEEDS_DAY)
  .refine(sectionNeedsList, SECTION_NEEDS_LIST);
export const zTodoCreateCall = zTodoCreateFields
  .extend({ idempotencyKey: zId.optional() })
  .refine(dueTimeNeedsDay, DUE_TIME_NEEDS_DAY)
  .refine(sectionNeedsList, SECTION_NEEDS_LIST);
export type TodoCreateInput = z.input<typeof zTodoCreate>;
// Extension Quick Capture to-do (#3560): always stored private to its owner and tainted on the server.
export const zTodoQuickCapture = z
  .strictObject({
    title: zTodoTitle,
    details: zTodoDetails.default(''),
    dueOn: zDay.nullable().default(null),
    dueTime: zTime.nullable().default(null),
    timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
    reminder: zTodoReminder.default('auto'),
    sourceUrl: zClipSourceUrl.nullable().optional(),
  })
  .refine(dueTimeNeedsDay, DUE_TIME_NEEDS_DAY);
export type TodoQuickCaptureInput = z.input<typeof zTodoQuickCapture>;

/** Builds bounded details for an extension quick-captured to-do, prepending a validated source URL if present. */
export function formatQuickCaptureDetails(details: string, sourceUrl: string | null): string {
  const clean = details.replace(/\r\n?/g, '\n').replaceAll('\u0000', '').trim();
  if (sourceUrl === null) return clean.slice(0, TODO_DETAILS_MAX);
  if (clean === '') return sourceUrl.slice(0, TODO_DETAILS_MAX);
  const prefix = `${sourceUrl}\n\n`;
  const maxRest = TODO_DETAILS_MAX - prefix.length;
  if (maxRest <= 0) return sourceUrl.slice(0, TODO_DETAILS_MAX);
  const bounded = clean.length > maxRest ? `${clean.slice(0, Math.max(0, maxRest - 3))}...` : clean;
  return `${prefix}${bounded}`;
}
// The owner's edit, against the revision they read (TODO_REVISION_CONFLICT when it moved on). Without `reminder` the
// reminder stays as it was, unless it was the automatic one, or there was none for want of a due day, and the due day
// or time moved: it then follows them.
export const zTodoUpdate = z
  .strictObject({
    todoId: zId,
    revision: z.number().int().positive(),
    title: zTodoTitle,
    details: zTodoDetails,
    checklist: zChecklist,
    priority: zTodoPriority.optional(),
    tags: zTags.optional(),
    listId: zId.nullable().optional(),
    sectionId: zTodoSectionId.nullable().optional(),
    dueOn: zDay.nullable(),
    dueTime: zTime.nullable(),
    deadlineDate: zDay.nullable().optional(),
    timeZone: zTimeZone,
    reminder: zTodoReminder.optional(),
    recurrence: zTodoRecurrence.nullable().optional(),
  })
  .refine(dueTimeNeedsDay, DUE_TIME_NEEDS_DAY)
  .refine((v) => !(v.listId === null && v.sectionId != null), SECTION_NEEDS_LIST);
export type TodoUpdateInput = z.input<typeof zTodoUpdate>;
export const zTodoRef = z.strictObject({ todoId: zId });
export const zTodoStoppedSibling = z.strictObject({
  todoId: zId,
  recurrence: zTodoRecurrence,
});
export type TodoStoppedSibling = z.infer<typeof zTodoStoppedSibling>;
export const zTodoReopen = z.strictObject({
  todoId: zId,
  undoNextTodoId: zId.optional(),
  expectedRevision: z.number().int().positive().optional(),
  restoreRecurrence: zTodoRecurrence.optional(),
  restoreSiblings: z.array(zTodoStoppedSibling).max(100).optional(),
});
export type TodoReopenInput = z.input<typeof zTodoReopen>;
export const zTodoComplete = z.strictObject({
  todoId: zId,
  stopSeries: z.boolean().optional(),
});
export type TodoCompleteInput = z.input<typeof zTodoComplete>;
export const zTodoReschedule = z
  .strictObject({
    todoIds: z
      .array(zId)
      .min(1)
      .max(TODO_RESCHEDULE_BATCH_MAX)
      .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
    dueOn: zDay,
    expectedRevision: z.number().int().positive().optional(),
  })
  .refine((v) => v.expectedRevision === undefined || v.todoIds.length === 1, {
    message: 'expectedRevision requires a single todoId',
    path: ['expectedRevision'],
  });
export type TodoRescheduleInput = z.input<typeof zTodoReschedule>;
// Moves a to-do right before or right after another of the owner's (the anchor) in their own order.
export const zTodoReorder = z
  .strictObject({ todoId: zId, place: z.enum(['before', 'after']), anchorId: zId })
  .refine((v) => v.todoId !== v.anchorId, { message: 'A to-do is not moved next to itself', path: ['anchorId'] });
export type TodoReorderInput = z.input<typeof zTodoReorder>;

export const zTodoTimeblock = z.strictObject({
  todoId: zId,
  revision: z.number().int().positive().optional(),
  dueOn: zDay,
  dueTime: zTime,
  durationMinutes: zTodoDurationMinutes,
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export type TodoTimeblockInput = z.input<typeof zTodoTimeblock>;

export const zTodoUntimeblock = z.strictObject({
  todoId: zId,
  revision: z.number().int().positive().optional(),
  clearDueTime: z.boolean().default(true),
});
export type TodoUntimeblockInput = z.input<typeof zTodoUntimeblock>;
// `q` keeps the to-dos whose title, details, tags or steps hold every word, typed with or without Vietnamese marks.
export const zTodoList = z.strictObject({
  view: z.enum(TODO_LIST_VIEWS),
  listId: z.union([zId, z.literal('inbox')]).optional(),
  tag: zTodoTagFilter.optional(),
  priority: zTodoPriority.optional(),
  sort: z.enum(TODO_LIST_SORTS).default('manual'),
  q: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export type TodoListInput = z.input<typeof zTodoList>;

// What a command returns: ids and the revision, never text (idempotency rows keep results, notes.md §3.5).
export const zTodoWritten = z.object({ todoId: z.string(), revision: z.number().int() });
export type TodoWritten = z.infer<typeof zTodoWritten>;
export const zTodoCompleteResult = zTodoWritten.extend({
  nextTodoId: z.string().nullable().optional(),
  nextDueOn: z.string().nullable().optional(),
  stoppedRecurrence: zTodoRecurrence.optional(),
  stoppedSiblings: z.array(zTodoStoppedSibling).optional(),
});
export type TodoCompleteResult = z.infer<typeof zTodoCompleteResult>;
export const zTodoRescheduled = z.object({
  updated: z.number().int().nonnegative(),
  todoIds: z.array(z.string()),
});
export type TodoRescheduled = z.infer<typeof zTodoRescheduled>;
export const zTodoTimeblocked = zTodoWritten.extend({
  calendarEventId: z.string(),
  durationMinutes: z.number().int(),
});
export type TodoTimeblocked = z.infer<typeof zTodoTimeblocked>;
export const zTodoUntimeblocked = zTodoWritten.extend({
  clearedDueTime: z.boolean(),
});
export type TodoUntimeblocked = z.infer<typeof zTodoUntimeblocked>;

// The source note a to-do was made from (notes.md step N7): available says the caller can read the non-trashed
// note now; false when it is trashed or another member's private note (never leaking its title).
export const zTodoSourceNote = z.object({
  id: z.string(),
  title: z.string().nullable(),
  available: z.boolean(),
});
export type TodoSourceNote = z.infer<typeof zTodoSourceNote>;

// A to-do in a list, in the owner's order. `dueTime` is the due time on the wall clock of `timeZone`; `group` is the
// My work group of an open to-do (null otherwise), and `overdue` says its day, or its time today, has passed.
export const zTodoSummary = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(TODO_STATUSES),
  priority: zTodoPriority,
  tags: z.array(z.string()),
  listId: z.string().nullable(),
  sectionId: z.string().nullable(),
  dueOn: z.string().nullable(),
  dueAt: z.string().nullable(),
  dueTime: z.string().nullable(),
  deadlineDate: zDay.nullable().default(null),
  durationMinutes: z.number().int().nullable().default(null),
  calendarEventId: z.string().nullable().default(null),
  timeZone: z.string(),
  // The reminder's time, or null for none; it may have passed (sent, or already past when it was set).
  remindAt: z.string().nullable(),
  group: z.enum(TODO_DUE_GROUPS).nullable(),
  overdue: z.boolean(),
  steps: z.object({ done: z.number().int(), total: z.number().int() }),
  sourceNoteId: z.string().nullable(),
  sourceNote: zTodoSourceNote.nullable(),
  sourceMeetingId: z.string().nullable().optional(),
  sourceActionItemId: z.string().nullable().optional(),
  taskId: z.string().nullable(),
  recurrence: zTodoRecurrence.nullable(),
  seriesId: z.string().nullable(),
  tainted: z.boolean(),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  doneAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
});
export type TodoSummary = z.infer<typeof zTodoSummary>;
export const zTodo = zTodoSummary.extend({
  details: z.string(),
  checklist: z.array(z.object({ text: z.string(), done: z.boolean() })),
  links: z.array(zNoteLinkView),
});
export type Todo = z.infer<typeof zTodo>;

// A record's panel: its pinned notes, the latest others, and the viewer's own linked private to-dos (notes.md §3.4, §3.10).
export const zNoteRecordPanelView = z.object({
  pinned: z.array(zNoteSummary),
  latest: z.array(zNoteSummary),
  todos: z.array(zTodoSummary),
});
export type NoteRecordPanel = z.infer<typeof zNoteRecordPanelView>;

export const zTodoLinkAdd = z.strictObject({ todoId: zId, targetType: z.enum(NOTE_LINK_TARGETS), targetId: zId });
export const zTodoLinkRemove = z.strictObject({ linkId: zId });
export const zTodoLinkWritten = z.object({ todoId: z.string(), linkId: z.string() });

// Creates personal to-dos from one or more meeting action items (#6750, ADR-0067), idempotently per (org, owner, action item).
export const zTodoFromMeetingActionItems = z.strictObject({
  meetingId: zId,
  itemIds: z
    .array(zId)
    .min(1)
    .max(100)
    .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export type TodoFromMeetingActionItemsInput = z.input<typeof zTodoFromMeetingActionItems>;

export const zTodoFromMeetingActionItemCreated = z.object({
  actionItemId: z.string(),
  todoId: z.string(),
  revision: z.number().int(),
  created: z.boolean(),
});
export type TodoFromMeetingActionItemCreated = z.infer<typeof zTodoFromMeetingActionItemCreated>;

export const zTodoFromMeetingActionItemsResult = z.object({
  todos: z.array(zTodoFromMeetingActionItemCreated),
});
export type TodoFromMeetingActionItemsResult = z.infer<typeof zTodoFromMeetingActionItemsResult>;

export const zTodoFromMeetingActionItemEntry = z.strictObject({
  actionItemId: zId,
  title: zTodoTitle,
  dueOn: zDay.nullable().default(null),
  tainted: z.boolean().default(true),
});

export const zTodoFromMeetingActionItemCommand = z.strictObject({
  meetingId: zId,
  items: z.array(zTodoFromMeetingActionItemEntry).min(1).max(100),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export type TodoFromMeetingActionItemCommandInput = z.input<typeof zTodoFromMeetingActionItemCommand>;

// How many to-dos each member has, for an owner or admin before removing them (ADR-0037 §4). No text.
export const zTodoCount = z.object({ userId: z.string(), todos: z.number().int() });
export type TodoCount = z.infer<typeof zTodoCount>;

// Hands an open to-do over to a position as a team task (#1674, notes.md step N5): the title and description are the
// text the member confirmed, which every member of the org and the position's holder will read; the to-do's own
// details stay with it. Against the revision the member read, so they confirm the to-do as it is.
export const zTodoHandOver = z.strictObject({
  todoId: zId,
  revision: z.number().int().positive(),
  positionId: zId,
  title: zTodoTitle,
  description: zTodoDetails,
  projectId: zId.optional(),
});
export type TodoHandOverInput = z.input<typeof zTodoHandOver>;
export const zTodoHandedOver = zTodoWritten.extend({ taskId: z.string() });
export type TodoHandedOver = z.infer<typeof zTodoHandedOver>;

// "Việc của tôi" (notes.md §3.10, step N5; projects.md §4.3, step P3): my open to-dos and the open tasks of the
// positions I hold, with each task's project when the projects module is active, grouped by due day in the member's time zone.
export const zMyWorkInput = z.strictObject({
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  projectId: z.union([zId, z.literal('none')]).optional(),
  listId: z.union([zId, z.literal('inbox')]).optional(),
  tag: zTodoTagFilter.optional(),
  priority: zTodoPriority.optional(),
  sort: z.enum(TODO_LIST_SORTS).default('manual'),
});
export type MyWorkInput = z.input<typeof zMyWorkInput>;
export const zMyWorkTaskProject = z.object({
  id: z.string(),
  name: z.string(),
});
export type MyWorkTaskProject = z.infer<typeof zMyWorkTaskProject>;
export const zMyWorkTask = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  positionId: z.string().nullable(),
  due: z.string().nullable(),
  group: z.enum(TODO_DUE_GROUPS),
  overdue: z.boolean(),
  tainted: z.boolean(),
  steps: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).optional(),
  project: zMyWorkTaskProject.nullable(),
});
export type MyWorkTask = z.infer<typeof zMyWorkTask>;
// tasksTruncated: the kernel's task list was full, so older tasks of my positions may be missing.
// projectsAvailable: projects module is installed and enabled for this org.
// noSeatHint: member (non-owner, non-viewer) holds no active seat in a multi-member org.
export const zMyWork = z.object({
  todos: z.array(zTodoSummary),
  tasks: z.array(zMyWorkTask),
  tasksTruncated: z.boolean(),
  projectsAvailable: z.boolean(),
  noSeatHint: z.boolean(),
});
export type MyWork = z.infer<typeof zMyWork>;

// Personal to-do .ics / webcal:// subscription feed (#6752, ADR-0067 D-3):
// Token is returned once on create/rotate; includeTitles defaults to false (masked summary).
export const zTodoFeedView = z.object({
  createdAt: z.string(),
  updatedAt: z.string(),
  includeTitles: z.boolean(),
});
export type TodoFeedView = z.infer<typeof zTodoFeedView>;

export const zTodoFeedCreate = z.strictObject({
  includeTitles: z.boolean().optional(),
});
export type TodoFeedCreateInput = z.input<typeof zTodoFeedCreate>;

export const zTodoFeedCreated = z.object({
  token: z.string(),
  includeTitles: z.boolean(),
  createdAt: z.string(),
});
export type TodoFeedCreated = z.infer<typeof zTodoFeedCreated>;

export const zTodoFeedSetIncludeTitles = z.strictObject({
  includeTitles: z.boolean(),
});
export type TodoFeedSetIncludeTitlesInput = z.input<typeof zTodoFeedSetIncludeTitles>;

export const zTodoFeedIncludeTitlesUpdated = z.object({
  includeTitles: z.boolean(),
  updatedAt: z.string(),
});
export type TodoFeedIncludeTitlesUpdated = z.infer<typeof zTodoFeedIncludeTitlesUpdated>;

export const zTodoFeedRevoked = z.object({
  revoked: z.boolean(),
});
export type TodoFeedRevoked = z.infer<typeof zTodoFeedRevoked>;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

function parseLocalDateParts(date: string): [number, number, number] {
  const [y, m, d] = date.split('-').map(Number);
  return [y ?? 0, m ?? 1, d ?? 1];
}

function formatLocalDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function daysInTodoMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function resolveTodoMonthlyDate(year: number, month: number, monthDay: number): string {
  const day = monthDay === -1 ? daysInTodoMonth(year, month) : Math.min(monthDay, daysInTodoMonth(year, month));
  return formatLocalDate(year, month, day);
}

/** Adds `n` calendar days to a `YYYY-MM-DD` local date. */
export function addTodoLocalDays(day: string, n: number): string {
  const [y, m, d] = parseLocalDateParts(day);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Sunday=0 .. Saturday=6 weekday of a `YYYY-MM-DD` calendar date. */
export function weekdayOfTodoDate(day: string): number {
  const [y, m, d] = parseLocalDateParts(day);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The next Monday strictly after `today` (`YYYY-MM-DD`). */
export function nextMondayFrom(today: string): string {
  const sunday0 = weekdayOfTodoDate(today);
  // Sunday(0) -> +1, Monday(1) -> +7, Tuesday(2) -> +6, ..., Saturday(6) -> +2.
  const offset = sunday0 === 0 ? 1 : 8 - sunday0;
  return addTodoLocalDays(today, offset);
}

/** Strips unset optional keys from a validated recurrence rule for deterministic storage and comparison. */
export function normalizeTodoRecurrence(rule: TodoRecurrence): TodoRecurrence {
  if (rule.freq === 'daily') {
    return { freq: 'daily', interval: rule.interval };
  }
  if (rule.freq === 'weekly') {
    return {
      freq: 'weekly',
      interval: rule.interval,
      ...(rule.byWeekday !== undefined && rule.byWeekday !== null ? { byWeekday: rule.byWeekday } : {}),
    };
  }
  return {
    freq: 'monthly',
    interval: rule.interval,
    ...(rule.byMonthDay !== undefined && rule.byMonthDay !== null ? { byMonthDay: rule.byMonthDay } : {}),
  };
}

/** Parses stored JSONB recurrence safely, returning null when null or malformed. */
export function parseTodoRecurrence(value: unknown): TodoRecurrence | null {
  if (value === null || value === undefined) return null;
  const parsed = zTodoRecurrence.safeParse(value);
  return parsed.success ? normalizeTodoRecurrence(parsed.data) : null;
}

/** Computes the next local due date (`YYYY-MM-DD`) strictly after `anchorDate` for a recurring personal to-do. */
export function nextTodoOccurrenceDate(rule: TodoRecurrence, anchorDate: string): string {
  if (rule.freq === 'daily') {
    return addTodoLocalDays(anchorDate, rule.interval);
  }
  if (rule.freq === 'weekly') {
    if (rule.byWeekday === undefined || rule.byWeekday === null) {
      return addTodoLocalDays(anchorDate, rule.interval * 7);
    }
    const afterWeekday = weekdayOfTodoDate(anchorDate);
    const sundayOfAnchor = addTodoLocalDays(anchorDate, -afterWeekday);
    const sameWeekCandidate = addTodoLocalDays(sundayOfAnchor, rule.byWeekday);
    return sameWeekCandidate > anchorDate ? sameWeekCandidate : addTodoLocalDays(sameWeekCandidate, rule.interval * 7);
  }
  const [year, month, anchorDay] = parseLocalDateParts(anchorDate);
  const targetDay = rule.byMonthDay ?? anchorDay;
  if (rule.byMonthDay !== undefined && rule.byMonthDay !== null) {
    const sameMonthCandidate = resolveTodoMonthlyDate(year, month, targetDay);
    if (sameMonthCandidate > anchorDate) return sameMonthCandidate;
  }
  const totalMonths = year * 12 + (month - 1) + rule.interval;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  return resolveTodoMonthlyDate(nextYear, nextMonth, targetDay);
}

/** The My work group of a due day, against today in the same time zone (both YYYY-MM-DD). */
export function todoDueGroup(dueOn: string | null, today: string): TodoDueGroup {
  if (dueOn === null) return 'none';
  if (dueOn < today) return 'overdue';
  if (dueOn === today) return 'today';
  return dueOn <= addTodoLocalDays(today, 7) ? 'next7' : 'later';
}

/** The instant a to-do is due at: its day at `time` (HH:mm) on the wall clock of `timeZone`. */
export function todoDueInstant(dueOn: string, time: string, timeZone: string): Date {
  const [h, m] = time.split(':').map(Number) as [number, number];
  return new Date(zonedInstant(timeZone, dueOn, h * 60 + m));
}

/** The automatic reminder of a due day and time: TODO_REMIND_BEFORE_MINUTES before the time, else TODO_REMIND_TIME on the day. */
export function todoAutoReminder(t: { dueOn: string | null; dueAt: Date | null; timeZone: string }): Date | null {
  if (t.dueAt !== null) return new Date(t.dueAt.getTime() - TODO_REMIND_BEFORE_MINUTES * 60_000);
  return t.dueOn === null ? null : todoDueInstant(t.dueOn, TODO_REMIND_TIME, t.timeZone);
}

/** The wall-clock time (HH:mm) of an instant in `timeZone`. */
export function todoLocalTime(at: Date, timeZone: string): string {
  const local = at.getTime() + zoneOffsetMs(timeZone, at.getTime());
  const minutes = Math.floor((((local % DAY_MS) + DAY_MS) % DAY_MS) / 60_000);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** True when `date` (`YYYY-MM-DD`) contains a forward UTC-offset transition (DST spring-forward) in `timeZone`. */
export function isSpringForwardDate(date: string, timeZone: string): boolean {
  const tz = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const startOfDay = zonedInstant(tz, date, 0) - MINUTE_MS;
  const endOfDay = zonedInstant(tz, date, 23 * 60 + 59);
  return zoneOffsetMs(tz, endOfDay) > zoneOffsetMs(tz, startOfDay);
}

/**
 * Infers the intended `HH:mm` wall-clock time for `current` when `current.dueOn` sits on a spring-forward
 * DST transition day and an earlier occurrence in the same series establishes a pre-gap wall time that maps
 * onto `current.dueAt`. Returns null when no gap shift occurred.
 */
export function recoverSpringForwardDueTime(
  current: { dueOn: string; dueAt: Date; timeZone: string },
  priorOccurrences: ReadonlyArray<{ dueOn: string | null; dueAt: Date | null; timeZone: string }>,
): string | null {
  const tz = isTimeZone(current.timeZone) ? current.timeZone : DEFAULT_TIME_ZONE;
  if (!isSpringForwardDate(current.dueOn, tz)) return null;
  const actualLocal = todoLocalTime(current.dueAt, tz);
  const currentMinuteEpoch = Math.floor(current.dueAt.getTime() / MINUTE_MS);
  for (const prev of priorOccurrences) {
    if (prev.dueOn === null || prev.dueAt === null) continue;
    const prevTz = isTimeZone(prev.timeZone) ? prev.timeZone : DEFAULT_TIME_ZONE;
    if (prevTz !== tz) continue;
    const prevLocal = todoLocalTime(prev.dueAt, tz);
    if (prevLocal === actualLocal) {
      if (!isSpringForwardDate(prev.dueOn, tz)) return null;
      continue;
    }
    return Math.floor(todoDueInstant(current.dueOn, prevLocal, tz).getTime() / MINUTE_MS) === currentMinuteEpoch ? prevLocal : null;
  }
  return null;
}

function resolveShiftDueTime(
  current: { dueOn: string | null; dueAt: Date | null; dueTime?: string | null },
  timeZone: string,
): string | null {
  if (current.dueAt === null) return null;
  const actualLocal = todoLocalTime(current.dueAt, timeZone);
  if (typeof current.dueTime === 'string' && TODO_TIME_RE.test(current.dueTime)) {
    if (current.dueTime === actualLocal) return current.dueTime;
    if (
      current.dueOn !== null &&
      Math.floor(todoDueInstant(current.dueOn, current.dueTime, timeZone).getTime() / MINUTE_MS) ===
        Math.floor(current.dueAt.getTime() / MINUTE_MS)
    ) {
      return current.dueTime;
    }
  }
  return actualLocal;
}

/**
 * Shifts a to-do's `dueOn`, `dueAt`, `dueTime`, and `remindAt` to `nextDueOn` in `current.timeZone`:
 * - preserves wall-clock `dueTime` (including pre-gap times shifted across a DST spring-forward gap) if `dueAt` was set;
 * - keeps automatic reminders automatic on the new day/time, shifts custom reminders by the same lead duration
 *   before the due instant (or local midnight if no time was set), or preserves local clock if previously dateless.
 */
export function shiftTodoSchedule(
  current: { dueOn: string | null; dueAt: Date | null; dueTime?: string | null; timeZone: string; remindAt: Date | null },
  nextDueOn: string,
): { dueOn: string; dueAt: Date | null; dueTime: string | null; remindAt: Date | null } {
  const tz = isTimeZone(current.timeZone) ? current.timeZone : DEFAULT_TIME_ZONE;
  const dueTime = resolveShiftDueTime(current, tz);
  const nextDueAt = dueTime !== null ? todoDueInstant(nextDueOn, dueTime, tz) : null;
  if (current.remindAt === null) {
    return { dueOn: nextDueOn, dueAt: nextDueAt, dueTime, remindAt: null };
  }
  const autoBefore = todoAutoReminder({ dueOn: current.dueOn, dueAt: current.dueAt, timeZone: tz });
  if (autoBefore !== null && current.remindAt.getTime() === autoBefore.getTime()) {
    return {
      dueOn: nextDueOn,
      dueAt: nextDueAt,
      dueTime,
      remindAt: todoAutoReminder({ dueOn: nextDueOn, dueAt: nextDueAt, timeZone: tz }),
    };
  }
  if (current.dueOn !== null) {
    const beforeAnchor = current.dueAt ?? todoDueInstant(current.dueOn, '00:00', tz);
    const nextAnchor = nextDueAt ?? todoDueInstant(nextDueOn, '00:00', tz);
    const leadMs = beforeAnchor.getTime() - current.remindAt.getTime();
    return {
      dueOn: nextDueOn,
      dueAt: nextDueAt,
      dueTime,
      remindAt: new Date(nextAnchor.getTime() - leadMs),
    };
  }
  return {
    dueOn: nextDueOn,
    dueAt: nextDueAt,
    dueTime,
    remindAt: todoDueInstant(nextDueOn, todoLocalTime(current.remindAt, tz), tz),
  };
}

/** Where a task due at `due` stands at `now` for a member in `timeZone`: its group by that day there, and whether it is late. */
export function taskStanding(due: Date | null, timeZone: string, now: Date): { group: TodoDueGroup; overdue: boolean } {
  if (due === null) return { group: 'none', overdue: false };
  const group = todoDueGroup(zonedDate(timeZone, due.getTime()), zonedDate(timeZone, now.getTime()));
  return { group, overdue: group === 'overdue' || due.getTime() < now.getTime() };
}

/** Where an open to-do stands at `now`: its group by the day in its own time zone, and whether it is late. */
export function todoStanding(t: { dueOn: string | null; dueAt: Date | null; timeZone: string }, now: Date): { group: TodoDueGroup; overdue: boolean } {
  const group = todoDueGroup(t.dueOn, zonedDate(t.timeZone, now.getTime()));
  return { group, overdue: group === 'overdue' || (group === 'today' && t.dueAt !== null && t.dueAt.getTime() < now.getTime()) };
}

// The member's own notes and to-dos, whole, for their download (#1678, notes.md section 5: "Tải về", ADR-0037 section 5:
// their access and portability): every note they wrote, private or shared, archived or in the trash, with its links,
// and every to-do of theirs. Nobody else's, whatever the caller's role. At most NOTES_EXPORT_LIMIT of each and
// NOTES_EXPORT_TEXT characters of their text in all, the newest first; truncated says more were left out.
export const NOTES_EXPORT_LIMIT = 2000;
export const NOTES_EXPORT_TEXT = 20_000_000;
export const zNotesExport = z.object({
  exportedAt: z.string(),
  notes: z.array(
    z.object({
      id: z.string(),
      notebookId: z.string().nullable().optional(),
      visibility: z.enum(NOTE_VISIBILITIES),
      title: z.string(),
      body: z.string(),
      tags: z.array(z.string()),
      pinned: z.boolean(),
      createdAt: z.string(),
      updatedAt: z.string(),
      archivedAt: z.string().nullable(),
      deletedAt: z.string().nullable(),
      links: z.array(z.object({ targetType: z.string(), targetId: z.string() })),
      attachments: z
        .array(
          z.object({
            id: z.string(),
            filename: z.string(),
            contentType: z.string(),
            sizeBytes: z.number().int(),
            sha256: z.string(),
            extractStatus: z.enum(NOTE_ATTACHMENT_EXTRACT_STATUSES),
            createdAt: z.string(),
          }),
        )
        .optional(),
    }),
  ),
  notebooks: z
    .array(
      z.object({
        id: z.string(),
        visibility: z.enum(NOTE_VISIBILITIES),
        name: z.string(),
        stackName: z.string().nullable(),
        pinned: z.boolean(),
        sortKey: z.string(),
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
    )
    .optional(),
  todos: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      details: z.string(),
      checklist: z.array(z.object({ text: z.string(), done: z.boolean() })),
      status: z.enum(TODO_STATUSES),
      priority: zTodoPriority,
      tags: z.array(z.string()),
      listId: z.string().nullable(),
      sectionId: z.string().nullable(),
      dueOn: z.string().nullable(),
      dueAt: z.string().nullable(),
      deadlineDate: zDay.nullable().optional(),
      timeZone: z.string(),
      remindAt: z.string().nullable(),
      createdAt: z.string(),
      updatedAt: z.string(),
      doneAt: z.string().nullable(),
      deletedAt: z.string().nullable(),
      // The note it was made from and the team task it was handed over as, when there are.
      sourceNoteId: z.string().nullable(),
      taskId: z.string().nullable(),
      recurrence: zTodoRecurrence.nullable(),
      seriesId: z.string().nullable(),
      links: z.array(z.object({ targetType: z.string(), targetId: z.string() })),
    }),
  ),
  todoLists: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      color: z.enum(TODO_LIST_COLORS).nullable(),
      sections: z.array(zTodoListSection),
      sortKey: z.string(),
      createdAt: z.string(),
      updatedAt: z.string(),
      deletedAt: z.string().nullable(),
    }),
  ),
  templates: z
    .array(
      z.object({
        id: z.string(),
        visibility: z.enum(NOTE_VISIBILITIES),
        name: z.string(),
        title: z.string(),
        body: z.string(),
        tags: z.array(z.string()),
        createdAt: z.string(),
        updatedAt: z.string(),
      }),
    )
    .optional(),
  truncated: z.boolean(),
});
export type NotesExport = z.infer<typeof zNotesExport>;

// Member-scoped Vy for Notes (N8, #1677, ADR-0037, ADR-0049): summarize a readable note and suggest personal to-dos.
export const NOTE_VY_DISABLED_REASONS = ['off', 'paused', 'budget', 'forbidden'] as const;
export type NoteVyDisabledReason = (typeof NOTE_VY_DISABLED_REASONS)[number];

export const zTodoPlanInput = z.strictObject({
  timeZone: zTimeZone.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type TodoPlanInput = z.infer<typeof zTodoPlanInput>;

export const zTodoPlanFreeWindow = z.object({
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(1).max(1440),
  startTime: z.string(),
  endTime: z.string(),
  minutes: z.number().int().min(1).max(1440),
});
export type TodoPlanFreeWindow = z.infer<typeof zTodoPlanFreeWindow>;

export const zTodoPlanFocusItem = z.object({
  todoId: zId,
  title: z.string(),
  priority: zTodoPriority,
  dueOn: zDay.nullable(),
  dueTime: zTime.nullable(),
  durationMinutes: z.number().int().nullable().optional(),
  overdue: z.boolean(),
  reason: z.string(),
  revision: z.number().int().min(1),
  proposedTime: zTime.nullable().optional(),
  proposedDurationMinutes: zTodoDurationMinutes.nullable().optional(),
});
export type TodoPlanFocusItem = z.infer<typeof zTodoPlanFocusItem>;

export const zTodoPlanRescheduleItem = z.object({
  todoId: zId,
  title: z.string(),
  currentDueOn: zDay.nullable(),
  dueOn: zDay,
  reason: z.string(),
  revision: z.number().int().min(1),
});
export type TodoPlanRescheduleItem = z.infer<typeof zTodoPlanRescheduleItem>;

export const zTodoPlanResult = z.object({
  state: z.enum(['ready', 'failed']),
  runId: zId.nullable(),
  today: zDay,
  focus: z.array(zTodoPlanFocusItem),
  reschedules: z.array(zTodoPlanRescheduleItem),
  freeWindows: z.array(zTodoPlanFreeWindow).optional(),
  dropped: z.number().int().min(0),
  errorCode: z.string().nullable(),
});
export type TodoPlanResult = z.infer<typeof zTodoPlanResult>;

export const zNoteOrganizeInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
});
export type NoteOrganizeInput = z.infer<typeof zNoteOrganizeInput>;

export const zNoteOrganizeSuggestion = z.object({
  noteId: zId,
  title: z.string(),
  visibility: z.enum(NOTE_VISIBILITIES),
  revision: z.number().int().min(1),
  existingTags: zTags,
  notebookId: zId.nullable(),
  notebookName: z.string().nullable(),
  tags: zTags,
  reason: z.string(),
  canEditTags: z.boolean(),
});
export type NoteOrganizeSuggestion = z.infer<typeof zNoteOrganizeSuggestion>;

export const zNoteOrganizeResult = z.object({
  state: z.enum(['ready', 'failed']),
  runId: zId.nullable(),
  suggestions: z.array(zNoteOrganizeSuggestion),
  dropped: z.number().int().min(0),
  errorCode: z.string().nullable(),
});
export type NoteOrganizeResult = z.infer<typeof zNoteOrganizeResult>;

export const zNoteVyStatus = z.object({
  available: z.boolean(),
  reason: z.enum(NOTE_VY_DISABLED_REASONS).nullable(),
  resetOn: z.string().nullable(),
});
export type NoteVyStatus = z.infer<typeof zNoteVyStatus>;

export const zNoteAiLanguage = z.enum(['vi', 'en']);
export type NoteAiLanguage = z.infer<typeof zNoteAiLanguage>;

export const zNoteSummarizeInput = z.strictObject({
  noteId: zId,
  language: zNoteAiLanguage.optional(),
});
export type NoteSummarizeInput = z.infer<typeof zNoteSummarizeInput>;

export const zNoteSummarizeResult = z.object({
  state: z.enum(['ready', 'failed']),
  runId: z.string(),
  noteId: z.string(),
  noteRevision: z.number().int(),
  stale: z.boolean(),
  summary: z.string(),
  bullets: z.array(z.string()),
  dropped: z.number().int(),
  errorCode: z.string().nullable(),
});
export type NoteSummarizeResult = z.infer<typeof zNoteSummarizeResult>;

export const zNoteSuggestTodosInput = z.strictObject({
  noteId: zId,
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  language: zNoteAiLanguage.optional(),
});
export type NoteSuggestTodosInput = z.input<typeof zNoteSuggestTodosInput>;

export const zNoteTodoSuggestion = z.object({
  title: z.string(),
  details: z.string(),
  dueOn: z.string().nullable(),
});
export type NoteTodoSuggestion = z.infer<typeof zNoteTodoSuggestion>;

export const zNoteSuggestTodosResult = z.object({
  state: z.enum(['ready', 'failed']),
  runId: z.string(),
  noteId: z.string(),
  noteRevision: z.number().int(),
  stale: z.boolean(),
  suggestions: z.array(zNoteTodoSuggestion),
  dropped: z.number().int(),
  errorCode: z.string().nullable(),
});
export type NoteSuggestTodosResult = z.infer<typeof zNoteSuggestTodosResult>;

export const zNoteVyResults = z.object({
  noteId: z.string(),
  summary: zNoteSummarizeResult.nullable(),
  todoSuggest: zNoteSuggestTodosResult.nullable(),
});
export type NoteVyResults = z.infer<typeof zNoteVyResults>;

export const NOTE_ACCEPT_SUMMARY_MODES = ['replace', 'append'] as const;
export type NoteAcceptSummaryMode = (typeof NOTE_ACCEPT_SUMMARY_MODES)[number];

export const zNoteAcceptSummary = z.strictObject({
  noteId: zId,
  revision: z.number().int().positive(),
  mode: z.enum(NOTE_ACCEPT_SUMMARY_MODES),
  summary: z.string().trim().min(1).max(4_000),
  bullets: z.array(z.string().trim().min(1).max(400)).max(10).default([]),
  runId: zId.optional(),
});
export type NoteAcceptSummaryInput = z.input<typeof zNoteAcceptSummary>;

export const zTodoAcceptSuggestionRow = z
  .strictObject({
    title: zTodoTitle,
    details: zTodoDetails.default(''),
    dueOn: zDay.nullable().default(null),
    dueTime: zTime.nullable().default(null),
    timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
    reminder: zTodoReminder.default('auto'),
  })
  .refine(dueTimeNeedsDay, DUE_TIME_NEEDS_DAY);
export type TodoAcceptSuggestionRow = z.input<typeof zTodoAcceptSuggestionRow>;

export const zTodoAcceptSuggestions = z.strictObject({
  noteId: zId,
  noteRevision: z.number().int().positive(),
  runId: zId.optional(),
  link: zNoteLinkTarget.optional(),
  items: z.array(zTodoAcceptSuggestionRow).min(1).max(10),
});
export const zTodoAcceptSuggestionsCall = zTodoAcceptSuggestions.extend({ idempotencyKey: zId.optional() });
export type TodoAcceptSuggestionsInput = z.input<typeof zTodoAcceptSuggestions>;

export const zTodoAcceptSuggestionsResult = z.object({
  noteId: z.string(),
  created: z.number().int(),
  todoIds: z.array(z.string()),
});
export type TodoAcceptSuggestionsResult = z.infer<typeof zTodoAcceptSuggestionsResult>;

// Inline Selection Vy transform (Wave 16A Slice 2, #7873, ADR-0049): rewrite, summarize, or extract action items
// from a highlighted note passage with deterministic fallback when AI is off, over budget, or unavailable.
export const NOTE_SELECTION_MAX_CHARS = 4_000;
export const NOTE_SELECTION_TRANSFORM_MODES = ['shorten', 'polish', 'summarize', 'action_items'] as const;
export type NoteSelectionTransformMode = (typeof NOTE_SELECTION_TRANSFORM_MODES)[number];
export const NOTE_SELECTION_TRANSFORM_AI_STATES = ['used', 'off', 'budget', 'unavailable'] as const;
export type NoteSelectionTransformAiState = (typeof NOTE_SELECTION_TRANSFORM_AI_STATES)[number];

export const zNoteSelectionTransformInput = z.strictObject({
  noteId: zId,
  selection: z.string().trim().min(1).max(NOTE_SELECTION_MAX_CHARS),
  mode: z.enum(NOTE_SELECTION_TRANSFORM_MODES),
  language: zNoteAiLanguage.default('vi'),
});
export type NoteSelectionTransformInput = z.input<typeof zNoteSelectionTransformInput>;

export const zNoteSelectionTransformResult = z.object({
  ai: z.enum(NOTE_SELECTION_TRANSFORM_AI_STATES),
  mode: z.enum(NOTE_SELECTION_TRANSFORM_MODES),
  outputText: z.string(),
  actionItems: z.array(z.string()),
  tainted: z.boolean(),
});
export type NoteSelectionTransformResult = z.infer<typeof zNoteSelectionTransformResult>;

// Member-scoped @Vy Knowledge Base Q&A (Wave 17A Slice 3, #8345, ADR-0037, ADR-0049 stage A):
// caller RLS-filtered search across caller's private notes + shared org notes with clickable citations
// and deterministic keyword-snippet fallback when AI is off, over budget, or unavailable.
export const NOTE_KNOWLEDGE_QA_QUESTION_MIN = 2;
export const NOTE_KNOWLEDGE_QA_QUESTION_MAX = 400;
export const NOTE_KNOWLEDGE_QA_LIMIT_DEFAULT = 8;
export const NOTE_KNOWLEDGE_QA_LIMIT_MAX = 12;
export const NOTE_KNOWLEDGE_QA_EXCERPT_MAX = 320;
export const NOTE_KNOWLEDGE_QA_AI_STATES = ['used', 'off', 'budget', 'unavailable', 'no_matches'] as const;
export type NoteKnowledgeQaAiState = (typeof NOTE_KNOWLEDGE_QA_AI_STATES)[number];
export const NOTE_KNOWLEDGE_QA_SCOPES = ['all', 'active_sop', 'org', 'private'] as const;
export type NoteKnowledgeQaScope = (typeof NOTE_KNOWLEDGE_QA_SCOPES)[number];

export const zNoteKnowledgeSearchInput = z.strictObject({
  question: z.string().trim().min(NOTE_KNOWLEDGE_QA_QUESTION_MIN).max(NOTE_KNOWLEDGE_QA_QUESTION_MAX),
  limit: z.number().int().min(1).max(NOTE_KNOWLEDGE_QA_LIMIT_MAX).default(NOTE_KNOWLEDGE_QA_LIMIT_DEFAULT),
  scope: z.enum(NOTE_KNOWLEDGE_QA_SCOPES).optional(),
  notebookId: zId.optional(),
  includeArchived: z.boolean().optional(),
});
export type NoteKnowledgeSearchInput = z.input<typeof zNoteKnowledgeSearchInput>;

export const zNoteKnowledgeCitation = z.object({
  noteId: zId,
  title: z.string(),
  visibility: z.enum(NOTE_VISIBILITIES),
  editableByOrg: z.boolean(),
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  excerpt: z.string().max(NOTE_KNOWLEDGE_QA_EXCERPT_MAX),
  docKind: z.enum(NOTE_DOC_KINDS).optional(),
  sopStatus: z.enum(NOTE_SOP_STATUSES).nullable().optional(),
  reviewDueOn: z.string().nullable().optional(),
  reviewOverdue: z.boolean().optional(),
  verifiedAt: z.string().nullable().optional(),
  archivedAt: z.string().nullable().optional(),
  notebookName: z.string().nullable().optional(),
  tainted: z.boolean().optional(),
});
export type NoteKnowledgeCitation = z.infer<typeof zNoteKnowledgeCitation>;

export const zNoteKnowledgeQaInput = z.strictObject({
  question: z.string().trim().min(NOTE_KNOWLEDGE_QA_QUESTION_MIN).max(NOTE_KNOWLEDGE_QA_QUESTION_MAX),
  limit: z.number().int().min(1).max(NOTE_KNOWLEDGE_QA_LIMIT_MAX).optional(),
  language: zNoteAiLanguage.default('vi'),
  scope: z.enum(NOTE_KNOWLEDGE_QA_SCOPES).optional(),
  notebookId: zId.optional(),
  includeArchived: z.boolean().optional(),
});
export type NoteKnowledgeQaInput = z.input<typeof zNoteKnowledgeQaInput>;

export const zNoteKnowledgeQaResult = z.object({
  ai: z.enum(NOTE_KNOWLEDGE_QA_AI_STATES),
  answer: z.string(),
  citations: z.array(zNoteKnowledgeCitation),
  matchedCount: z.number().int().min(0),
  tainted: z.boolean(),
});
export type NoteKnowledgeQaResult = z.infer<typeof zNoteKnowledgeQaResult>;

// Member-scoped @Vy SOP Standardizer & Verified Internal Link Suggester (Wave 18A Slice 3, #8534, Epic #8531, ADR-0037, ADR-0049):
// read-only proposal converting a readable rough note into structured Vietnamese/English SOP Markdown sections plus up to 5
// caller-readable internal [[Note Title]] link suggestions (with deterministic AI-off/budget fallback and post-generation TOCTOU recheck).
export const NOTE_SOP_REVIEW_DAYS = [90, 180, 365] as const;
export type NoteSopReviewDays = (typeof NOTE_SOP_REVIEW_DAYS)[number];
export const NOTE_SOP_AI_STATES = ['used', 'off', 'budget', 'unavailable'] as const;
export type NoteSopAiState = (typeof NOTE_SOP_AI_STATES)[number];
export const NOTE_SOP_SUGGESTED_LINKS_MAX = 5;
export const NOTE_SOP_LINK_REASON_MAX = 200;

export const zNoteStandardizeSopInput = z.strictObject({
  noteId: zId,
  language: zNoteAiLanguage.default('vi'),
});
export type NoteStandardizeSopInput = z.input<typeof zNoteStandardizeSopInput>;

export const zNoteSopSuggestedLink = z.object({
  noteId: zId,
  title: z.string(),
  reason: z.string().max(NOTE_SOP_LINK_REASON_MAX),
});
export type NoteSopSuggestedLink = z.infer<typeof zNoteSopSuggestedLink>;

export const zNoteStandardizeSopResult = z.object({
  ai: z.enum(NOTE_SOP_AI_STATES),
  draftTitle: z.string().min(1).max(NOTE_TITLE_MAX),
  draftBody: z.string().max(NOTE_BODY_MAX),
  suggestedReviewDays: z.union([z.literal(90), z.literal(180), z.literal(365)]),
  suggestedLinks: z.array(zNoteSopSuggestedLink).max(NOTE_SOP_SUGGESTED_LINKS_MAX),
  tainted: z.literal(true),
});
export type NoteStandardizeSopResult = z.infer<typeof zNoteStandardizeSopResult>;

// Member-scoped @Vy Stale & Conflicting SOP/Wiki Auditor (Wave 19B Slice 5, #8782, Epic #8774, ADR-0037, ADR-0049):
// read-only audit across caller-readable shared org SOPs & Wiki pages (never private notes) with 100% deterministic
// AI-off/budget fallback, post-generation TOCTOU re-verification, and explicit human-confirmed follow-up actions.
export const NOTE_WIKI_AUDIT_FINDING_KINDS = [
  'overdue_review',
  'unverified_sop',
  'potential_conflict',
  'broken_wikilink',
  'missing_structure',
] as const;
export type NoteWikiAuditFindingKind = (typeof NOTE_WIKI_AUDIT_FINDING_KINDS)[number];

export const NOTE_WIKI_AUDIT_SEVERITIES = ['high', 'medium', 'low'] as const;
export type NoteWikiAuditSeverity = (typeof NOTE_WIKI_AUDIT_SEVERITIES)[number];

export const NOTE_WIKI_AUDIT_SUGGESTED_ACTIONS = ['open_note', 'schedule_review', 'create_todo'] as const;
export type NoteWikiAuditSuggestedAction = (typeof NOTE_WIKI_AUDIT_SUGGESTED_ACTIONS)[number];

export const NOTE_WIKI_AUDIT_AI_STATES = ['used', 'off', 'budget', 'unavailable'] as const;
export type NoteWikiAuditAiState = (typeof NOTE_WIKI_AUDIT_AI_STATES)[number];

export const NOTE_WIKI_AUDIT_FINDINGS_MAX = 15;
export const NOTE_WIKI_AUDIT_NOTE_IDS_MAX = 4;
export const NOTE_WIKI_AUDIT_TITLE_MAX = 200;
export const NOTE_WIKI_AUDIT_DETAIL_MAX = 600;
export const NOTE_WIKI_AUDIT_SUMMARY_MAX = 1_200;

export interface NoteWikiAuditInput {
  language?: NoteAiLanguage | undefined;
}
export const zNoteWikiAuditInput: z.ZodType<NoteWikiAuditInput, NoteWikiAuditInput> = z.strictObject({
  language: zNoteAiLanguage.optional(),
});

export const zNoteWikiAuditFindingKind: z.ZodType<NoteWikiAuditFindingKind, NoteWikiAuditFindingKind> =
  z.enum(NOTE_WIKI_AUDIT_FINDING_KINDS);

export const zNoteWikiAuditSeverity: z.ZodType<NoteWikiAuditSeverity, NoteWikiAuditSeverity> =
  z.enum(NOTE_WIKI_AUDIT_SEVERITIES);

export const zNoteWikiAuditSuggestedAction: z.ZodType<NoteWikiAuditSuggestedAction, NoteWikiAuditSuggestedAction> =
  z.enum(NOTE_WIKI_AUDIT_SUGGESTED_ACTIONS);

export interface NoteWikiAuditFinding {
  id: string;
  kind: NoteWikiAuditFindingKind;
  severity: NoteWikiAuditSeverity;
  title: string;
  detail: string;
  noteIds: string[];
  noteTitles: string[];
  suggestedAction: NoteWikiAuditSuggestedAction;
  suggestedTodoTitle?: string | undefined;
}
export const zNoteWikiAuditFinding: z.ZodType<NoteWikiAuditFinding, NoteWikiAuditFinding> = z.object({
  id: z.string().min(1).max(120),
  kind: zNoteWikiAuditFindingKind,
  severity: zNoteWikiAuditSeverity,
  title: z.string().min(1).max(NOTE_WIKI_AUDIT_TITLE_MAX),
  detail: z.string().min(1).max(NOTE_WIKI_AUDIT_DETAIL_MAX),
  noteIds: z.array(zId).min(1).max(NOTE_WIKI_AUDIT_NOTE_IDS_MAX),
  noteTitles: z.array(z.string().max(NOTE_TITLE_MAX)).min(1).max(NOTE_WIKI_AUDIT_NOTE_IDS_MAX),
  suggestedAction: zNoteWikiAuditSuggestedAction,
  suggestedTodoTitle: z.string().min(1).max(NOTE_TITLE_MAX).optional(),
});

export interface NoteWikiAuditResult {
  ai: NoteWikiAuditAiState;
  scannedCount: number;
  summary: string;
  findings: NoteWikiAuditFinding[];
  tainted: true;
}
export const zNoteWikiAuditResult: z.ZodType<NoteWikiAuditResult, NoteWikiAuditResult> = z.object({
  ai: z.enum(NOTE_WIKI_AUDIT_AI_STATES),
  scannedCount: z.number().int().min(0),
  summary: z.string().max(NOTE_WIKI_AUDIT_SUMMARY_MAX),
  findings: z.array(zNoteWikiAuditFinding).max(NOTE_WIKI_AUDIT_FINDINGS_MAX),
  tainted: z.literal(true),
});

// End-of-Day Shutdown Ritual & Vy Daily Review (Wave 17C Slice 3, #8351, Epic #8339, ADR-0037, ADR-0049):
// strictly caller-scoped summary of completed personal to-dos + assigned team tasks, deterministic rollover
// suggestions, tomorrow's Top 3 priorities, and an editable 2-line team standup draft (100% functional with AI off).
export const DAILY_REVIEW_AI_STATES = ['used', 'off', 'budget', 'unavailable'] as const;
export type DailyReviewAiState = (typeof DAILY_REVIEW_AI_STATES)[number];
export const DAILY_REVIEW_ITEM_KINDS = ['todo', 'task'] as const;
export type DailyReviewItemKind = (typeof DAILY_REVIEW_ITEM_KINDS)[number];

export const zDailyReviewInput = z.strictObject({
  timeZone: zTimeZone.optional(),
  date: zDay.optional(),
  language: zNoteAiLanguage.default('vi'),
});
export type DailyReviewInput = z.input<typeof zDailyReviewInput>;

export const zDailyReviewCompletedItem = z.object({
  id: zId,
  kind: z.enum(DAILY_REVIEW_ITEM_KINDS),
  title: z.string(),
  priority: zTodoPriority.nullable(),
  tags: zTags,
  projectName: z.string().nullable(),
  completedAt: z.string(),
});
export type DailyReviewCompletedItem = z.infer<typeof zDailyReviewCompletedItem>;

export const zDailyReviewUnfinishedItem = z.object({
  id: zId,
  kind: z.enum(DAILY_REVIEW_ITEM_KINDS),
  title: z.string(),
  priority: zTodoPriority.nullable(),
  dueOn: zDay.nullable(),
  overdue: z.boolean(),
  tags: zTags,
  revision: z.number().int().min(1).nullable(),
  projectName: z.string().nullable(),
  suggestedDueOn: zDay,
  reason: z.string(),
});
export type DailyReviewUnfinishedItem = z.infer<typeof zDailyReviewUnfinishedItem>;

export const zDailyReviewTopPriority = z.object({
  id: zId,
  kind: z.enum(DAILY_REVIEW_ITEM_KINDS),
  title: z.string(),
  priority: zTodoPriority.nullable(),
  dueOn: zDay.nullable(),
  reason: z.string(),
});
export type DailyReviewTopPriority = z.infer<typeof zDailyReviewTopPriority>;

export const zDailyReviewCounts = z.object({
  completedToday: z.number().int().min(0),
  completedTodosToday: z.number().int().min(0),
  completedTasksToday: z.number().int().min(0),
  unfinishedToday: z.number().int().min(0),
  overdue: z.number().int().min(0),
});
export type DailyReviewCounts = z.infer<typeof zDailyReviewCounts>;

export const zDailyReviewResult = z.object({
  ai: z.enum(DAILY_REVIEW_AI_STATES),
  tainted: z.boolean(),
  runId: zId.nullable(),
  today: zDay,
  tomorrow: zDay,
  counts: zDailyReviewCounts,
  summary: z.string(),
  completedToday: z.array(zDailyReviewCompletedItem),
  unfinished: z.array(zDailyReviewUnfinishedItem),
  tomorrowTop3: z.array(zDailyReviewTopPriority),
  standupDraft: z.string(),
});
export type DailyReviewResult = z.infer<typeof zDailyReviewResult>;

// Wave 19B Slice 2 (#8778, Refs #8774): Document review comments with @mentions & SOP read-receipts.
// Explicit ZodType annotations keep kernel-contract .d.ts declaration RSS lean.
export const NOTE_COMMENT_BODY_MAX = 2000;
export const NOTE_COMMENT_SECTION_HEADING_MAX = 160;
export const NOTE_COMMENT_MENTIONS_MAX = 10;
export const NOTE_COMMENTS_LIST_LIMIT = 200;
export const NOTE_GOVERNANCE_LIST_LIMIT = 200;
export const NOTE_SOP_ACK_STATUSES = ['current', 'outdated', 'pending'] as const;
export type NoteSopAckStatus = (typeof NOTE_SOP_ACK_STATUSES)[number];
export const NOTE_SOP_GOVERNANCE_ACK_STATUSES = ['current', 'outdated', 'pending', 'na'] as const;
export type NoteSopGovernanceAckStatus = (typeof NOTE_SOP_GOVERNANCE_ACK_STATUSES)[number];

export interface NoteCommentMentionedUser {
  userId: string;
  name: string | null;
}

export const zNoteCommentMentionedUser: z.ZodType<NoteCommentMentionedUser, NoteCommentMentionedUser> = z.strictObject({
  userId: zId,
  name: z.string().nullable(),
});

export interface NoteCommentItem {
  id: string;
  noteId: string;
  parentCommentId: string | null;
  authorUserId: string;
  authorName: string | null;
  sectionHeading: string | null;
  body: string;
  mentionedUserIds: string[];
  mentionedUsers: NoteCommentMentionedUser[];
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zNoteCommentItem: z.ZodType<NoteCommentItem, NoteCommentItem> = z.strictObject({
  id: zId,
  noteId: zId,
  parentCommentId: zId.nullable(),
  authorUserId: zId,
  authorName: z.string().nullable(),
  sectionHeading: z.string().max(NOTE_COMMENT_SECTION_HEADING_MAX).nullable(),
  body: z.string().min(1).max(NOTE_COMMENT_BODY_MAX),
  mentionedUserIds: z.array(zId).max(NOTE_COMMENT_MENTIONS_MAX),
  mentionedUsers: z.array(zNoteCommentMentionedUser).max(NOTE_COMMENT_MENTIONS_MAX),
  resolvedAt: z.string().nullable(),
  resolvedBy: zId.nullable(),
  resolvedByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface NoteCommentListInput {
  noteId: string;
}

export const zNoteCommentListInput: z.ZodType<NoteCommentListInput, NoteCommentListInput> = z.strictObject({
  noteId: zId,
});

export interface NoteCommentCreate {
  noteId: string;
  body: string;
  parentCommentId?: string | null | undefined;
  sectionHeading?: string | null | undefined;
  mentionedUserIds?: string[] | undefined;
}

export const zNoteCommentCreate: z.ZodType<NoteCommentCreate, NoteCommentCreate> = z.strictObject({
  noteId: zId,
  body: z.string().trim().min(1).max(NOTE_COMMENT_BODY_MAX),
  parentCommentId: zId.nullable().optional(),
  sectionHeading: z.string().trim().max(NOTE_COMMENT_SECTION_HEADING_MAX).nullable().optional(),
  mentionedUserIds: z.array(zId).max(NOTE_COMMENT_MENTIONS_MAX).optional(),
});

export interface NoteCommentCreated {
  commentId: string;
  noteId: string;
  createdAt: string;
}

export const zNoteCommentCreated: z.ZodType<NoteCommentCreated, NoteCommentCreated> = z.strictObject({
  commentId: zId,
  noteId: zId,
  createdAt: z.string(),
});

export interface NoteCommentUpdate {
  commentId: string;
  body: string;
  sectionHeading?: string | null | undefined;
  mentionedUserIds?: string[] | undefined;
}

export const zNoteCommentUpdate: z.ZodType<NoteCommentUpdate, NoteCommentUpdate> = z.strictObject({
  commentId: zId,
  body: z.string().trim().min(1).max(NOTE_COMMENT_BODY_MAX),
  sectionHeading: z.string().trim().max(NOTE_COMMENT_SECTION_HEADING_MAX).nullable().optional(),
  mentionedUserIds: z.array(zId).max(NOTE_COMMENT_MENTIONS_MAX).optional(),
});

export interface NoteCommentUpdated {
  commentId: string;
  updatedAt: string;
}

export const zNoteCommentUpdated: z.ZodType<NoteCommentUpdated, NoteCommentUpdated> = z.strictObject({
  commentId: zId,
  updatedAt: z.string(),
});

export interface NoteCommentResolve {
  commentId: string;
  resolved: boolean;
}

export const zNoteCommentResolve: z.ZodType<NoteCommentResolve, NoteCommentResolve> = z.strictObject({
  commentId: zId,
  resolved: z.boolean(),
});

export interface NoteCommentResolved {
  commentId: string;
  resolved: boolean;
  resolvedAt: string | null;
}

export const zNoteCommentResolved: z.ZodType<NoteCommentResolved, NoteCommentResolved> = z.strictObject({
  commentId: zId,
  resolved: z.boolean(),
  resolvedAt: z.string().nullable(),
});

export interface NoteCommentDelete {
  commentId: string;
}

export const zNoteCommentDelete: z.ZodType<NoteCommentDelete, NoteCommentDelete> = z.strictObject({
  commentId: zId,
});

export interface NoteCommentDeleted {
  commentId: string;
  deleted: true;
}

export const zNoteCommentDeleted: z.ZodType<NoteCommentDeleted, NoteCommentDeleted> = z.strictObject({
  commentId: zId,
  deleted: z.literal(true),
});

export interface NoteSopAcknowledgeInput {
  noteId: string;
  revision?: number | undefined;
}

export const zNoteSopAcknowledgeInput: z.ZodType<NoteSopAcknowledgeInput, NoteSopAcknowledgeInput> = z.strictObject({
  noteId: zId,
  revision: z.number().int().min(1).optional(),
});

export interface NoteSopAcknowledged {
  noteId: string;
  acknowledgedRevision: number;
  acknowledgedAt: string;
}

export const zNoteSopAcknowledged: z.ZodType<NoteSopAcknowledged, NoteSopAcknowledged> = z.strictObject({
  noteId: zId,
  acknowledgedRevision: z.number().int().min(1),
  acknowledgedAt: z.string(),
});

export interface NoteSopAckSummaryInput {
  noteId: string;
}

export const zNoteSopAckSummaryInput: z.ZodType<NoteSopAckSummaryInput, NoteSopAckSummaryInput> = z.strictObject({
  noteId: zId,
});

export interface NoteSopMyAck {
  acknowledgedRevision: number | null;
  acknowledgedAt: string | null;
  status: NoteSopAckStatus;
}

export const zNoteSopMyAck: z.ZodType<NoteSopMyAck, NoteSopMyAck> = z.strictObject({
  acknowledgedRevision: z.number().int().min(1).nullable(),
  acknowledgedAt: z.string().nullable(),
  status: z.enum(NOTE_SOP_ACK_STATUSES),
});

export interface NoteSopAckMemberItem {
  userId: string;
  name: string | null;
  role: string;
  status: NoteSopAckStatus;
  acknowledgedRevision: number | null;
  acknowledgedAt: string | null;
}

export const zNoteSopAckMemberItem: z.ZodType<NoteSopAckMemberItem, NoteSopAckMemberItem> = z.strictObject({
  userId: zId,
  name: z.string().nullable(),
  role: z.string(),
  status: z.enum(NOTE_SOP_ACK_STATUSES),
  acknowledgedRevision: z.number().int().min(1).nullable(),
  acknowledgedAt: z.string().nullable(),
});

export interface NoteSopAckSummary {
  noteId: string;
  currentRevision: number;
  totalMembers: number;
  acknowledgedCurrentCount: number;
  acknowledgedOutdatedCount: number;
  pendingCount: number;
  myAck: NoteSopMyAck | null;
  members?: NoteSopAckMemberItem[] | undefined;
}

export const zNoteSopAckSummary: z.ZodType<NoteSopAckSummary, NoteSopAckSummary> = z.strictObject({
  noteId: zId,
  currentRevision: z.number().int().min(1),
  totalMembers: z.number().int().min(0),
  acknowledgedCurrentCount: z.number().int().min(0),
  acknowledgedOutdatedCount: z.number().int().min(0),
  pendingCount: z.number().int().min(0),
  myAck: zNoteSopMyAck.nullable(),
  members: z.array(zNoteSopAckMemberItem).optional(),
});

export interface NoteSopGovernanceListInput {
  noteIds?: string[] | undefined;
}

export const zNoteSopGovernanceListInput: z.ZodType<NoteSopGovernanceListInput, NoteSopGovernanceListInput> = z.strictObject({
  noteIds: z.array(zId).max(NOTE_GOVERNANCE_LIST_LIMIT).optional(),
});

export interface NoteSopGovernanceItem {
  noteId: string;
  ackCurrentCount: number;
  ackOutdatedCount: number;
  ackTotalMembers: number;
  myAckStatus: NoteSopGovernanceAckStatus;
  openCommentCount: number;
  resolvedCommentCount: number;
}

export const zNoteSopGovernanceItem: z.ZodType<NoteSopGovernanceItem, NoteSopGovernanceItem> = z.strictObject({
  noteId: zId,
  ackCurrentCount: z.number().int().min(0),
  ackOutdatedCount: z.number().int().min(0),
  ackTotalMembers: z.number().int().min(0),
  myAckStatus: z.enum(NOTE_SOP_GOVERNANCE_ACK_STATUSES),
  openCommentCount: z.number().int().min(0),
  resolvedCommentCount: z.number().int().min(0),
});

// Wave 21A Slice 1 (#9088, Refs #9087): RLS-safe batch embed resolver for live Task & Project cards inside notes.
export const NOTE_EMBED_MAX_IDS = 50;
export const NOTE_EMBED_PROJECT_PREVIEW_TASKS_MAX = 5;
export const NOTE_EMBED_TASK_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type NoteEmbedTaskPriority = (typeof NOTE_EMBED_TASK_PRIORITIES)[number];
export type NoteEmbedTaskStatus = z.infer<typeof zTaskStatus>;

const NOTE_EMBED_PROJECT_STATUSES = ['active', 'on_hold', 'done', 'archived'] as const satisfies readonly ProjectStatus[];
const NOTE_EMBED_PROJECT_HEALTH_STATUSES = ['on_track', 'at_risk', 'off_track'] as const satisfies readonly ProjectHealthStatus[];

export interface NoteEmbedsResolveInput {
  taskIds?: string[] | undefined;
  projectIds?: string[] | undefined;
}

export interface NoteEmbedsResolveParsed {
  taskIds: string[];
  projectIds: string[];
}

export const zNoteEmbedsResolveInput: z.ZodType<NoteEmbedsResolveParsed, NoteEmbedsResolveInput> = z.strictObject({
  taskIds: z.array(zId).max(NOTE_EMBED_MAX_IDS).default([]),
  projectIds: z.array(zId).max(NOTE_EMBED_MAX_IDS).default([]),
});

export interface NoteEmbeddedTask {
  id: string;
  title: string;
  status: NoteEmbedTaskStatus;
  due: string | null;
  priority: NoteEmbedTaskPriority | null;
  taskKey: string | null;
  assigneeName: string | null;
  projectId: string | null;
  projectName: string | null;
  canEditStatus: boolean;
}

export const zNoteEmbeddedTask: z.ZodType<NoteEmbeddedTask, NoteEmbeddedTask> = z.strictObject({
  id: zId,
  title: z.string(),
  status: zTaskStatus,
  due: z.string().nullable(),
  priority: z.enum(NOTE_EMBED_TASK_PRIORITIES).nullable(),
  taskKey: z.string().nullable(),
  assigneeName: z.string().nullable(),
  projectId: zId.nullable(),
  projectName: z.string().nullable(),
  canEditStatus: z.boolean(),
});

export interface NoteEmbeddedProjectPreviewTask {
  id: string;
  title: string;
  status: NoteEmbedTaskStatus;
  priority: NoteEmbedTaskPriority | null;
  due: string | null;
}

export const zNoteEmbeddedProjectPreviewTask: z.ZodType<NoteEmbeddedProjectPreviewTask, NoteEmbeddedProjectPreviewTask> =
  z.strictObject({
    id: zId,
    title: z.string(),
    status: zTaskStatus,
    priority: z.enum(NOTE_EMBED_TASK_PRIORITIES).nullable(),
    due: z.string().nullable(),
  });

export interface NoteEmbeddedProject {
  id: string;
  name: string;
  status: ProjectStatus;
  healthStatus: ProjectHealthStatus | null;
  targetOn: string | null;
  openTaskCount: number;
  doneTaskCount: number;
  totalTaskCount: number;
  previewTasks: NoteEmbeddedProjectPreviewTask[];
}

export const zNoteEmbeddedProject: z.ZodType<NoteEmbeddedProject, NoteEmbeddedProject> = z.strictObject({
  id: zId,
  name: z.string(),
  status: z.enum(NOTE_EMBED_PROJECT_STATUSES),
  healthStatus: z.enum(NOTE_EMBED_PROJECT_HEALTH_STATUSES).nullable(),
  targetOn: z.string().nullable(),
  openTaskCount: z.number().int().nonnegative(),
  doneTaskCount: z.number().int().nonnegative(),
  totalTaskCount: z.number().int().nonnegative(),
  previewTasks: z.array(zNoteEmbeddedProjectPreviewTask).max(NOTE_EMBED_PROJECT_PREVIEW_TASKS_MAX),
});

export interface NoteEmbedsResolveOutput {
  tasks: Record<string, NoteEmbeddedTask | null>;
  projects: Record<string, NoteEmbeddedProject | null>;
}

export const zNoteEmbedsResolveOutput: z.ZodType<NoteEmbedsResolveOutput, NoteEmbedsResolveOutput> = z.strictObject({
  tasks: z.record(z.string(), zNoteEmbeddedTask.nullable()),
  projects: z.record(z.string(), zNoteEmbeddedProject.nullable()),
});

export interface ProjectEmbedTaskMeta {
  taskId: string;
  projectId: string;
  projectName: string;
  priority: NoteEmbedTaskPriority | null;
  taskKey: string | null;
}

export interface ProjectEmbedsResolveResult {
  tasks: ProjectEmbedTaskMeta[];
  projects: NoteEmbeddedProject[];
}

// Wave 23 Slice 3 (#9410, Refs #9407): Instant meeting transcript drop (.vtt/.srt/raw) into Notes with @Vy proposal.
export const NOTE_TRANSCRIPT_SOURCE_FORMATS = ['auto', 'vtt', 'srt', 'txt'] as const;
export type NoteTranscriptSourceFormat = (typeof NOTE_TRANSCRIPT_SOURCE_FORMATS)[number];
export const NOTE_TRANSCRIPT_DETECTED_FORMATS = ['vtt', 'srt', 'txt'] as const;
export type NoteTranscriptDetectedFormat = (typeof NOTE_TRANSCRIPT_DETECTED_FORMATS)[number];

export const NOTE_TRANSCRIPT_MAX_BYTES = 120_000;
export const NOTE_TRANSCRIPT_MAX_CHARS = 120_000;
export const NOTE_TRANSCRIPT_SUMMARY_CHARS_MAX = 1_500;
export const NOTE_TRANSCRIPT_BULLETS_MAX = 8;
export const NOTE_TRANSCRIPT_DECISIONS_MAX = 8;
export const NOTE_TRANSCRIPT_BULLET_CHARS_MAX = 300;
export const NOTE_TRANSCRIPT_SPEAKERS_MAX = 30;
export const NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX = 60;
export const NOTE_TRANSCRIPT_ACTION_ITEMS_MAX = 20;
export const NOTE_TRANSCRIPT_ACTION_TITLE_MAX = 300;

export interface NoteTranscriptProposeInput {
  transcript: string;
  titleHint?: string | undefined;
  format?: NoteTranscriptSourceFormat | undefined;
  timeZone?: string | undefined;
  language?: NoteAiLanguage | undefined;
}

export interface NoteTranscriptProposeParsed {
  transcript: string;
  titleHint?: string | undefined;
  format: NoteTranscriptSourceFormat;
  timeZone: string;
  language: NoteAiLanguage;
}

export const zNoteTranscriptProposeInput: z.ZodType<NoteTranscriptProposeParsed, NoteTranscriptProposeInput> =
  z.strictObject({
    transcript: z.string().min(1).max(NOTE_TRANSCRIPT_MAX_CHARS),
    titleHint: z.string().trim().max(NOTE_TITLE_MAX).optional(),
    format: z.enum(NOTE_TRANSCRIPT_SOURCE_FORMATS).default('auto'),
    timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
    language: zNoteAiLanguage.default('vi'),
  });

export interface NoteTranscriptActionItemProposal {
  title: string;
  speaker: string | null;
  dueOn: string | null;
}

export const zNoteTranscriptActionItemProposal: z.ZodType<
  NoteTranscriptActionItemProposal,
  NoteTranscriptActionItemProposal
> = z.strictObject({
  title: z.string().min(1).max(NOTE_TRANSCRIPT_ACTION_TITLE_MAX),
  speaker: z.string().max(NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX).nullable(),
  dueOn: zDay.nullable(),
});

export interface NoteTranscriptProposal {
  detectedFormat: NoteTranscriptDetectedFormat;
  title: string;
  summary: string;
  bullets: string[];
  decisions: string[];
  speakers: string[];
  actionItems: NoteTranscriptActionItemProposal[];
}

export const zNoteTranscriptProposal: z.ZodType<NoteTranscriptProposal, NoteTranscriptProposal> = z.strictObject({
  detectedFormat: z.enum(NOTE_TRANSCRIPT_DETECTED_FORMATS),
  title: z.string().min(1).max(NOTE_TITLE_MAX),
  summary: z.string().max(NOTE_TRANSCRIPT_SUMMARY_CHARS_MAX),
  bullets: z.array(z.string().max(NOTE_TRANSCRIPT_BULLET_CHARS_MAX)).max(NOTE_TRANSCRIPT_BULLETS_MAX),
  decisions: z.array(z.string().max(NOTE_TRANSCRIPT_BULLET_CHARS_MAX)).max(NOTE_TRANSCRIPT_DECISIONS_MAX),
  speakers: z.array(z.string().max(NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX)).max(NOTE_TRANSCRIPT_SPEAKERS_MAX),
  actionItems: z.array(zNoteTranscriptActionItemProposal).max(NOTE_TRANSCRIPT_ACTION_ITEMS_MAX),
});

export interface NoteTranscriptProposeResult {
  source: 'deterministic' | 'ai';
  fallbackReason: string | null;
  proposal: NoteTranscriptProposal;
}

export const zNoteTranscriptProposeResult: z.ZodType<NoteTranscriptProposeResult, NoteTranscriptProposeResult> =
  z.strictObject({
    source: z.enum(['deterministic', 'ai']),
    fallbackReason: z.string().nullable(),
    proposal: zNoteTranscriptProposal,
  });

// Wave 29A Slice 1 (#9782, Refs #9780): Multi-day capacity engine, free windows, and atomic batch timeblock API.
// Explicit ZodType annotations keep kernel-contract .d.ts declaration RSS lean.
export const TODO_TIMEBLOCK_BATCH_ITEMS_MAX = 20;
export const TODO_TIMEBLOCK_BATCH_TASK_BLOCKS_MAX = 10;
export const TODO_TIMEBLOCK_BATCH_SKIP_CODES = [
  'NOT_FOUND',
  'IN_TRASH',
  'NOT_OPEN',
  'REVISION_CONFLICT',
  'TASK_NOT_FOUND',
] as const;
export type TodoTimeblockBatchSkipCode = (typeof TODO_TIMEBLOCK_BATCH_SKIP_CODES)[number];

export interface TodoTimeblockBatchItemInput {
  todoId: string;
  revision?: number | undefined;
  dueOn: string;
  dueTime: string;
  durationMinutes: number;
  timeZone?: string | undefined;
}

export interface TodoTimeblockBatchItem {
  todoId: string;
  revision?: number | undefined;
  dueOn: string;
  dueTime: string;
  durationMinutes: number;
  timeZone: string;
}

const zTodoTimeblockBatchItem: z.ZodType<TodoTimeblockBatchItem, TodoTimeblockBatchItemInput> = z.strictObject({
  todoId: zId,
  revision: z.number().int().positive().optional(),
  dueOn: zDay,
  dueTime: zTime,
  durationMinutes: zTodoDurationMinutes,
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});

export interface TodoTimeblockBatchTaskFocusBlockInput {
  taskId: string;
  title: string;
  dueOn: string;
  dueTime: string;
  durationMinutes: number;
  timeZone?: string | undefined;
}

export interface TodoTimeblockBatchTaskFocusBlock {
  taskId: string;
  title: string;
  dueOn: string;
  dueTime: string;
  durationMinutes: number;
  timeZone: string;
}

const zTodoTimeblockBatchTaskFocusBlock: z.ZodType<
  TodoTimeblockBatchTaskFocusBlock,
  TodoTimeblockBatchTaskFocusBlockInput
> = z.strictObject({
  taskId: zId,
  title: zTodoTitle,
  dueOn: zDay,
  dueTime: zTime,
  durationMinutes: zTodoDurationMinutes,
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});

export interface TodoTimeblockBatchInput {
  items?: TodoTimeblockBatchItemInput[] | undefined;
  taskFocusBlocks?: TodoTimeblockBatchTaskFocusBlockInput[] | undefined;
}

export interface TodoTimeblockBatchParsed {
  items: TodoTimeblockBatchItem[];
  taskFocusBlocks: TodoTimeblockBatchTaskFocusBlock[];
}

export const zTodoTimeblockBatch: z.ZodType<TodoTimeblockBatchParsed, TodoTimeblockBatchInput> = z
  .strictObject({
    items: z.array(zTodoTimeblockBatchItem).max(TODO_TIMEBLOCK_BATCH_ITEMS_MAX).default([]),
    taskFocusBlocks: z.array(zTodoTimeblockBatchTaskFocusBlock).max(TODO_TIMEBLOCK_BATCH_TASK_BLOCKS_MAX).default([]),
  })
  .superRefine((v, ctx) => {
    if (v.items.length === 0 && v.taskFocusBlocks.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'At least one todo item or task focus block is required',
      });
    }
    const seen = new Set<string>();
    for (let i = 0; i < v.items.length; i += 1) {
      const key = v.items[i]!.todoId.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', i, 'todoId'],
          message: 'Duplicate todoId in batch timeblock request',
        });
      }
      seen.add(key);
    }
  });

export interface TodoTimeblockBatchAppliedItem {
  todoId: string;
  revision: number;
  calendarEventId: string;
  dueOn: string;
  dueTime: string;
  durationMinutes: number;
  timeZone: string;
}

const zTodoTimeblockBatchAppliedItem: z.ZodType<TodoTimeblockBatchAppliedItem, TodoTimeblockBatchAppliedItem> =
  z.strictObject({
    todoId: zId,
    revision: z.number().int().positive(),
    calendarEventId: zId,
    dueOn: zDay,
    dueTime: zTime,
    durationMinutes: zTodoDurationMinutes,
    timeZone: zTimeZone,
  });

export interface TodoTimeblockBatchCreatedFocusTodo {
  todoId: string;
  taskId: string;
  revision: number;
  calendarEventId: string;
  dueOn: string;
  dueTime: string;
  durationMinutes: number;
  timeZone: string;
}

const zTodoTimeblockBatchCreatedFocusTodo: z.ZodType<
  TodoTimeblockBatchCreatedFocusTodo,
  TodoTimeblockBatchCreatedFocusTodo
> = z.strictObject({
  todoId: zId,
  taskId: zId,
  revision: z.number().int().positive(),
  calendarEventId: zId,
  dueOn: zDay,
  dueTime: zTime,
  durationMinutes: zTodoDurationMinutes,
  timeZone: zTimeZone,
});

export interface TodoTimeblockBatchSkippedItem {
  id: string;
  code: TodoTimeblockBatchSkipCode;
}

const zTodoTimeblockBatchSkippedItem: z.ZodType<TodoTimeblockBatchSkippedItem, TodoTimeblockBatchSkippedItem> =
  z.strictObject({
    id: zId,
    code: z.enum(TODO_TIMEBLOCK_BATCH_SKIP_CODES),
  });

export interface TodoTimeblockBatchResult {
  applied: TodoTimeblockBatchAppliedItem[];
  createdFocusTodos: TodoTimeblockBatchCreatedFocusTodo[];
  skipped: TodoTimeblockBatchSkippedItem[];
}

export const zTodoTimeblockBatchResult: z.ZodType<TodoTimeblockBatchResult, TodoTimeblockBatchResult> = z.strictObject({
  applied: z.array(zTodoTimeblockBatchAppliedItem),
  createdFocusTodos: z.array(zTodoTimeblockBatchCreatedFocusTodo),
  skipped: z.array(zTodoTimeblockBatchSkippedItem),
});

export const MY_WORK_WEEK_CAPACITY_MAX_DAYS = 7;
export const MY_WORK_DAY_CAPACITY_STATUSES = ['free', 'balanced', 'tight', 'overloaded', 'off_day'] as const;
export type MyWorkDayCapacityStatus = (typeof MY_WORK_DAY_CAPACITY_STATUSES)[number];

export interface MyWorkWeekCapacityInput {
  fromDay: string;
  days?: number | undefined;
  timeZone?: string | undefined;
  skipVietnamHolidays?: boolean | undefined;
}

export interface MyWorkWeekCapacityParsed {
  fromDay: string;
  days: number;
  timeZone: string;
  skipVietnamHolidays: boolean;
}

export const zMyWorkWeekCapacityInput: z.ZodType<MyWorkWeekCapacityParsed, MyWorkWeekCapacityInput> = z.strictObject({
  fromDay: zDay,
  days: z.number().int().min(1).max(MY_WORK_WEEK_CAPACITY_MAX_DAYS).default(MY_WORK_WEEK_CAPACITY_MAX_DAYS),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  skipVietnamHolidays: z.boolean().default(true),
});

export interface MyWorkDayCapacity {
  day: string;
  holidayName: string | null;
  workingMinutes: number;
  externalBusyMinutes: number;
  plannedTodoMinutes: number;
  availableFocusMinutes: number;
  utilizationPct: number;
  status: MyWorkDayCapacityStatus;
  freeWindows: TodoPlanFreeWindow[];
}

export const zMyWorkDayCapacity: z.ZodType<MyWorkDayCapacity, MyWorkDayCapacity> = z.strictObject({
  day: zDay,
  holidayName: z.string().nullable(),
  workingMinutes: z.number().int().nonnegative(),
  externalBusyMinutes: z.number().int().nonnegative(),
  plannedTodoMinutes: z.number().int().nonnegative(),
  availableFocusMinutes: z.number().int().nonnegative(),
  utilizationPct: z.number().int().nonnegative(),
  status: z.enum(MY_WORK_DAY_CAPACITY_STATUSES),
  freeWindows: z.array(zTodoPlanFreeWindow),
});

export interface MyWorkWeekCapacityTotals {
  workingMinutes: number;
  externalBusyMinutes: number;
  plannedTodoMinutes: number;
  availableFocusMinutes: number;
  overloadedDays: number;
}

const zMyWorkWeekCapacityTotals: z.ZodType<MyWorkWeekCapacityTotals, MyWorkWeekCapacityTotals> = z.strictObject({
  workingMinutes: z.number().int().nonnegative(),
  externalBusyMinutes: z.number().int().nonnegative(),
  plannedTodoMinutes: z.number().int().nonnegative(),
  availableFocusMinutes: z.number().int().nonnegative(),
  overloadedDays: z.number().int().nonnegative(),
});

export interface MyWorkWeekCapacityResult {
  fromDay: string;
  toDay: string;
  timeZone: string;
  workingHoursSaved: boolean;
  days: MyWorkDayCapacity[];
  totals: MyWorkWeekCapacityTotals;
}

export const zMyWorkWeekCapacityResult: z.ZodType<MyWorkWeekCapacityResult, MyWorkWeekCapacityResult> = z.strictObject({
  fromDay: zDay,
  toDay: zDay,
  timeZone: zTimeZone,
  workingHoursSaved: z.boolean(),
  days: z.array(zMyWorkDayCapacity),
  totals: zMyWorkWeekCapacityTotals,
});

// Wave 29A Slice 3 (#9784, Refs #9780): Metered @Vy Weekly Focus Planner with 100% deterministic AI-off fallback.
// Explicit ZodType annotations keep kernel-contract .d.ts declaration RSS lean.
const WEEKLY_FOCUS_PLAN_AI_STATES = ['vy', 'off', 'budget', 'unavailable'] as const;
export type WeeklyFocusPlanAiState = (typeof WEEKLY_FOCUS_PLAN_AI_STATES)[number];

const WEEKLY_FOCUS_PLAN_BLOCK_KINDS = ['todo', 'task'] as const;
export type WeeklyFocusPlanBlockKind = (typeof WEEKLY_FOCUS_PLAN_BLOCK_KINDS)[number];

export interface WeeklyFocusPlanInput {
  startDay?: string | undefined;
  days?: number | undefined;
  timeZone?: string | undefined;
  language?: NoteAiLanguage | undefined;
  skipVietnamHolidays?: boolean | undefined;
}

export interface WeeklyFocusPlanParsed {
  startDay?: string | undefined;
  days: number;
  timeZone?: string | undefined;
  language: NoteAiLanguage;
  skipVietnamHolidays: boolean;
}

export const zWeeklyFocusPlanInput: z.ZodType<WeeklyFocusPlanParsed, WeeklyFocusPlanInput> = z.strictObject({
  startDay: zDay.optional(),
  days: z.number().int().min(1).max(MY_WORK_WEEK_CAPACITY_MAX_DAYS).default(MY_WORK_WEEK_CAPACITY_MAX_DAYS),
  timeZone: zTimeZone.optional(),
  language: zNoteAiLanguage.default('vi'),
  skipVietnamHolidays: z.boolean().default(true),
});

export interface WeeklyFocusPlanBlock {
  kind: WeeklyFocusPlanBlockKind;
  id: string;
  title: string;
  day: string;
  startTime: string;
  durationMinutes: number;
  reason: string;
  priority: TodoPriority | null;
  dueOn: string | null;
  overdue: boolean;
  revision: number | null;
  projectId: string | null;
  projectName: string | null;
}

const zWeeklyFocusPlanBlock: z.ZodType<WeeklyFocusPlanBlock, WeeklyFocusPlanBlock> = z.strictObject({
  kind: z.enum(WEEKLY_FOCUS_PLAN_BLOCK_KINDS),
  id: zId,
  title: z.string(),
  day: zDay,
  startTime: zTime,
  durationMinutes: zTodoDurationMinutes,
  reason: z.string(),
  priority: zTodoPriority.nullable(),
  dueOn: zDay.nullable(),
  overdue: z.boolean(),
  revision: z.number().int().positive().nullable(),
  projectId: zId.nullable(),
  projectName: z.string().nullable(),
});

export interface WeeklyFocusPlanReschedule {
  todoId: string;
  title: string;
  currentDueOn: string | null;
  dueOn: string;
  reason: string;
  revision: number;
}

const zWeeklyFocusPlanReschedule: z.ZodType<WeeklyFocusPlanReschedule, WeeklyFocusPlanReschedule> = z.strictObject({
  todoId: zId,
  title: z.string(),
  currentDueOn: zDay.nullable(),
  dueOn: zDay,
  reason: z.string(),
  revision: z.number().int().positive(),
});

export interface WeeklyFocusPlanResult {
  ai: WeeklyFocusPlanAiState;
  tainted: boolean;
  runId: string | null;
  today: string;
  startDay: string;
  toDay: string;
  timeZone: string;
  days: MyWorkDayCapacity[];
  summary: string;
  blocks: WeeklyFocusPlanBlock[];
  reschedules: WeeklyFocusPlanReschedule[];
  dropped: number;
}

export const zWeeklyFocusPlanResult: z.ZodType<WeeklyFocusPlanResult, WeeklyFocusPlanResult> = z.strictObject({
  ai: z.enum(WEEKLY_FOCUS_PLAN_AI_STATES),
  tainted: z.boolean(),
  runId: zId.nullable(),
  today: zDay,
  startDay: zDay,
  toDay: zDay,
  timeZone: zTimeZone,
  days: z.array(zMyWorkDayCapacity),
  summary: z.string(),
  blocks: z.array(zWeeklyFocusPlanBlock),
  reschedules: z.array(zWeeklyFocusPlanReschedule),
  dropped: z.number().int().min(0),
});
