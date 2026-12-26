// SPDX-License-Identifier: AGPL-3.0-only
// Browser-side Project Migration Importer helpers (#11625): parses .xlsx strictly in-browser via
// apps/app/src/lib/xlsx.ts (refuseMacros + refuseFormulas), delegates JSON/CSV/TSV/paste to
// @ludy/kernel-contract pure parsers, builds Step 2 preview + seat matching, and generates
// UTF-8 BOM formula-safe sample & rejects CSV downloads.
import {
  PROJECT_IMPORT_MAX_COLUMNS,
  PROJECT_IMPORT_MAX_FILE_BYTES,
  PROJECT_IMPORT_MAX_PASTE_BYTES,
  PROJECT_IMPORT_MAX_TASKS,
  PROJECT_IMPORT_PROJECT_NAME_MAX,
  PROJECT_IMPORT_TABULAR_FIELDS,
  buildProjectImportRejectsCsv,
  buildProjectTasksFromTable,
  deduplicateHeaders,
  defaultColumnColorForStatus,
  guessProjectColumnMapping,
  inferImportTaskStatus,
  neutralizeFormulaCell,
  parseProjectImportText,
  projectImportTitleKey,
  type ProjectImportColumnSpec,
  type ProjectImportFormat,
  type ProjectImportLabelSpec,
  type ProjectImportParseErrorCode,
  type ProjectImportRejectedRow,
  type ProjectImportSeatOption,
  type ProjectImportStatus,
  type ProjectImportStructuredSuccess,
  type ProjectImportTabularSuccess,
  type ProjectImportTaskDraft,
} from '@ludy/kernel-contract';
import { XlsxError, readFirstSheet, type SheetRows } from './xlsx.ts';

export const PROJECT_IMPORT_SAMPLE_FILENAME = 'ludy-project-import-template.csv';
export const PROJECT_IMPORT_REJECTS_FILENAME = 'ludy-project-import-rejects.csv';

const MAX_SHEET_COLUMNS = 60;
const MAX_SHEET_ROWS = 2002;

export type ProjectImportClientErrorCode =
  | ProjectImportParseErrorCode
  | 'XLSX_MACRO'
  | 'XLSX_FORMULA'
  | 'XLSX_INVALID'
  | 'XLSX_UNSUPPORTED'
  | 'XLSX_TOO_WIDE'
  | 'XLSX_TOO_MANY_ROWS';

export type ProjectImportSourceData =
  | ProjectImportStructuredSuccess
  | ProjectImportTabularSuccess;

export type ProjectImportReadResult =
  | { ok: true; source: ProjectImportSourceData; sourceLabel: string }
  | { ok: false; code: ProjectImportClientErrorCode };

function cleanProjectNameFromFilename(filename: string): string | null {
  const base = filename
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PROJECT_IMPORT_PROJECT_NAME_MAX)
    .trim();
  return base.length > 0 ? base : null;
}

function isZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

function sheetToProjectTable(sheet: SheetRows): {
  headers: string[];
  rows: string[][];
  tooWide: boolean;
  tooManyRows: boolean;
} {
  const rowNumbers = [...sheet.keys()].sort((a, b) => a - b);
  const kept: number[] = [];
  let width = 0;
  let tooWide = false;
  let tooManyRows = false;

  for (const rowNo of rowNumbers) {
    const cells = [...(sheet.get(rowNo)?.entries() ?? [])].filter(
      ([, cell]) => cell.value.trim() !== '',
    );
    if (cells.length === 0) continue;
    if (kept.length >= MAX_SHEET_ROWS) {
      tooManyRows = true;
      break;
    }
    kept.push(rowNo);
    for (const [colIdx] of cells) {
      if (colIdx >= MAX_SHEET_COLUMNS) tooWide = true;
      else if (colIdx + 1 > width) width = colIdx + 1;
    }
  }

  if (kept.length === 0 || width === 0) {
    return { headers: [], rows: [], tooWide, tooManyRows };
  }

  const readLine = (rowNo: number): string[] => {
    const rowMap = sheet.get(rowNo) ?? new Map();
    return Array.from({ length: width }, (_, colIdx) => (rowMap.get(colIdx)?.value ?? '').trim());
  };

  const [rawHeader = [], ...restRows] = kept.map(readLine);
  return {
    headers: deduplicateHeaders(rawHeader),
    rows: restRows,
    tooWide,
    tooManyRows,
  };
}

