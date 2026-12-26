// SPDX-License-Identifier: AGPL-3.0-only
// Zero-friction Project Migration Importer (#11625): pure isomorphic parsers (Trello JSON, Asana JSON/CSV,
// CSV/TSV/spreadsheet paste), VI/EN header & status/priority normalization, formula-injection neutralization,
// rejects CSV builder, and strict Zod RPC contracts. Zero external parser dependencies.
import { z } from 'zod';
import { DEFAULT_TIME_ZONE, zTimeZone, zonedDate } from './calendar.ts';
import {
  PROJECT_COLUMNS_MAX,
  PROJECT_COLUMN_NAME_MAX,
  PROJECT_DESCRIPTION_MAX,
  PROJECT_LABELS_MAX,
  PROJECT_LABEL_NAME_MAX,
  PROJECT_NAME_MAX,
  PROJECT_TASK_LABELS_MAX,
  PROJECT_TASK_TITLE_MAX,
  zProjectColumnColor,
  zProjectColumnName,
  zProjectLabelColorToken,
  zProjectTaskPriority,
  zProjectVisibility,
  type ProjectColumnColor,
  type ProjectLabelColorToken,
  type ProjectTaskPriority,
} from './projects.ts';
import {
  TASK_CHECKLIST_STEP_MAX,
  TASK_CHECKLIST_STEPS_MAX,
  isCalendarDate,
  zId,
  zLocalDate,
  zTaskChecklist,
  type TaskChecklistStep,
} from './schemas.ts';

export const PROJECT_IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const PROJECT_IMPORT_MAX_PASTE_BYTES = 512 * 1024;
export const PROJECT_IMPORT_MAX_TASKS = 200;
export const PROJECT_IMPORT_MAX_COLUMNS = PROJECT_COLUMNS_MAX;
export const PROJECT_IMPORT_MAX_LABELS = PROJECT_LABELS_MAX;
export const PROJECT_IMPORT_MAX_TASK_LABELS = PROJECT_TASK_LABELS_MAX;
export const PROJECT_IMPORT_MAX_CHECKLIST_STEPS = TASK_CHECKLIST_STEPS_MAX;
export const PROJECT_IMPORT_CHECKLIST_STEP_MAX = TASK_CHECKLIST_STEP_MAX;
export const PROJECT_IMPORT_TITLE_MAX = PROJECT_TASK_TITLE_MAX;
export const PROJECT_IMPORT_DESCRIPTION_MAX = 10_000;
export const PROJECT_IMPORT_COLUMN_NAME_MAX = PROJECT_COLUMN_NAME_MAX;
export const PROJECT_IMPORT_LABEL_NAME_MAX = PROJECT_LABEL_NAME_MAX;
export const PROJECT_IMPORT_PROJECT_NAME_MAX = PROJECT_NAME_MAX;

export const PROJECT_IMPORT_FORMATS = [
  'trello_json',
  'asana_json',
  'asana_csv',
  'csv',
  'tsv',
  'xlsx',
  'paste',
] as const;
export type ProjectImportFormat = (typeof PROJECT_IMPORT_FORMATS)[number];
export const zProjectImportFormat = z.enum(PROJECT_IMPORT_FORMATS);

export const PROJECT_IMPORT_STATUSES = ['todo', 'in_progress', 'in_review', 'done'] as const;
export type ProjectImportStatus = (typeof PROJECT_IMPORT_STATUSES)[number];
export const zProjectImportStatus = z.enum(PROJECT_IMPORT_STATUSES);

export const PROJECT_IMPORT_TABULAR_FIELDS = [
  'title',
  'description',
  'status',
  'column',
  'dueOn',
  'priority',
  'labels',
  'assignee',
  'checklist',
] as const;
export type ProjectImportTabularField = (typeof PROJECT_IMPORT_TABULAR_FIELDS)[number];

export const PROJECT_IMPORT_REJECT_REASONS = [
  'MISSING_TITLE',
  'INVALID_TITLE',
  'INVALID_DUE_DATE',
  'DUPLICATE_TITLE',
  'BATCH_LIMIT_EXCEEDED',
  'ARCHIVED_CARD',
] as const;
export type ProjectImportRejectReason = (typeof PROJECT_IMPORT_REJECT_REASONS)[number];
export const zProjectImportRejectReason = z.enum(PROJECT_IMPORT_REJECT_REASONS);

export interface ProjectImportRejectedRow {
  rowNo: number;
  title: string;
  reasonCode: ProjectImportRejectReason;
  detail?: string | undefined;
}

export interface ProjectImportColumnSpec {
  name: string;
  taskStatus: ProjectImportStatus;
  color: ProjectColumnColor;
}

export interface ProjectImportLabelSpec {
  name: string;
  colorToken: ProjectLabelColorToken;
}

export interface ProjectImportTaskDraft {
  rowNo: number;
  title: string;
  description: string | null;
  status: ProjectImportStatus;
  rawStatusLabel: string | null;
  columnName: string | null;
  dueOn: string | null;
  priority: ProjectTaskPriority;
  labels: string[];
  assigneeHint: string | null;
  checklist: TaskChecklistStep[];
}

export type ProjectImportParseErrorCode =
  | 'FILE_TOO_LARGE'
  | 'PASTE_TOO_LARGE'
  | 'INVALID_FILE'
  | 'INVALID_JSON'
  | 'UNSUPPORTED_JSON'
  | 'UNTERMINATED_QUOTES'
  | 'EMPTY_INPUT';

export interface ProjectImportStructuredSuccess {
  ok: true;
  kind: 'structured';
  format: 'trello_json' | 'asana_json';
  suggestedProjectName: string | null;
  suggestedDescription: string | null;
  columns: ProjectImportColumnSpec[];
  labels: ProjectImportLabelSpec[];
  tasks: ProjectImportTaskDraft[];
  rejectedRows: ProjectImportRejectedRow[];
  warnings: string[];
}

export interface ProjectImportTabularSuccess {
  ok: true;
  kind: 'tabular';
  format: 'asana_csv' | 'csv' | 'tsv' | 'xlsx' | 'paste';
  suggestedProjectName: string | null;
  headers: string[];
  rows: string[][];
  columnMapping: Record<string, string>;
  warnings: string[];
}

export interface ProjectImportParseFailure {
  ok: false;
  code: ProjectImportParseErrorCode;
  detail: string;
}

export type ProjectImportParseResult =
  | ProjectImportStructuredSuccess
  | ProjectImportTabularSuccess
  | ProjectImportParseFailure;

// ---------------------------------------------------------------------------
// Text folding, control-char stripping, and normalization helpers
// ---------------------------------------------------------------------------

function stripControlChars(value: string, keepNewlines = false): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (keepNewlines && (code === 0x09 || code === 0x0a)) {
      out += value[i] as string;
      continue;
    }
    if (code <= 0x1f || code === 0x7f) continue;
    out += value[i] as string;
  }
  return out;
}

// Slices up to maxLen UTF-16 code units without splitting a surrogate pair (PostgreSQL jsonb rejects lone surrogates).
function safeSlice(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  const cut = value.slice(0, maxLen);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return cut.slice(0, -1);
  }
  return cut;
}

function cleanSingleLine(value: string, maxLen: number): string {
  return safeSlice(stripControlChars(value.replace(/\s+/g, ' ').trim(), false), maxLen).trim();
}

function cleanMultiline(value: string, maxLen: number): string | null {
  const normalized = stripControlChars(value.replace(/\r\n?/g, '\n'), true).trim();
  if (!normalized) return null;
  return safeSlice(normalized, maxLen).trim() || null;
}