export async function readProjectImportFile(file: File): Promise<ProjectImportReadResult> {
  if (file.size > PROJECT_IMPORT_MAX_FILE_BYTES) {
    return { ok: false, code: 'FILE_TOO_LARGE' };
  }
  const lowerName = file.name.toLowerCase();
  const isXlsxName = lowerName.endsWith('.xlsx');
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);

  if (isXlsxName || isZipMagic(bytes)) {
    try {
      const sheet = await readFirstSheet(bytes, { refuseMacros: true, refuseFormulas: true });
      const table = sheetToProjectTable(sheet);
      if (table.tooWide) return { ok: false, code: 'XLSX_TOO_WIDE' };
      if (table.tooManyRows) return { ok: false, code: 'XLSX_TOO_MANY_ROWS' };
      if (table.headers.length === 0 || table.rows.length === 0) {
        return { ok: false, code: 'EMPTY_INPUT' };
      }
      const warnings: string[] = [];
      if (table.rows.length > PROJECT_IMPORT_MAX_TASKS) {
        warnings.push(`OVER_BATCH_LIMIT:${table.rows.length}`);
      }
      return {
        ok: true,
        sourceLabel: file.name,
        source: {
          ok: true,
          kind: 'tabular',
          format: 'xlsx',
          suggestedProjectName: cleanProjectNameFromFilename(file.name),
          headers: table.headers,
          rows: table.rows,
          columnMapping: guessProjectColumnMapping(table.headers),
          warnings,
        },
      };
    } catch (error) {
      if (error instanceof XlsxError) {
        if (error.reason === 'macro') return { ok: false, code: 'XLSX_MACRO' };
        if (error.reason === 'formula') return { ok: false, code: 'XLSX_FORMULA' };
        if (error.reason === 'too_large') return { ok: false, code: 'FILE_TOO_LARGE' };
        if (error.reason === 'unsupported') return { ok: false, code: 'XLSX_UNSUPPORTED' };
        return { ok: false, code: 'XLSX_INVALID' };
      }
      return { ok: false, code: 'XLSX_INVALID' };
    }
  }

  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const sourceHint = lowerName.endsWith('.json')
    ? 'json'
    : lowerName.endsWith('.tsv')
      ? 'tsv'
      : 'csv';
  const parsed = parseProjectImportText(text, { filename: file.name, sourceHint });
  if (!parsed.ok) {
    return { ok: false, code: parsed.code };
  }
  return { ok: true, source: parsed, sourceLabel: file.name };
}

export function readProjectImportPaste(text: string): ProjectImportReadResult {
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > PROJECT_IMPORT_MAX_PASTE_BYTES) {
    return { ok: false, code: 'PASTE_TOO_LARGE' };
  }
  const parsed = parseProjectImportText(text, { sourceHint: 'paste' });
  if (!parsed.ok) {
    return { ok: false, code: parsed.code };
  }
  return { ok: true, source: parsed, sourceLabel: 'paste' };
}