// Removes Vietnamese diacritics, folds d-stroke, lowercases, and collapses punctuation to single spaces.
export function foldProjectImportHeader(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Preserves diacritics (e.g. "Đặt bàn" vs "Đặt bán"), symbols ("C++" vs "C#"), and non-Latin scripts
// while normalizing Unicode composition (NFC), case, and internal whitespace for duplicate detection.
export function projectImportTitleKey(title: string): string {
  return title.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function inferImportTaskStatus(raw: string | null | undefined): ProjectImportStatus {
  if (!raw) return 'todo';
  const folded = foldProjectImportHeader(raw);
  if (!folded) return 'todo';

  // Guard negated forms (VI/EN) before checking positive completion or progress words
  // so statuses like "Chưa hoàn thành", "Not done", "Not completed", or "Undone" stay "todo".
  if (
    /^(chua|khong|not|non)\b/.test(folded) ||
    /^(undone|incomplete|incompleted|unfinished|unstarted|unresolved|unclosed)$/.test(folded) ||
    /\b(chua|khong|not)\s+(hoan thanh|xong|done|completed|complete|finished|started)\b/.test(folded)
  ) {
    return 'todo';
  }

  // Completed review/acceptance phrases ("Đã nghiệm thu", "Đã review xong") are done, not in_review.
  if (
    /^da\s+(nghiem thu|review|kiem tra|duyet)\b/.test(folded) ||
    /\b(nghiem thu|review|kiem tra)\s+(xong|hoan thanh|hoan tat)\b/.test(folded)
  ) {
    return 'done';
  }

  if (
    folded === 'in review' ||
    folded === 'review' ||
    folded === 'reviewing' ||
    folded === 'qa' ||
    folded === 'testing' ||
    folded === 'test' ||
    folded === 'verify' ||
    folded === 'approval' ||
    folded === 'pending approval' ||
    folded === 'cho duyet' ||
    folded === 'kiem tra' ||
    folded === 'duyet' ||
    folded === 'nghiem thu' ||
    /\b(review|cho duyet|nghiem thu)\b/.test(folded)
  ) {
    return 'in_review';
  }

  if (
    folded === 'in progress' ||
    folded === 'doing' ||
    folded === 'active' ||
    folded === 'working' ||
    folded === 'wip' ||
    folded === 'started' ||
    folded === 'ongoing' ||
    folded === 'waiting' ||
    folded === 'blocked' ||
    folded === 'dang lam' ||
    folded === 'dang thuc hien' ||
    folded === 'dang xu ly' ||
    folded === 'dang cho' ||
    folded === 'trien khai' ||
    /^(dang|sap|partially|almost|nearly)\b/.test(folded) ||
    /\b(in progress|doing|dang lam|dang thuc hien|partially completed|almost done)\b/.test(folded)
  ) {
    return 'in_progress';
  }

  // Guard future/prospective completion wording ("Cần hoàn thành", "Chờ hoàn thành", "To be completed", "Pending").
  if (
    /^(can|cho|se|to be|pending|planned|scheduled)\b/.test(folded) ||
    /\b(to be|can)\s+(hoan thanh|xong|done|completed|complete|finished)\b/.test(folded)
  ) {
    return 'todo';
  }

  if (
    folded === 'done' ||
    folded === 'completed' ||
    folded === 'complete' ||
    folded === 'closed' ||
    folded === 'finished' ||
    folded === 'shipped' ||
    folded === 'resolved' ||
    folded === 'xong' ||
    folded === 'hoan thanh' ||
    folded === 'hoan tat' ||
    folded === 'da xong' ||
    folded === 'da hoan thanh' ||
    folded === 'da dong' ||
    folded === 'da duyet' ||
    folded === 'ket thuc' ||
    folded === 'dong' ||
    folded === 'true' ||
    folded === 'yes' ||
    /\b(hoan thanh|hoan tat|da xong|da dong|da duyet|done|completed|finished)\b/.test(folded)
  ) {
    return 'done';
  }

  return 'todo';
}

export function defaultColumnColorForStatus(status: ProjectImportStatus): ProjectColumnColor {
  switch (status) {
    case 'in_progress':
      return 'primary';
    case 'in_review':
      return 'proposal';
    case 'done':
      return 'success';
    case 'todo':
    default:
      return 'neutral';
  }
}

export function normalizeImportPriority(raw: string | null | undefined): ProjectTaskPriority {
  if (!raw) return 'none';
  const folded = foldProjectImportHeader(raw);
  if (!folded) return 'none';
  if (
    folded === 'urgent' ||
    folded === 'critical' ||
    folded === 'p0' ||
    folded === 'highest' ||
    folded === 'blocker' ||
    folded === 'khan' ||
    folded === 'khan cap' ||
    folded === 'gap' ||
    folded === 'rat cao'
  ) {
    return 'urgent';
  }
  if (
    folded === 'high' ||
    folded === 'p1' ||
    folded === 'important' ||
    folded === 'cao' ||
    folded === 'quan trong'
  ) {
    return 'high';
  }
  if (
    folded === 'medium' ||
    folded === 'med' ||
    folded === 'normal' ||
    folded === 'p2' ||
    folded === 'trung binh' ||
    folded === 'binh thuong'
  ) {
    return 'medium';
  }
  if (folded === 'low' || folded === 'p3' || folded === 'minor' || folded === 'thap') {
    return 'low';
  }
  return 'none';
}

const MONTH_MAP: Readonly<Record<string, string>> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

// Accepts YYYY-MM-DD, ISO timestamps (converting UTC/offset instants into timeZone so midnight crossings
// stay on the right local day), DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, Excel serial numbers, and short English
// month strings ("May 15, 2026" or "15 May 2026"). Returns '' for blank, YYYY-MM-DD, or null if invalid.
export function normalizeImportDueDate(
  raw: string | null | undefined,
  timeZone: string = DEFAULT_TIME_ZONE,
): string | null {
  if (raw === null || raw === undefined) return '';
  const trimmed = cleanSingleLine(raw, 64);
  if (!trimmed) return '';

  // ISO timestamp with explicit Z or timezone offset: convert instant to target timeZone before taking local date.
  const isoWithTz = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(trimmed);
  if (isoWithTz) {
    if (!isCalendarDate(isoWithTz[1]!)) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return null;
    const localDate = zonedDate(timeZone, ms);
    return isCalendarDate(localDate) ? localDate : null;
  }

  // Date-only ISO / slash-YMD or naive local timestamp (YYYY-MM-DD, YYYY/MM/DD, with optional HH:mm...)
  const ymdPrefix = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:AM|PM))?)?$/i.exec(trimmed);
  if (ymdPrefix) {
    const iso = `${ymdPrefix[1]}-${ymdPrefix[2]!.padStart(2, '0')}-${ymdPrefix[3]!.padStart(2, '0')}`;
    return isCalendarDate(iso) ? iso : null;
  }

  // Vietnam / EU DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY with optional local time suffix (e.g. 15/06/2026 17:00)
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?)?$/i.exec(trimmed);
  if (dmy) {
    const dd = dmy[1]!.padStart(2, '0');
    const mm = dmy[2]!.padStart(2, '0');
    const yyyy = dmy[3]!;
    const iso = `${yyyy}-${mm}-${dd}`;
    if (isCalendarDate(iso)) return iso;
    // Fallback for US MM/DD/YYYY when first part is 1..12 and second part > 12.
    const altIso = `${yyyy}-${dd}-${mm}`;
    return isCalendarDate(altIso) ? altIso : null;
  }

  // Excel serial date number (e.g. 46123 = 2026-04-11, range 1970-01-01 .. 2099-12-31)
  if (/^\d{5}(?:\.\d+)?$/.test(trimmed)) {
    const serial = Math.floor(Number(trimmed));
    if (serial >= 25569 && serial <= 73050) {
      const dt = new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000);
      const iso = dt.toISOString().slice(0, 10);
      if (isCalendarDate(iso)) return iso;
    }
  }

  // "May 15, 2026" or "15 May 2026"
  const mdyText = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(trimmed);
  if (mdyText) {
    const mm = MONTH_MAP[mdyText[1]!.toLowerCase()];
    if (mm) {
      const iso = `${mdyText[3]}-${mm}-${mdyText[2]!.padStart(2, '0')}`;
      return isCalendarDate(iso) ? iso : null;
    }
  }
  const dmyText = /^(\d{1,2})\s+([A-Za-z]{3,9}),?\s+(\d{4})$/.exec(trimmed);
  if (dmyText) {
    const mm = MONTH_MAP[dmyText[2]!.toLowerCase()];
    if (mm) {
      const iso = `${dmyText[3]}-${mm}-${dmyText[1]!.padStart(2, '0')}`;
      return isCalendarDate(iso) ? iso : null;
    }
  }

  return null;
}

const TRELLO_COLOR_MAP: Readonly<Record<string, ProjectLabelColorToken>> = {
  green: 'label-green',
  green_dark: 'label-green',
  green_light: 'label-green',
  lime: 'label-green',
  lime_dark: 'label-green',
  lime_light: 'label-green',
  yellow: 'label-yellow',
  yellow_dark: 'label-yellow',
  yellow_light: 'label-yellow',
  orange: 'label-orange',
  orange_dark: 'label-orange',
  orange_light: 'label-orange',
  red: 'label-red',
  red_dark: 'label-red',
  red_light: 'label-red',
  purple: 'label-purple',
  purple_dark: 'label-purple',
  purple_light: 'label-purple',
  blue: 'label-blue',
  blue_dark: 'label-blue',
  blue_light: 'label-blue',
  sky: 'label-teal',
  sky_dark: 'label-teal',
  sky_light: 'label-teal',
  teal: 'label-teal',
  aqua: 'label-teal',
  pink: 'label-pink',
  pink_dark: 'label-pink',
  pink_light: 'label-pink',
  magenta: 'label-pink',
  black: 'neutral',
  black_dark: 'neutral',
  black_light: 'neutral',
};

function mapExternalLabelColor(raw: unknown): ProjectLabelColorToken {
  if (typeof raw !== 'string') return 'neutral';
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.hasOwn(TRELLO_COLOR_MAP, key)) {
    return TRELLO_COLOR_MAP[key] as ProjectLabelColorToken;
  }
  for (const [k, token] of Object.entries(TRELLO_COLOR_MAP)) {
    if (key.includes(k)) return token;
  }
  return 'neutral';
}