export function buildInitialStatusMapping(source: ProjectImportSourceData): Record<string, ProjectImportStatus> {
  const mapping: Record<string, ProjectImportStatus> = {};
  if (source.kind === 'structured') {
    for (const col of source.columns) {
      mapping[col.name] = col.taskStatus;
    }
    for (const task of source.tasks) {
      if (task.rawStatusLabel && !(task.rawStatusLabel in mapping)) {
        mapping[task.rawStatusLabel] = task.status;
      }
    }
    return mapping;
  }

  const preview = buildProjectTasksFromTable({
    headers: source.headers,
    rows: source.rows,
    columnMapping: source.columnMapping,
    statusMapping: {},
    skipDuplicates: false,
    todayIso: localTodayIso(),
  });
  for (const label of preview.distinctStatuses) {
    mapping[label] = inferImportTaskStatus(label);
  }
  return mapping;
}

export function localTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function matchSeatForHint(
  seats: readonly ProjectImportSeatOption[],
  rawHint: string | null | undefined,
): ProjectImportSeatOption | null {
  if (!rawHint) return null;
  const trimmed = rawHint.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const emailHit = seats.find((s) => s.email && s.email.trim().toLowerCase() === lower);
  if (emailHit) return emailHit;
  const nameKey = projectImportTitleKey(trimmed);
  if (!nameKey) return null;
  const matchedUsers = new Map<string, ProjectImportSeatOption>();
  for (const s of seats) {
    if (s.displayName && projectImportTitleKey(s.displayName) === nameKey) {
      if (!matchedUsers.has(s.userId)) matchedUsers.set(s.userId, s);
    }
  }
  if (matchedUsers.size === 1) {
    return [...matchedUsers.values()][0] ?? null;
  }
  return null;
}

export interface ProjectImportPreviewTask extends ProjectImportTaskDraft {
  resolvedPositionId: string | null;
  resolvedAssigneeLabel: string | null;
  assigneeFallback: boolean;
}

export interface ProjectImportPreviewState {
  format: ProjectImportFormat;
  tasks: ProjectImportPreviewTask[];
  rejectedRows: ProjectImportRejectedRow[];
  columns: ProjectImportColumnSpec[];
  labels: ProjectImportLabelSpec[];
  distinctStatuses: string[];
  distinctAssigneeHints: string[];
  duplicateCount: number;
  overdueCount: number;
  matchedAssigneeCount: number;
  unassignedFallbackCount: number;
  warnings: string[];
}

export function applyColumnMappingPatch(
  headers: readonly string[],
  current: Readonly<Record<string, string>>,
  patch: Readonly<Record<string, string>>,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const h of headers) {
    next[h] = current[h] ?? '';
  }
  const validFields = new Set<string>(PROJECT_IMPORT_TABULAR_FIELDS);
  for (const [header, rawField] of Object.entries(patch)) {
    if (!(header in next)) continue;
    const field = validFields.has(rawField) ? rawField : '';
    if (field !== '') {
      for (const other of headers) {
        if (other !== header && next[other] === field) {
          next[other] = '';
        }
      }
    }
    next[header] = field;
  }
  return next;
}

export function buildProjectImportPreview(params: {
  source: ProjectImportSourceData;
  columnMapping: Readonly<Record<string, string>>;
  statusMapping: Readonly<Record<string, ProjectImportStatus>>;
  memberMapping: Readonly<Record<string, string>>;
  seats: readonly ProjectImportSeatOption[];
  skipDuplicates: boolean;
  todayIso?: string;
}): ProjectImportPreviewState {
  const todayIso = params.todayIso ?? localTodayIso();
  const seatByPosId = new Map(params.seats.map((s) => [s.positionId, s]));

  let baseTasks: ProjectImportTaskDraft[];
  let rejectedRows: ProjectImportRejectedRow[];
  let columns: ProjectImportColumnSpec[];
  let labels: ProjectImportLabelSpec[];
  let distinctStatuses: string[];
  let duplicateCount = 0;
  let overdueCount = 0;
  const warnings = [...params.source.warnings];

  if (params.source.kind === 'tabular') {
    const built = buildProjectTasksFromTable({
      headers: params.source.headers,
      rows: params.source.rows,
      columnMapping: params.columnMapping,
      statusMapping: params.statusMapping,
      skipDuplicates: params.skipDuplicates,
      todayIso,
    });
    baseTasks = built.tasks;
    rejectedRows = built.rejectedRows;
    columns = built.columns;
    labels = built.labels;
    distinctStatuses = built.distinctStatuses;
    duplicateCount = built.duplicateCount;
    overdueCount = built.overdueCount;
    for (const w of built.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }
  } else {
    const seenTitles = new Set<string>();
    const kept: ProjectImportTaskDraft[] = [];
    const rejects: ProjectImportRejectedRow[] = [...params.source.rejectedRows];
    const statusSet = new Set<string>();

    for (const col of params.source.columns) {
      statusSet.add(col.name);
    }

    for (const task of params.source.tasks) {
      if (task.rawStatusLabel) statusSet.add(task.rawStatusLabel);
      const titleKey = projectImportTitleKey(task.title);
      if (seenTitles.has(titleKey)) {
        duplicateCount += 1;
        if (params.skipDuplicates) {
          rejects.push({ rowNo: task.rowNo, title: task.title, reasonCode: 'DUPLICATE_TITLE' });
          continue;
        }
      }

      if (kept.length >= PROJECT_IMPORT_MAX_TASKS) {
        rejects.push({ rowNo: task.rowNo, title: task.title, reasonCode: 'BATCH_LIMIT_EXCEEDED' });
        continue;
      }

      seenTitles.add(titleKey);

      const mappedStatus: ProjectImportStatus =
        task.rawStatusLabel && Object.hasOwn(params.statusMapping, task.rawStatusLabel)
          ? (params.statusMapping[task.rawStatusLabel] as ProjectImportStatus)
          : task.status;

      if (task.dueOn !== null && mappedStatus !== 'done' && task.dueOn < todayIso) {
        overdueCount += 1;
      }

      kept.push({ ...task, status: mappedStatus });
    }

    baseTasks = kept;
    rejectedRows = rejects;
    columns = params.source.columns.slice(0, PROJECT_IMPORT_MAX_COLUMNS).map((col) => {
      const nextStatus = Object.hasOwn(params.statusMapping, col.name)
        ? (params.statusMapping[col.name] as ProjectImportStatus)
        : col.taskStatus;
      return {
        ...col,
        taskStatus: nextStatus,
        color: defaultColumnColorForStatus(nextStatus),
      };
    });
    labels = params.source.labels;
    distinctStatuses = [...statusSet];
  }

  const distinctHints = new Set<string>();
  let matchedAssigneeCount = 0;
  let unassignedFallbackCount = 0;

  const tasks: ProjectImportPreviewTask[] = baseTasks.map((task) => {
    let resolvedPositionId: string | null = null;
    let resolvedAssigneeLabel: string | null = null;
    let assigneeFallback = false;

    if (task.assigneeHint) {
      distinctHints.add(task.assigneeHint);
      const override = params.memberMapping[task.assigneeHint];
      if (override !== undefined) {
        if (override !== '') {
          const seat = seatByPosId.get(override);
          if (seat) {
            resolvedPositionId = seat.positionId;
            resolvedAssigneeLabel = seat.displayName || seat.email || seat.positionTitle;
            matchedAssigneeCount += 1;
          } else {
            assigneeFallback = true;
            unassignedFallbackCount += 1;
          }
        } else {
          assigneeFallback = true;
          unassignedFallbackCount += 1;
        }
      } else {
        const autoSeat = matchSeatForHint(params.seats, task.assigneeHint);
        if (autoSeat) {
          resolvedPositionId = autoSeat.positionId;
          resolvedAssigneeLabel = autoSeat.displayName || autoSeat.email || autoSeat.positionTitle;
          matchedAssigneeCount += 1;
        } else {
          assigneeFallback = true;
          unassignedFallbackCount += 1;
        }
      }
    }

    return {
      ...task,
      resolvedPositionId,
      resolvedAssigneeLabel,
      assigneeFallback,
    };
  });

  return {
    format: params.source.format,
    tasks,
    rejectedRows,
    columns,
    labels,
    distinctStatuses,
    distinctAssigneeHints: [...distinctHints],
    duplicateCount,
    overdueCount,
    matchedAssigneeCount,
    unassignedFallbackCount,
    warnings,
  };
}