export function parseImportLabelsCell(raw: string): string[] {
  if (!raw.trim()) return [];
  const parts = raw.split(/[,;|\n]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const cleaned = cleanSingleLine(part.replace(/^#+/, ''), PROJECT_IMPORT_LABEL_NAME_MAX);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= PROJECT_IMPORT_MAX_TASK_LABELS) break;
  }
  return out;
}

export function parseImportChecklistCell(raw: string): TaskChecklistStep[] {
  if (!raw.trim()) return [];
  const parts = raw.split(/[\n;|]+/);
  const out: TaskChecklistStep[] = [];
  for (const part of parts) {
    let trimmed = part.trim();
    if (!trimmed) continue;
    let done = false;
    const checkboxMatch = /^(?:[-*]\s*)?\[([ xX✓✔])\]\s*(.+)$/.exec(trimmed);
    if (checkboxMatch) {
      done = checkboxMatch[1]!.trim() !== '';
      trimmed = checkboxMatch[2]!;
    } else {
      trimmed = trimmed.replace(/^[-*•]\s+/, '');
    }
    const text = cleanSingleLine(trimmed, PROJECT_IMPORT_CHECKLIST_STEP_MAX);
    if (!text) continue;
    out.push({ text, done });
    if (out.length >= PROJECT_IMPORT_MAX_CHECKLIST_STEPS) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Formula-injection neutralization & UTF-8 BOM rejects CSV
// ---------------------------------------------------------------------------

// Prefixes cells starting with spreadsheet formula triggers (=, +, -, @, \t, \r) with a leading apostrophe
// so Excel, LibreOffice, and Google Sheets treat exported cells strictly as literal text.
export function neutralizeFormulaCell(cell: string): string {
  const normalized = cell.replaceAll('\u0000', '');
  if (/^[=+\-@\t\r]/.test(normalized) || /^[ \f\v]+[=+\-@\t\r]/.test(normalized)) {
    return `'${normalized}`;
  }
  return normalized;
}

function quoteCsvCell(cell: string): string {
  return `"${neutralizeFormulaCell(cell).replace(/"/g, '""')}"`;
}

export function buildProjectImportRejectsCsv(
  rows: readonly ProjectImportRejectedRow[],
  headers?: {
    rowNo?: string;
    title?: string;
    reason?: string;
    detail?: string;
  },
  reasonFormatter?: (reasonCode: ProjectImportRejectReason) => string,
): string {
  const headerRow = [
    headers?.rowNo ?? 'Row',
    headers?.title ?? 'Title',
    headers?.reason ?? 'Reason',
    headers?.detail ?? 'Detail',
  ];
  const lines = [headerRow.map(quoteCsvCell).join(',')];
  for (const row of rows) {
    const reasonText = reasonFormatter ? reasonFormatter(row.reasonCode) : row.reasonCode;
    lines.push(
      [String(row.rowNo), row.title, reasonText, row.detail ?? ''].map(quoteCsvCell).join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------
// Header aliases & tabular column mapping
// ---------------------------------------------------------------------------

const TABULAR_FIELD_ALIASES: Record<ProjectImportTabularField, readonly string[]> = {
  title: [
    'ten viec',
    'ten cong viec',
    'cong viec',
    'dau viec',
    'viec',
    'tieu de',
    'hang muc',
    'task',
    'task name',
    'title',
    'card',
    'card name',
    'summary',
    'subject',
    'item',
    'name',
    'ten',
  ],
  description: [
    'mo ta',
    'chi tiet',
    'ghi chu',
    'noi dung',
    'description',
    'notes',
    'note',
    'details',
    'detail',
    'body',
  ],
  status: [
    'trang thai',
    'tinh trang',
    'tien do',
    'status',
    'state',
    'completed',
  ],
  column: [
    'section column',
    'section',
    'column',
    'list',
    'list name',
    'board column',
    'stage',
    'cot',
    'nhom',
    'phan muc',
    'giai doan',
  ],
  dueOn: [
    'han',
    'han chot',
    'han hoan thanh',
    'ngay het han',
    'ngay den han',
    'deadline',
    'due date',
    'due',
    'due on',
    'target date',
    'end date',
  ],
  priority: [
    'uu tien',
    'do uu tien',
    'muc do uu tien',
    'priority',
    'prio',
    'urgency',
    'severity',
  ],
  labels: [
    'nhan',
    'the',
    'phan loai',
    'labels',
    'label',
    'tags',
    'tag',
    'category',
    'categories',
  ],
  assignee: [
    'assignee email',
    'assignee',
    'assigned to',
    'owner',
    'member',
    'members',
    'responsible',
    'nguoi phu trach',
    'nguoi thuc hien',
    'phu trach',
    'nguoi nhan viec',
    'nhan su',
    'email phu trach',
  ],
  checklist: [
    'checklist',
    'subtasks',
    'subtask',
    'steps',
    'items',
    'dau muc',
    'viec con',
    'danh sach kiem tra',
  ],
};

export function deduplicateHeaders(rawHeaders: readonly string[]): string[] {
  const used = new Set<string>();
  return rawHeaders.map((raw, idx) => {
    const base = cleanSingleLine(raw, 80) || `Column ${idx + 1}`;
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    let suffix = 2;
    let candidate = `${base} (${suffix})`;
    while (used.has(candidate)) {
      suffix += 1;
      candidate = `${base} (${suffix})`;
    }
    used.add(candidate);
    return candidate;
  });
}

export function guessProjectColumnMapping(headers: readonly string[]): Record<string, string> {
  const folded = headers.map(foldProjectImportHeader);
  const taken = new Set<ProjectImportTabularField>();
  const mapping: Record<string, string> = {};
  for (const h of headers) mapping[h] = '';

  // Prefer 'assignee email' over bare 'assignee' when both appear (e.g. Asana CSV export).
  const assigneeEmailIdx = folded.findIndex((f) => f === 'assignee email' || f === 'email phu trach');
  if (assigneeEmailIdx >= 0) {
    mapping[headers[assigneeEmailIdx] as string] = 'assignee';
    taken.add('assignee');
  }

  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i] as string;
    if (mapping[header]) continue;
    const f = folded[i] as string;
    const matched = PROJECT_IMPORT_TABULAR_FIELDS.find(
      (field) => !taken.has(field) && TABULAR_FIELD_ALIASES[field].includes(f),
    );
    if (matched) {
      mapping[header] = matched;
      taken.add(matched);
    }
  }

  // Fallback: if nothing matched `title`, map the first unmapped column to `title`.
  if (!taken.has('title') && headers.length > 0) {
    const fallbackIdx = headers.findIndex((h) => !mapping[h]);
    if (fallbackIdx >= 0) {
      mapping[headers[fallbackIdx] as string] = 'title';
    }
  }

  return mapping;
}

// ---------------------------------------------------------------------------
// Delimited CSV / TSV / Paste parser
// ---------------------------------------------------------------------------

function detectDelimiter(text: string): { delimiter: ',' | ';' | '\t' | null; isTsv: boolean } {
  const sampleLines = text
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .slice(0, 20);
  const countInLine = (line: string, delim: string): number => {
    let n = 0;
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === delim && !inQuotes) n += 1;
    }
    return n;
  };
  const candidates: Array<',' | ';' | '\t'> = ['\t', ',', ';'];
  const scored = candidates.map((d) => {
    const counts = sampleLines.map((l) => countInLine(l, d));
    const head = counts[0] ?? 0;
    const consistent = head > 0 && counts.every((c) => c === head);
    return { d, head, consistent };
  });
  scored.sort((a, b) => Number(b.consistent) - Number(a.consistent) || b.head - a.head);
  const best = scored[0];
  // If the header line has no delimiter, treat as single-column so commas inside titles stay intact.
  if (!best || best.head === 0) return { delimiter: null, isTsv: false };
  return { delimiter: best.d, isTsv: best.d === '\t' };
}

export function parseProjectDelimitedText(
  raw: string,
  options?: {
    sourceHint?: 'csv' | 'tsv' | 'paste';
    maxBytes?: number;
    suggestedProjectName?: string | null;
  },
): ProjectImportTabularSuccess | ProjectImportParseFailure {
  const maxBytes = options?.maxBytes ?? PROJECT_IMPORT_MAX_FILE_BYTES;
  const byteLen = new TextEncoder().encode(raw).byteLength;
  if (byteLen > maxBytes) {
    return {
      ok: false,
      code: options?.sourceHint === 'paste' ? 'PASTE_TOO_LARGE' : 'FILE_TOO_LARGE',
      detail: 'Input exceeds size limit',
    };
  }
  if (raw.includes('\u0000')) {
    return { ok: false, code: 'INVALID_FILE', detail: 'Input contains NUL bytes' };
  }

  const text = raw.replace(/^\uFEFF/, '');
  const { delimiter, isTsv } = detectDelimiter(text);
  const lines: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  const endCell = () => {
    row.push(cell);
    cell = '';
  };
  const endRow = () => {
    endCell();
    if (row.some((c) => c.trim() !== '')) {
      lines.push(row);
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === '') {
      quoted = true;
    } else if (delimiter !== null && ch === delimiter) {
      endCell();
    } else if (ch === '\n') {
      endRow();
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) endRow();

  if (quoted) {
    return { ok: false, code: 'UNTERMINATED_QUOTES', detail: 'Unterminated quoted cell' };
  }
  if (lines.length < 2) {
    return { ok: false, code: 'EMPTY_INPUT', detail: 'No data rows found' };
  }

  const rawHeader = lines[0]!;
  const headers = deduplicateHeaders(rawHeader);
  const rows = lines.slice(1).map((r) => headers.map((_, idx) => (r[idx] ?? '').trim()));
  const foldedHeaders = headers.map(foldProjectImportHeader);
  const isAsanaCsv =
    foldedHeaders.includes('section column') ||
    (foldedHeaders.includes('task id') &&
      (foldedHeaders.includes('completed at') || foldedHeaders.includes('assignee email')));

  const format: ProjectImportTabularSuccess['format'] = isAsanaCsv
    ? 'asana_csv'
    : options?.sourceHint === 'paste'
      ? 'paste'
      : isTsv || options?.sourceHint === 'tsv'
        ? 'tsv'
        : 'csv';

  const columnMapping = guessProjectColumnMapping(headers);
  const warnings: string[] = [];
  if (rows.length > PROJECT_IMPORT_MAX_TASKS) {
    warnings.push(`OVER_BATCH_LIMIT:${rows.length}`);
  }

  return {
    ok: true,
    kind: 'tabular',
    format,
    suggestedProjectName: options?.suggestedProjectName ?? null,
    headers,
    rows,
    columnMapping,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Trello Board .json & Asana .json parsers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function parseTrelloBoardJson(
  parsed: Record<string, unknown>,
  options?: { timeZone?: string | undefined },
): ProjectImportStructuredSuccess | ProjectImportParseFailure {
  const timeZone = options?.timeZone ?? DEFAULT_TIME_ZONE;
  const rawLists = asArray(parsed['lists']).filter(isRecord);
  const rawCards = asArray(parsed['cards']).filter(isRecord);
  const rawLabels = asArray(parsed['labels']).filter(isRecord);
  const rawMembers = asArray(parsed['members']).filter(isRecord);
  const rawChecklists = asArray(parsed['checklists']).filter(isRecord);

  const warnings: string[] = [];
  const rejectedRows: ProjectImportRejectedRow[] = [];

  const boardName = cleanSingleLine(asString(parsed['name']), PROJECT_IMPORT_PROJECT_NAME_MAX) || null;
  const boardDesc = cleanMultiline(asString(parsed['desc']), PROJECT_DESCRIPTION_MAX);

  // 1. Non-archived lists sorted by pos, capped at 12 columns.
  const activeLists = rawLists
    .filter((l) => l['closed'] !== true)
    .map((l, idx) => ({
      id: asString(l['id']),
      name: cleanSingleLine(asString(l['name']), PROJECT_IMPORT_COLUMN_NAME_MAX) || `List ${idx + 1}`,
      pos: asNumber(l['pos'], idx),
    }))
    .filter((l) => l.id.length > 0)
    .sort((a, b) => a.pos - b.pos);

  if (activeLists.length > PROJECT_IMPORT_MAX_COLUMNS) {
    warnings.push(`COLUMNS_TRUNCATED:${activeLists.length}`);
  }
  const listById = new Map<string, { name: string; status: ProjectImportStatus; order: number }>();
  const columns: ProjectImportColumnSpec[] = [];
  const seenColNames = new Set<string>();

  // Record every active list in listById so cards in lists beyond the 12-column cap still
  // retain their inferred status, rawStatusLabel, and list name (the server preserves over-cap names as labels).
  activeLists.forEach((l, order) => {
    const inCappedColumns = order < PROJECT_IMPORT_MAX_COLUMNS;
    let colName = l.name;
    if (inCappedColumns) {
      if (seenColNames.has(colName.toLowerCase())) {
        let suffix = 2;
        let candidate = '';
        do {
          const tag = ` (${suffix})`;
          const prefix = safeSlice(l.name, Math.max(1, PROJECT_IMPORT_COLUMN_NAME_MAX - tag.length)).trimEnd();
          candidate = `${prefix}${tag}`;
          suffix += 1;
        } while (seenColNames.has(candidate.toLowerCase()));
        colName = candidate;
      }
      seenColNames.add(colName.toLowerCase());
    }
    const status = inferImportTaskStatus(colName);
    listById.set(l.id, { name: colName, status, order });
    if (inCappedColumns) {
      columns.push({ name: colName, taskStatus: status, color: defaultColumnColorForStatus(status) });
    }
  });

  // 2. Labels lookup (by id and name), capped at 50.
  const labelNameById = new Map<string, string>();
  const labelSpecByLower = new Map<string, ProjectImportLabelSpec>();
  const registerLabel = (nameRaw: string, colorRaw: unknown, id?: string) => {
    const name = cleanSingleLine(nameRaw, PROJECT_IMPORT_LABEL_NAME_MAX);
    if (!name) return;
    if (id) labelNameById.set(id, name);
    const key = name.toLowerCase();
    if (!labelSpecByLower.has(key) && labelSpecByLower.size < PROJECT_IMPORT_MAX_LABELS) {
      labelSpecByLower.set(key, { name, colorToken: mapExternalLabelColor(colorRaw) });
    }
  };
  for (const l of rawLabels) {
    const id = asString(l['id']);
    const name = asString(l['name']) || asString(l['color']);
    registerLabel(name, l['color'], id || undefined);
  }

  // 3. Members lookup by id.
  const memberHintById = new Map<string, string>();
  for (const m of rawMembers) {
    const id = asString(m['id']);
    const hint = cleanSingleLine(
      asString(m['email']) || asString(m['fullName']) || asString(m['username']),
      254,
    );
    if (id && hint) memberHintById.set(id, hint);
  }

  // 4. Checklists lookup by id and idCard.
  const checklistsByCardId = new Map<string, TaskChecklistStep[]>();
  for (const cl of rawChecklists) {
    const cardId = asString(cl['idCard']);
    if (!cardId) continue;
    const items = asArray(cl['checkItems'])
      .filter(isRecord)
      .map((item, idx) => ({
        text: cleanSingleLine(asString(item['name']), PROJECT_IMPORT_CHECKLIST_STEP_MAX),
        done: asString(item['state']).toLowerCase() === 'complete',
        pos: asNumber(item['pos'], idx),
      }))
      .filter((item) => item.text.length > 0)
      .sort((a, b) => a.pos - b.pos);
    const existing = checklistsByCardId.get(cardId) ?? [];
    for (const item of items) {
      if (existing.length >= PROJECT_IMPORT_MAX_CHECKLIST_STEPS) break;
      existing.push({ text: item.text, done: item.done });
    }
    checklistsByCardId.set(cardId, existing);
  }

  // 5. Cards -> tasks (skip archived cards or cards in archived lists).
  const activeCards = rawCards
    .map((c, idx) => ({ card: c, origRowNo: idx + 1 }))
    .filter(({ card, origRowNo }) => {
      if (card['closed'] === true) {
        rejectedRows.push({
          rowNo: origRowNo,
          title: cleanSingleLine(asString(card['name']), PROJECT_IMPORT_TITLE_MAX),
          reasonCode: 'ARCHIVED_CARD',
        });
        return false;
      }
      const listId = asString(card['idList']);
      if (rawLists.length > 0 && listId && !listById.has(listId)) {
        // Check if list was archived vs truncated
        const rawList = rawLists.find((l) => asString(l['id']) === listId);
        if (rawList && rawList['closed'] === true) {
          rejectedRows.push({
            rowNo: origRowNo,
            title: cleanSingleLine(asString(card['name']), PROJECT_IMPORT_TITLE_MAX),
            reasonCode: 'ARCHIVED_CARD',
          });
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => {
      const la = listById.get(asString(a.card['idList']))?.order ?? 999;
      const lb = listById.get(asString(b.card['idList']))?.order ?? 999;
      if (la !== lb) return la - lb;
      return asNumber(a.card['pos'], a.origRowNo) - asNumber(b.card['pos'], b.origRowNo);
    });

  // Parse up to 2,000 cards so Step 2 preview can deduplicate before applying the 200-task batch cap
  // (matching tabular CSV/TSV/XLSX behavior). Excess cards past 2,000 are rejected immediately for memory safety.
  const MAX_STRUCTURED_DRAFTS = 2000;
  const tasks: ProjectImportTaskDraft[] = [];
  for (const { card, origRowNo } of activeCards) {
    const title = cleanSingleLine(asString(card['name']), PROJECT_IMPORT_TITLE_MAX);
    if (!title) {
      rejectedRows.push({ rowNo: origRowNo, title: '', reasonCode: 'MISSING_TITLE' });
      continue;
    }
    if (tasks.length >= MAX_STRUCTURED_DRAFTS) {
      rejectedRows.push({ rowNo: origRowNo, title, reasonCode: 'BATCH_LIMIT_EXCEEDED' });
      continue;
    }
    const listInfo = listById.get(asString(card['idList']));
    const description = cleanMultiline(asString(card['desc']), PROJECT_IMPORT_DESCRIPTION_MAX);
    const dueRaw = asString(card['due']);
    const normalizedDue = normalizeImportDueDate(dueRaw, timeZone);
    if (dueRaw && normalizedDue === null) {
      rejectedRows.push({ rowNo: origRowNo, title, reasonCode: 'INVALID_DUE_DATE', detail: dueRaw.slice(0, 64) });
      continue;
    }
    const dueOn = normalizedDue && normalizedDue !== '' ? normalizedDue : null;
    const dueComplete = card['dueComplete'] === true;

    // Collect card labels from embedded `labels` array and `idLabels`.
    const cardLabels: string[] = [];
    const seenCardLabels = new Set<string>();
    const addCardLabel = (labelName: string) => {
      const cleaned = cleanSingleLine(labelName, PROJECT_IMPORT_LABEL_NAME_MAX);
      if (!cleaned) return;
      const k = cleaned.toLowerCase();
      if (seenCardLabels.has(k) || cardLabels.length >= PROJECT_IMPORT_MAX_TASK_LABELS) return;
      seenCardLabels.add(k);
      cardLabels.push(cleaned);
    };
    for (const embedded of asArray(card['labels']).filter(isRecord)) {
      const name = asString(embedded['name']) || asString(embedded['color']);
      if (name) {
        registerLabel(name, embedded['color']);
        addCardLabel(name);
      }
    }
    for (const lid of asArray(card['idLabels'])) {
      const name = labelNameById.get(asString(lid));
      if (name) addCardLabel(name);
    }

    const memberIds = asArray(card['idMembers']).map(asString).filter(Boolean);
    const assigneeHint = memberIds.length > 0 ? (memberHintById.get(memberIds[0]!) ?? null) : null;
    const cardId = asString(card['id']);
    const checklist = cardId ? (checklistsByCardId.get(cardId) ?? []) : [];

    tasks.push({
      rowNo: origRowNo,
      title,
      description,
      status: dueComplete ? 'done' : (listInfo?.status ?? 'todo'),
      rawStatusLabel: dueComplete ? 'Done' : (listInfo?.name ?? null),
      columnName: listInfo?.name ?? null,
      dueOn,
      priority: 'none',
      labels: cardLabels,
      assigneeHint,
      checklist,
    });
  }

  if (tasks.length === 0 && rejectedRows.length === 0) {
    return { ok: false, code: 'EMPTY_INPUT', detail: 'Trello board JSON has no cards' };
  }
  if (tasks.length > PROJECT_IMPORT_MAX_TASKS) {
    warnings.push(`OVER_BATCH_LIMIT:${tasks.length}`);
  }

  return {
    ok: true,
    kind: 'structured',
    format: 'trello_json',
    suggestedProjectName: boardName,
    suggestedDescription: boardDesc,
    columns,
    labels: [...labelSpecByLower.values()],
    tasks,
    rejectedRows,
    warnings,
  };
}

export function parseAsanaProjectJson(
  parsed: unknown,
  options?: { timeZone?: string | undefined },
): ProjectImportStructuredSuccess | ProjectImportParseFailure {
  const timeZone = options?.timeZone ?? DEFAULT_TIME_ZONE;
  const rawTasks = Array.isArray(parsed)
    ? parsed.filter(isRecord)
    : isRecord(parsed) && Array.isArray(parsed['data'])
      ? parsed['data'].filter(isRecord)
      : [];

  if (rawTasks.length === 0) {
    return { ok: false, code: 'EMPTY_INPUT', detail: 'Asana JSON has no tasks' };
  }

  const warnings: string[] = [];
  const rejectedRows: ProjectImportRejectedRow[] = [];
  const columnMap = new Map<string, ProjectImportColumnSpec>();
  const allSectionKeys = new Set<string>();
  const labelMap = new Map<string, ProjectImportLabelSpec>();
  const tasks: ProjectImportTaskDraft[] = [];
  let suggestedProjectName: string | null = null;

  const MAX_STRUCTURED_DRAFTS = 2000;
  for (let idx = 0; idx < rawTasks.length; idx += 1) {
    const raw = rawTasks[idx]!;
    const rowNo = idx + 1;
    const title = cleanSingleLine(asString(raw['name']), PROJECT_IMPORT_TITLE_MAX);
    if (!title) {
      rejectedRows.push({ rowNo, title: '', reasonCode: 'MISSING_TITLE' });
      continue;
    }
    if (tasks.length >= MAX_STRUCTURED_DRAFTS) {
      rejectedRows.push({ rowNo, title, reasonCode: 'BATCH_LIMIT_EXCEEDED' });
      continue;
    }

    const description = cleanMultiline(asString(raw['notes']), PROJECT_IMPORT_DESCRIPTION_MAX);
    const completed = raw['completed'] === true || asString(raw['completed_at']).length > 0;

    let sectionName: string | null = null;
    for (const membership of asArray(raw['memberships']).filter(isRecord)) {
      if (!suggestedProjectName && isRecord(membership['project'])) {
        suggestedProjectName =
          cleanSingleLine(asString(membership['project']['name']), PROJECT_IMPORT_PROJECT_NAME_MAX) || null;
      }
      if (!sectionName && isRecord(membership['section'])) {
        sectionName =
          cleanSingleLine(asString(membership['section']['name']), PROJECT_IMPORT_COLUMN_NAME_MAX) || null;
      }
    }

    if (sectionName) {
      const colKey = sectionName.toLowerCase();
      allSectionKeys.add(colKey);
      if (!columnMap.has(colKey) && columnMap.size < PROJECT_IMPORT_MAX_COLUMNS) {
        const colStatus = inferImportTaskStatus(sectionName);
        columnMap.set(colKey, {
          name: sectionName,
          taskStatus: colStatus,
          color: defaultColumnColorForStatus(colStatus),
        });
      }
    }

    const status: ProjectImportStatus = completed
      ? 'done'
      : sectionName
        ? inferImportTaskStatus(sectionName)
        : 'todo';

    const dueRaw = asString(raw['due_on']) || asString(raw['due_at']);
    const normalizedDue = normalizeImportDueDate(dueRaw, timeZone);
    if (dueRaw && normalizedDue === null) {
      rejectedRows.push({ rowNo, title, reasonCode: 'INVALID_DUE_DATE', detail: dueRaw.slice(0, 64) });
      continue;
    }
    const dueOn = normalizedDue && normalizedDue !== '' ? normalizedDue : null;

    let priority: ProjectTaskPriority = 'none';
    for (const cf of asArray(raw['custom_fields']).filter(isRecord)) {
      const cfName = foldProjectImportHeader(asString(cf['name']));
      if (cfName.includes('priority') || cfName.includes('uu tien')) {
        const val =
          asString(cf['display_value']) ||
          (isRecord(cf['enum_value']) ? asString(cf['enum_value']['name']) : '');
        priority = normalizeImportPriority(val);
        if (priority !== 'none') break;
      }
    }

    const taskLabels: string[] = [];
    const seenTaskLabels = new Set<string>();
    for (const tag of asArray(raw['tags']).filter(isRecord)) {
      const tagName = cleanSingleLine(asString(tag['name']), PROJECT_IMPORT_LABEL_NAME_MAX);
      if (!tagName) continue;
      const lk = tagName.toLowerCase();
      if (!labelMap.has(lk) && labelMap.size < PROJECT_IMPORT_MAX_LABELS) {
        labelMap.set(lk, { name: tagName, colorToken: mapExternalLabelColor(tag['color']) });
      }
      if (!seenTaskLabels.has(lk) && taskLabels.length < PROJECT_IMPORT_MAX_TASK_LABELS) {
        seenTaskLabels.add(lk);
        taskLabels.push(tagName);
      }
    }

    let assigneeHint: string | null = null;
    if (isRecord(raw['assignee'])) {
      assigneeHint =
        cleanSingleLine(asString(raw['assignee']['email']) || asString(raw['assignee']['name']), 254) || null;
    } else if (typeof raw['assignee'] === 'string') {
      assigneeHint = cleanSingleLine(raw['assignee'], 254) || null;
    }

    const checklist: TaskChecklistStep[] = [];
    for (const sub of asArray(raw['subtasks']).filter(isRecord)) {
      const text = cleanSingleLine(asString(sub['name']), PROJECT_IMPORT_CHECKLIST_STEP_MAX);
      if (!text) continue;
      checklist.push({ text, done: sub['completed'] === true });
      if (checklist.length >= PROJECT_IMPORT_MAX_CHECKLIST_STEPS) break;
    }

    tasks.push({
      rowNo,
      title,
      description,
      status,
      rawStatusLabel: completed ? 'Completed' : sectionName,
      columnName: sectionName,
      dueOn,
      priority,
      labels: taskLabels,
      assigneeHint,
      checklist,
    });
  }

  if (allSectionKeys.size > PROJECT_IMPORT_MAX_COLUMNS) {
    warnings.push(`COLUMNS_TRUNCATED:${allSectionKeys.size}`);
  }
  if (tasks.length > PROJECT_IMPORT_MAX_TASKS) {
    warnings.push(`OVER_BATCH_LIMIT:${tasks.length}`);
  }

  return {
    ok: true,
    kind: 'structured',
    format: 'asana_json',
    suggestedProjectName,
    suggestedDescription: null,
    columns: [...columnMap.values()],
    labels: [...labelMap.values()],
    tasks,
    rejectedRows,
    warnings,
  };
}

export function parseProjectImportText(
  raw: string,
  options?: {
    filename?: string | undefined;
    sourceHint?: 'json' | 'csv' | 'tsv' | 'paste' | undefined;
    timeZone?: string | undefined;
  },
): ProjectImportParseResult {
  const maxBytes =
    options?.sourceHint === 'paste' ? PROJECT_IMPORT_MAX_PASTE_BYTES : PROJECT_IMPORT_MAX_FILE_BYTES;
  const byteLen = new TextEncoder().encode(raw).byteLength;
  if (byteLen > maxBytes) {
    return {
      ok: false,
      code: options?.sourceHint === 'paste' ? 'PASTE_TOO_LARGE' : 'FILE_TOO_LARGE',
      detail: 'Input exceeds size limit',
    };
  }
  if (raw.includes('\u0000')) {
    return { ok: false, code: 'INVALID_FILE', detail: 'Input contains NUL bytes' };
  }

  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return { ok: false, code: 'EMPTY_INPUT', detail: 'Input is empty' };
  }

  const looksJson =
    options?.sourceHint === 'json' ||
    (options?.filename?.toLowerCase().endsWith('.json') ?? false) ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[');

  if (looksJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, code: 'INVALID_JSON', detail: 'Invalid JSON syntax' };
    }
    if (isRecord(parsed) && Array.isArray(parsed['cards']) && Array.isArray(parsed['lists'])) {
      return parseTrelloBoardJson(parsed, { timeZone: options?.timeZone });
    }
    if (
      (isRecord(parsed) && Array.isArray(parsed['data'])) ||
      (Array.isArray(parsed) && parsed.some((item) => isRecord(item) && typeof item['name'] === 'string'))
    ) {
      return parseAsanaProjectJson(parsed, { timeZone: options?.timeZone });
    }
    return {
      ok: false,
      code: 'UNSUPPORTED_JSON',
      detail: 'JSON does not match Trello Board or Asana task export format',
    };
  }

  const suggestedName = options?.filename
    ? cleanSingleLine(options.filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '), PROJECT_IMPORT_PROJECT_NAME_MAX) || null
    : null;

  return parseProjectDelimitedText(raw, {
    sourceHint: options?.sourceHint === 'tsv' ? 'tsv' : options?.sourceHint === 'paste' ? 'paste' : 'csv',
    maxBytes,
    suggestedProjectName: suggestedName,
  });
}

// ---------------------------------------------------------------------------
// Convert tabular rows + columnMapping + statusMapping into tasks/columns/labels
// ---------------------------------------------------------------------------

export interface BuiltTabularImportPreview {
  tasks: ProjectImportTaskDraft[];
  rejectedRows: ProjectImportRejectedRow[];
  columns: ProjectImportColumnSpec[];
  labels: ProjectImportLabelSpec[];
  distinctStatuses: string[];
  duplicateCount: number;
  overdueCount: number;
  warnings: string[];
}

export function buildProjectTasksFromTable(params: {
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  columnMapping: Readonly<Record<string, string>>;
  statusMapping: Readonly<Record<string, ProjectImportStatus>>;
  skipDuplicates: boolean;
  todayIso: string;
}): BuiltTabularImportPreview {
  const { headers, rows, columnMapping, statusMapping, skipDuplicates, todayIso } = params;
  const colIdxByField = new Map<ProjectImportTabularField, number>();
  headers.forEach((h, idx) => {
    const mapped = columnMapping[h];
    if (
      mapped &&
      (PROJECT_IMPORT_TABULAR_FIELDS as readonly string[]).includes(mapped) &&
      !colIdxByField.has(mapped as ProjectImportTabularField)
    ) {
      colIdxByField.set(mapped as ProjectImportTabularField, idx);
    }
  });

  // Asana CSV special helper: if an unmapped 'Completed At' column exists, honor non-blank values as 'done'.
  const completedAtIdx = headers.findIndex(
    (h) => !columnMapping[h] && foldProjectImportHeader(h) === 'completed at',
  );

  const pick = (cells: readonly string[], field: ProjectImportTabularField): string => {
    const idx = colIdxByField.get(field);
    return idx === undefined ? '' : (cells[idx] ?? '').trim();
  };

  const tasks: ProjectImportTaskDraft[] = [];
  const rejectedRows: ProjectImportRejectedRow[] = [];
  const columnMap = new Map<string, ProjectImportColumnSpec>();
  const allColumnKeys = new Set<string>();
  const labelMap = new Map<string, ProjectImportLabelSpec>();
  const distinctStatusSet = new Set<string>();
  const seenTitles = new Set<string>();
  let duplicateCount = 0;
  let overdueCount = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const cells = rows[i]!;
    const rowNo = i + 1;
    const rawTitle = pick(cells, 'title');
    const title = cleanSingleLine(rawTitle, PROJECT_IMPORT_TITLE_MAX);
    if (!title) {
      rejectedRows.push({ rowNo, title: '', reasonCode: 'MISSING_TITLE' });
      continue;
    }

    const rawDue = pick(cells, 'dueOn');
    const normalizedDue = normalizeImportDueDate(rawDue);
    if (rawDue && normalizedDue === null) {
      rejectedRows.push({ rowNo, title, reasonCode: 'INVALID_DUE_DATE', detail: rawDue.slice(0, 64) });
      continue;
    }
    const dueOn = normalizedDue && normalizedDue !== '' ? normalizedDue : null;

    const titleKey = projectImportTitleKey(title);
    if (seenTitles.has(titleKey)) {
      duplicateCount += 1;
      if (skipDuplicates) {
        rejectedRows.push({ rowNo, title, reasonCode: 'DUPLICATE_TITLE' });
        continue;
      }
    }

    if (tasks.length >= PROJECT_IMPORT_MAX_TASKS) {
      rejectedRows.push({ rowNo, title, reasonCode: 'BATCH_LIMIT_EXCEEDED' });
      continue;
    }

    seenTitles.add(titleKey);

    const rawColumn = cleanSingleLine(pick(cells, 'column'), PROJECT_IMPORT_COLUMN_NAME_MAX) || null;
    const rawStatus = cleanSingleLine(pick(cells, 'status'), PROJECT_IMPORT_COLUMN_NAME_MAX) || null;
    const hasCompletedAt = completedAtIdx >= 0 && (cells[completedAtIdx] ?? '').trim().length > 0;
    const statusKeyLabel = rawStatus ?? rawColumn;
    if (statusKeyLabel) distinctStatusSet.add(statusKeyLabel);

    const status: ProjectImportStatus = hasCompletedAt
      ? 'done'
      : statusKeyLabel && Object.hasOwn(statusMapping, statusKeyLabel)
        ? (statusMapping[statusKeyLabel] as ProjectImportStatus)
        : inferImportTaskStatus(statusKeyLabel);

    let effectiveColumnName: string | null = null;
    let fallbackSectionLabel: string | null = null;
    if (rawColumn) {
      const colKey = rawColumn.toLowerCase();
      allColumnKeys.add(colKey);
      if (!columnMap.has(colKey) && columnMap.size < PROJECT_IMPORT_MAX_COLUMNS) {
        const colStatus = Object.hasOwn(statusMapping, rawColumn)
          ? (statusMapping[rawColumn] as ProjectImportStatus)
          : inferImportTaskStatus(rawColumn);
        columnMap.set(colKey, {
          name: rawColumn,
          taskStatus: colStatus,
          color: defaultColumnColorForStatus(colStatus),
        });
      }
      const colSpec = columnMap.get(colKey);
      if (colSpec && colSpec.taskStatus === status) {
        effectiveColumnName = colSpec.name;
      } else {
        // When a task's status disagrees with its section's board column (or exceeds the 12-column cap),
        // preserve the section name as a task label so context like "Marketing" is never silently lost.
        fallbackSectionLabel = cleanSingleLine(rawColumn, PROJECT_IMPORT_LABEL_NAME_MAX) || null;
      }
    }

    const description = cleanMultiline(pick(cells, 'description'), PROJECT_IMPORT_DESCRIPTION_MAX);
    const priority = normalizeImportPriority(pick(cells, 'priority'));
    const taskLabels = parseImportLabelsCell(pick(cells, 'labels'));
    if (
      fallbackSectionLabel &&
      taskLabels.length < PROJECT_IMPORT_MAX_TASK_LABELS &&
      !taskLabels.some((l) => l.toLowerCase() === fallbackSectionLabel.toLowerCase())
    ) {
      taskLabels.push(fallbackSectionLabel);
    }
    for (const labelName of taskLabels) {
      const lk = labelName.toLowerCase();
      if (!labelMap.has(lk) && labelMap.size < PROJECT_IMPORT_MAX_LABELS) {
        labelMap.set(lk, { name: labelName, colorToken: 'neutral' });
      }
    }
    const assigneeHint = cleanSingleLine(pick(cells, 'assignee'), 254) || null;
    const checklist = parseImportChecklistCell(pick(cells, 'checklist'));

    if (dueOn !== null && status !== 'done' && dueOn < todayIso) {
      overdueCount += 1;
    }

    tasks.push({
      rowNo,
      title,
      description,
      status,
      rawStatusLabel: statusKeyLabel,
      columnName: effectiveColumnName,
      dueOn,
      priority,
      labels: taskLabels,
      assigneeHint,
      checklist,
    });
  }

  const warnings: string[] = [];
  if (allColumnKeys.size > PROJECT_IMPORT_MAX_COLUMNS) {
    warnings.push(`COLUMNS_TRUNCATED:${allColumnKeys.size}`);
  }

  return {
    tasks,
    rejectedRows,
    columns: [...columnMap.values()],
    labels: [...labelMap.values()],
    distinctStatuses: [...distinctStatusSet],
    duplicateCount,
    overdueCount,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Zod RPC & Command Contracts
// ---------------------------------------------------------------------------

export const zProjectImportColumnInput = z.strictObject({
  name: zProjectColumnName,
  taskStatus: zProjectImportStatus,
  color: zProjectColumnColor.optional(),
});
export type ProjectImportColumnInput = z.infer<typeof zProjectImportColumnInput>;

export const zProjectImportLabelInput = z.strictObject({
  name: z.string().trim().min(1).max(PROJECT_IMPORT_LABEL_NAME_MAX),
  colorToken: zProjectLabelColorToken.optional(),
});

export const zProjectImportTaskInput = z.strictObject({
  rowNo: z.number().int().min(1).max(100_000),
  title: z.string().trim().min(1).max(PROJECT_IMPORT_TITLE_MAX),
  description: z.string().max(PROJECT_IMPORT_DESCRIPTION_MAX).nullable().optional(),
  status: zProjectImportStatus.default('todo'),
  columnName: z.string().trim().max(PROJECT_IMPORT_COLUMN_NAME_MAX).nullable().optional(),
  dueOn: zLocalDate.nullable().optional(),
  priority: zProjectTaskPriority.default('none'),
  labels: z.array(z.string().trim().min(1).max(PROJECT_IMPORT_LABEL_NAME_MAX)).max(PROJECT_IMPORT_MAX_TASK_LABELS).default([]),
  assigneeHint: z.string().trim().max(254).nullable().optional(),
  assigneePositionId: zId.nullable().optional(),
  checklist: zTaskChecklist.default([]),
});

export const zProjectImportFields = z.strictObject({
  sourceFormat: zProjectImportFormat,
  targetProjectId: zId.optional(),
  projectName: z.string().trim().min(1).max(PROJECT_IMPORT_PROJECT_NAME_MAX).optional(),
  projectDescription: z.string().max(PROJECT_DESCRIPTION_MAX).nullable().optional(),
  visibility: zProjectVisibility.default('org'),
  columns: z.array(zProjectImportColumnInput).max(PROJECT_IMPORT_MAX_COLUMNS).default([]),
  labels: z.array(zProjectImportLabelInput).max(PROJECT_IMPORT_MAX_LABELS).default([]),
  tasks: z.array(zProjectImportTaskInput).min(1).max(PROJECT_IMPORT_MAX_TASKS),
  skipDuplicates: z.boolean().default(true),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  language: z.enum(['vi', 'en']).default('vi'),
});

export function validProjectImportTarget(value: { targetProjectId?: string | undefined; projectName?: string | undefined }): boolean {
  return (value.targetProjectId !== undefined) !== (value.projectName !== undefined);
}

export const PROJECT_IMPORT_TARGET_ISSUE = {
  message: 'Provide exactly one of targetProjectId or projectName',
  path: ['targetProjectId'],
};

export const zProjectImportInput = zProjectImportFields.refine(
  validProjectImportTarget,
  PROJECT_IMPORT_TARGET_ISSUE,
);
export type ProjectImportInput = z.input<typeof zProjectImportInput>;

export const zProjectImportRejectedRowResult = z.object({
  rowNo: z.number().int().min(1),
  title: z.string(),
  reasonCode: zProjectImportRejectReason,
});

export const zProjectImportResult = z.object({
  projectId: zId,
  createdProject: z.boolean(),
  importedTasks: z.number().int().nonnegative(),
  createdColumns: z.number().int().nonnegative(),
  createdLabels: z.number().int().nonnegative(),
  assignedTasks: z.number().int().nonnegative(),
  unassignedFallbackTasks: z.number().int().nonnegative(),
  skippedDuplicates: z.number().int().nonnegative(),
  skippedRows: z.number().int().nonnegative(),
  checklistSteps: z.number().int().nonnegative(),
  rejectedRows: z.array(zProjectImportRejectedRowResult),
  taskIds: z.array(zId),
});
export type ProjectImportResult = z.infer<typeof zProjectImportResult>;

export const zProjectImportSeatsInput = z.strictObject({
  projectId: zId.optional(),
});

export const zProjectImportSeatOption = z.object({
  positionId: zId,
  positionTitle: z.string(),
  userId: zId,
  displayName: z.string().nullable(),
  email: z.string().nullable(),
});
export type ProjectImportSeatOption = z.infer<typeof zProjectImportSeatOption>;

export const zProjectImportSeatsResult = z.object({
  seats: z.array(zProjectImportSeatOption),
});
export type ProjectImportSeatsResult = z.infer<typeof zProjectImportSeatsResult>;