function quoteCell(cell: string): string {
  return `"${neutralizeFormulaCell(cell).replace(/"/g, '""')}"`;
}

function offsetIsoDate(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, (d ?? 1) + deltaDays));
  return dt.toISOString().slice(0, 10);
}

// UTF-8 BOM formula-safe sample CSV template with 3 realistic SME project tasks using relative dates.
export function buildProjectSampleCsv(locale: string): string {
  const today = localTodayIso();
  const dueInOneWeek = offsetIsoDate(today, 7);
  const dueInTwoWeeks = offsetIsoDate(today, 14);
  const doneRecently = offsetIsoDate(today, -2);

  if (locale === 'en') {
    const header = [
      'Task Name',
      'Description',
      'Section',
      'Status',
      'Due Date',
      'Priority',
      'Labels',
      'Assignee Email',
      'Checklist',
    ];
    const rows = [
      [
        'Finalize client kickoff deck',
        'Align scope, milestones, and deliverables before kickoff call.',
        'To do',
        'To do',
        dueInOneWeek,
        'High',
        'Client,Kickoff',
        'lan@example.com',
        '[x] Draft outline; [ ] Review budget slide',
      ],
      [
        'Configure staging environment',
        'Verify SSL, webhook secrets, and backup schedule.',
        'In progress',
        'In progress',
        dueInTwoWeeks,
        'Urgent',
        'Ops,Infra',
        '',
        '[x] Provision database; [ ] Smoke test login',
      ],
      [
        'Sign off discovery notes',
        'Archive approved requirements in the project wiki.',
        'Done',
        'Done',
        doneRecently,
        'Medium',
        'Discovery',
        '',
        '[x] Client confirmation received',
      ],
    ];
    const lines = [header, ...rows].map((r) => r.map(quoteCell).join(','));
    return `\uFEFF${lines.join('\r\n')}\r\n`;
  }

  const header = [
    'Tên việc',
    'Mô tả',
    'Cột',
    'Trạng thái',
    'Hạn hoàn thành',
    'Ưu tiên',
    'Nhãn',
    'Email phụ trách',
    'Danh sách kiểm tra',
  ];
  const rows = [
    [
      'Hoàn thiện tài liệu khởi động dự án',
      'Chốt phạm vi, cột mốc nghiệm thu và kế hoạch bàn giao với khách hàng.',
      'Cần làm',
      'Cần làm',
      dueInOneWeek,
      'Cao',
      'Khách hàng,Khởi động',
      'lan@example.com',
      '[x] Lập dàn ý; [ ] Duyệt tiến độ thanh toán',
    ],
    [
      'Cấu hình môi trường chạy thử',
      'Kiểm tra tên miền, chứng chỉ bảo mật và sao lưu dữ liệu tự động.',
      'Đang làm',
      'Đang làm',
      dueInTwoWeeks,
      'Khẩn cấp',
      'Kỹ thuật,Hạ tầng',
      '',
      '[x] Cài đặt cơ sở dữ liệu; [ ] Kiểm thử đăng nhập',
    ],
    [
      'Ký duyệt biên bản khảo sát yêu cầu',
      'Lưu bản đã chốt vào hồ sơ dự án để đội ngũ triển khai.',
      'Xong',
      'Xong',
      doneRecently,
      'Trung bình',
      'Khảo sát',
      '',
      '[x] Đã nhận xác nhận của khách hàng',
    ],
  ];
  const lines = [header, ...rows].map((r) => r.map(quoteCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export { buildProjectImportRejectsCsv };
