// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 2 (#11827): Client-side CSV / TSV / XLSX BOQ Budget Line Import Dialog.
// Parses spreadsheet files strictly in the browser via readFirstSheet(..., { refuseMacros: true, refuseFormulas: true })
// (Gate T12: zero external parser dependencies, zero server spreadsheet parsing), validates with decimal.js,
// and submits projects.budget_line.bulk_upsert.
import { useMutation } from '@tanstack/react-query';
import {
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MAX,
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MIN,
  PROJECT_BUDGET_LINE_AMOUNT_MAX,
  PROJECT_BUDGET_LINE_BULK_UPSERT_MAX,
  PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT,
  PROJECT_BUDGET_LINE_CODE_MAX,
  PROJECT_BUDGET_LINE_NAME_MAX,
  PROJECT_BUDGET_LINE_NOTE_MAX,
  PROJECT_BUDGET_LINE_UNIT_MAX,
  type ProjectBudgetCurrency,
  type ProjectBudgetLineBulkUpsertItem,
  type ProjectBudgetLineBulkUpsertResult,
  type ProjectBudgetLineCategoryContract,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { createTimeEntryIdempotencyTracker } from '../../lib/projects-time.ts';
import {
  MAX_XLSX_BYTES,
  XlsxError,
  readFirstSheet,
  writeWorkbook,
  type SheetRows,
} from '../../lib/xlsx.ts';
import { ErrorText } from '../ui.tsx';

const ZERO = new Decimal(0);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_BUDGET_LINE_AMOUNT_MAX);
const POSITIVE_QTY_6_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,13}(?:\.\d{1,6})?)$/;
const NON_NEGATIVE_MONEY_4_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;

export interface BudgetLineSeedRow {
  code: string;
  name: string;
  category: ProjectBudgetLineCategoryContract;
  unit?: string | null | undefined;
  plannedQuantity?: string | null | undefined;
  plannedUnitRate?: string | null | undefined;
  plannedAmount?: string | undefined;
  alertThresholdPct?: number | undefined;
  note?: string | null | undefined;
}

export type BudgetLineImportRowErrorKey =
  | 'codeRequired'
  | 'codeTooLong'
  | 'duplicateCode'
  | 'nameRequired'
  | 'nameTooLong'
  | 'invalidCategory'
  | 'unitTooLong'
  | 'invalidQuantity'
  | 'invalidUnitRate'
  | 'invalidAmount'
  | 'amountRequired'
  | 'invalidThreshold'
  | 'noteTooLong';

export interface ParsedBudgetLineImportRow {
  rowIndex: number;
  code: string;
  name: string;
  category: ProjectBudgetLineCategoryContract;
  rawCategory: string;
  unit: string;
  plannedQuantity: string;
  plannedUnitRate: string;
  plannedAmount: string;
  resolvedPlannedAmount: string | null;
  alertThresholdPct: number;
  note: string;
  errors: BudgetLineImportRowErrorKey[];
  item: ProjectBudgetLineBulkUpsertItem | null;
}

type ImportColumnKey =
  | 'code'
  | 'name'
  | 'category'
  | 'unit'
  | 'plannedQuantity'
  | 'plannedUnitRate'
  | 'plannedAmount'
  | 'alertThresholdPct'
  | 'note';

const DEFAULT_COLUMN_ORDER: readonly ImportColumnKey[] = [
  'code',
  'name',
  'category',
  'unit',
  'plannedQuantity',
  'plannedUnitRate',
  'plannedAmount',
  'alertThresholdPct',
  'note',
];

function stripDiacriticsLower(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .trim();
}

const HEADER_ALIASES: Readonly<Record<string, ImportColumnKey>> = {
  code: 'code',
  'line code': 'code',
  'budget code': 'code',
  'boq code': 'code',
  ma: 'code',
  'ma hang muc': 'code',
  'ma du toan': 'code',
  'ma boq': 'code',
  name: 'name',
  title: 'name',
  'line name': 'name',
  description: 'name',
  ten: 'name',
  'ten hang muc': 'name',
  'hang muc': 'name',
  category: 'category',
  group: 'category',
  type: 'category',
  nhom: 'category',
  'nhom chi phi': 'category',
  loai: 'category',
  unit: 'unit',
  uom: 'unit',
  dvt: 'unit',
  'don vi': 'unit',
  'don vi tinh': 'unit',
  qty: 'plannedQuantity',
  quantity: 'plannedQuantity',
  'planned quantity': 'plannedQuantity',
  planned_quantity: 'plannedQuantity',
  kl: 'plannedQuantity',
  'khoi luong': 'plannedQuantity',
  'so luong': 'plannedQuantity',
  rate: 'plannedUnitRate',
  'unit rate': 'plannedUnitRate',
  'unit price': 'plannedUnitRate',
  'planned unit rate': 'plannedUnitRate',
  planned_unit_rate: 'plannedUnitRate',
  'don gia': 'plannedUnitRate',
  amount: 'plannedAmount',
  total: 'plannedAmount',
  budget: 'plannedAmount',
  planned: 'plannedAmount',
  'planned amount': 'plannedAmount',
  planned_amount: 'plannedAmount',
  'du toan': 'plannedAmount',
  'thanh tien': 'plannedAmount',
  'gia tri': 'plannedAmount',
  'gia tri du toan': 'plannedAmount',
  threshold: 'alertThresholdPct',
  'alert threshold': 'alertThresholdPct',
  'alert threshold pct': 'alertThresholdPct',
  alert_threshold_pct: 'alertThresholdPct',
  'nguong canh bao': 'alertThresholdPct',
  'canh bao': 'alertThresholdPct',
  note: 'note',
  notes: 'note',
  'ghi chu': 'note',
};

const CATEGORY_ALIASES: Readonly<Record<string, ProjectBudgetLineCategoryContract>> = {
  materials: 'materials',
  material: 'materials',
  'vat tu': 'materials',
  'nguyen vat lieu': 'materials',
  subcontractor: 'subcontractor',
  subcontract: 'subcontractor',
  contractor: 'subcontractor',
  'thau phu': 'subcontractor',
  'nha thau phu': 'subcontractor',
  'ctv ngoai': 'subcontractor',
  labor: 'labor',
  labour: 'labor',
  'nhan cong': 'labor',
  'nhan su': 'labor',
  equipment: 'equipment',
  'thiet bi': 'equipment',
  'may moc': 'equipment',
  travel: 'travel',
  'cong tac': 'travel',
  'di lai': 'travel',
  'van chuyen': 'travel',
  software: 'software',
  'phan mem': 'software',
  'cong cu': 'software',
  overhead: 'overhead',
  'quan ly': 'overhead',
  'chi phi chung': 'overhead',
  other: 'other',
  khac: 'other',
};

const CATEGORY_SET = new Set<string>(PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT);

export function resolveImportCategory(
  raw: string,
): { category: ProjectBudgetLineCategoryContract; valid: boolean } {
  const trimmed = raw.trim();
  if (trimmed === '') return { category: 'other', valid: true };
  const lower = trimmed.toLowerCase();
  if (CATEGORY_SET.has(lower)) {
    return { category: lower as ProjectBudgetLineCategoryContract, valid: true };
  }
  const normalized = stripDiacriticsLower(trimmed).replace(/\s+/g, ' ');
  const mapped = CATEGORY_ALIASES[normalized];
  if (mapped) return { category: mapped, valid: true };
  return { category: 'other', valid: false };
}

/**
 * Normalizes a pasted/uploaded numeric string (supporting grouped thousands such as
 * "1,500,000" or "1 500 000" and plain decimals such as "12.5") without float conversion.
 */
export function normalizeImportNumericString(raw: string): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (compact === '') return '';
  // Comma-grouped integers/decimals like 1,500,000 or 1,500,000.25
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(compact)) {
    return compact.replaceAll(',', '');
  }
  // Dot-grouped integers with comma decimal like 1.500.000 or 1.500.000,25 (Vietnamese Excel locale)
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(compact)) {
    return compact.replaceAll('.', '').replace(',', '.');
  }
  // Single comma decimal like 12,5
  if (/^\d+,\d+$/.test(compact)) {
    return compact.replace(',', '.');
  }
  return compact;
}

function detectDelimiter(text: string): '\t' | ',' | ';' {
  const firstLineEnd = text.search(/\r?\n/);
  const firstLine = firstLineEnd >= 0 ? text.slice(0, firstLineEnd) : text;
  if (firstLine.includes('\t')) return '\t';
  const commas = (firstLine.match(/,/g) ?? []).length;
  const semis = (firstLine.match(/;/g) ?? []).length;
  if (semis > commas && semis > 0) return ';';
  return ',';
}

export function parseDelimitedText(rawText: string): string[][] {
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  if (text.trim() === '') return [];
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell === '') {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(cell);
      cell = '';
      continue;
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      continue;
    }
    if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      continue;
    }
    cell += ch;
  }

  row.push(cell);
  if (row.some((c) => c.trim() !== '')) {
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

export function sheetRowsToMatrix(sheetRows: SheetRows): string[][] {
  const rowNumbers = [...sheetRows.keys()].sort((a, b) => a - b);
  const matrix: string[][] = [];
  for (const rowNo of rowNumbers) {
    const cellMap = sheetRows.get(rowNo);
    if (!cellMap || cellMap.size === 0) continue;
    let maxCol = 0;
    for (const col of cellMap.keys()) {
      if (col > maxCol) maxCol = col;
    }
    const rowValues: string[] = [];
    for (let c = 0; c <= maxCol; c += 1) {
      const cell = cellMap.get(c);
      if (!cell) {
        rowValues.push('');
      } else if (cell.kind === 'number' && cell.pad !== undefined && /^\d+$/.test(cell.value)) {
        rowValues.push(cell.value.padStart(cell.pad, '0'));
      } else {
        rowValues.push(cell.value);
      }
    }
    if (rowValues.some((v) => v.trim() !== '')) {
      matrix.push(rowValues);
    }
  }
  return matrix;
}

function detectHeaderColumnMap(firstRow: readonly string[]): Map<ImportColumnKey, number> | null {
  const map = new Map<ImportColumnKey, number>();
  for (let i = 0; i < firstRow.length; i += 1) {
    const normalized = stripDiacriticsLower(firstRow[i] ?? '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    const key = HEADER_ALIASES[normalized];
    if (key && !map.has(key)) {
      map.set(key, i);
    }
  }
  if (map.size >= 2 && (map.has('code') || map.has('name') || map.has('plannedAmount'))) {
    return map;
  }
  return null;
}

export function parseBudgetLineImportMatrix(
  matrix: readonly (readonly string[])[],
): ParsedBudgetLineImportRow[] {
  const nonEmpty = matrix.filter((row) => row.some((c) => c.trim() !== ''));
  if (nonEmpty.length === 0) return [];

  const headerMap = detectHeaderColumnMap(nonEmpty[0]!);
  const startIdx = headerMap ? 1 : 0;
  const colIndexOf = (key: ImportColumnKey): number => {
    if (headerMap) return headerMap.get(key) ?? -1;
    return DEFAULT_COLUMN_ORDER.indexOf(key);
  };

  const cellAt = (row: readonly string[], key: ImportColumnKey): string => {
    const idx = colIndexOf(key);
    if (idx < 0 || idx >= row.length) return '';
    return (row[idx] ?? '').trim();
  };

  const seenCodes = new Map<string, number>();
  const parsed: ParsedBudgetLineImportRow[] = [];

  for (let i = startIdx; i < nonEmpty.length; i += 1) {
    const row = nonEmpty[i]!;
    const rowIndex = i + 1;
    const code = cellAt(row, 'code');
    const name = cellAt(row, 'name');
    const rawCategory = cellAt(row, 'category');
    const unit = cellAt(row, 'unit');
    const plannedQuantity = normalizeImportNumericString(cellAt(row, 'plannedQuantity'));
    const plannedUnitRate = normalizeImportNumericString(cellAt(row, 'plannedUnitRate'));
    const plannedAmount = normalizeImportNumericString(cellAt(row, 'plannedAmount'));
    const rawThreshold = cellAt(row, 'alertThresholdPct');
    const note = cellAt(row, 'note');

    const errors: BudgetLineImportRowErrorKey[] = [];

    if (code === '') {
      errors.push('codeRequired');
    } else if (code.length > PROJECT_BUDGET_LINE_CODE_MAX) {
      errors.push('codeTooLong');
    } else {
      const lowerCode = code.toLowerCase();
      if (seenCodes.has(lowerCode)) {
        errors.push('duplicateCode');
      } else {
        seenCodes.set(lowerCode, parsed.length);
      }
    }

    if (name === '') {
      errors.push('nameRequired');
    } else if (name.length > PROJECT_BUDGET_LINE_NAME_MAX) {
      errors.push('nameTooLong');
    }

    const catResult = resolveImportCategory(rawCategory);
    if (!catResult.valid) {
      errors.push('invalidCategory');
    }

    if (unit.length > PROJECT_BUDGET_LINE_UNIT_MAX) {
      errors.push('unitTooLong');
    }

    if (plannedQuantity !== '' && !POSITIVE_QTY_6_RE.test(plannedQuantity)) {
      errors.push('invalidQuantity');
    }

    if (plannedUnitRate !== '' && !NON_NEGATIVE_MONEY_4_RE.test(plannedUnitRate)) {
      errors.push('invalidUnitRate');
    }

    let resolvedPlannedAmount: string | null = null;
    if (plannedAmount !== '') {
      if (!NON_NEGATIVE_MONEY_4_RE.test(plannedAmount)) {
        errors.push('invalidAmount');
      } else {
        const dec = money(plannedAmount);
        if (!dec.isFinite() || dec.isNegative() || dec.greaterThan(AMOUNT_MAX_DEC)) {
          errors.push('invalidAmount');
        } else {
          resolvedPlannedAmount = dec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
        }
      }
    } else if (plannedQuantity !== '' && plannedUnitRate !== '') {
      if (POSITIVE_QTY_6_RE.test(plannedQuantity) && NON_NEGATIVE_MONEY_4_RE.test(plannedUnitRate)) {
        const computed = money(plannedQuantity)
          .mul(money(plannedUnitRate))
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        if (!computed.isFinite() || computed.isNegative() || computed.greaterThan(AMOUNT_MAX_DEC)) {
          errors.push('invalidAmount');
        } else {
          resolvedPlannedAmount = computed.isZero() ? '0.0000' : computed.toFixed(4);
        }
      }
    } else {
      errors.push('amountRequired');
    }

    let alertThresholdPct = PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT;
    if (rawThreshold !== '') {
      const cleanedPct = rawThreshold.replace(/%$/, '').trim();
      if (!/^\d+$/.test(cleanedPct)) {
        errors.push('invalidThreshold');
      } else {
        const n = Number(cleanedPct);
        if (
          !Number.isInteger(n) ||
          n < PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MIN ||
          n > PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MAX
        ) {
          errors.push('invalidThreshold');
        } else {
          alertThresholdPct = n;
        }
      }
    }

    if (note.length > PROJECT_BUDGET_LINE_NOTE_MAX) {
      errors.push('noteTooLong');
    }

    const item: ProjectBudgetLineBulkUpsertItem | null =
      errors.length === 0
        ? {
            code,
            name,
            category: catResult.category,
            ...(unit !== '' ? { unit } : { unit: null }),
            ...(plannedQuantity !== '' ? { plannedQuantity } : { plannedQuantity: null }),
            ...(plannedUnitRate !== '' ? { plannedUnitRate } : { plannedUnitRate: null }),
            ...(plannedAmount !== ''
              ? { plannedAmount }
              : resolvedPlannedAmount !== null && (plannedQuantity === '' || plannedUnitRate === '')
                ? { plannedAmount: resolvedPlannedAmount }
                : {}),
            sourceKind: 'csv_import',
            alertThresholdPct,
            ...(note !== '' ? { note } : { note: null }),
          }
        : null;

    parsed.push({
      rowIndex,
      code,
      name,
      category: catResult.category,
      rawCategory,
      unit,
      plannedQuantity,
      plannedUnitRate,
      plannedAmount,
      resolvedPlannedAmount,
      alertThresholdPct,
      note,
      errors,
      item,
    });
  }

  return parsed;
}

export function seedRowsToDelimitedText(rows: readonly BudgetLineSeedRow[]): string {
  const header = [
    'code',
    'name',
    'category',
    'unit',
    'planned_quantity',
    'planned_unit_rate',
    'planned_amount',
    'alert_threshold_pct',
    'note',
  ].join('\t');
  const lines = rows.map((row) =>
    [
      row.code,
      row.name,
      row.category,
      row.unit ?? '',
      row.plannedQuantity ?? '',
      row.plannedUnitRate ?? '',
      row.plannedAmount ?? '',
      row.alertThresholdPct !== undefined ? String(row.alertThresholdPct) : '',
      row.note ?? '',
    ]
      .map((cell) => cell.replaceAll('\t', ' ').replace(/\r?\n/g, ' '))
      .join('\t'),
  );
  return [header, ...lines].join('\n');
}

export function buildBudgetLineTemplateXlsx(labels: {
  sheetName: string;
  headers: readonly string[];
  sampleRow: readonly string[];
}): Uint8Array {
  return writeWorkbook([
    {
      name: labels.sheetName.slice(0, 31) || 'BOQ',
      widths: [14, 34, 18, 12, 14, 18, 20, 14, 28],
      headerRows: 1,
      textColumns: [0, 1, 2, 3, 8],
      amountColumns: [4, 5, 6],
      rows: [labels.headers, labels.sampleRow],
      formattedBlankRows: 20,
    },
  ]);
}

function downloadBinary(filename: string, data: Uint8Array, mimeType: string): void {
  const blob = new Blob([data as Uint8Array<ArrayBuffer>], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  try {
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    anchor.remove();
    URL.revokeObjectURL(url);
    throw err;
  }
}

export interface ProjectBudgetLineImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectCurrency: ProjectBudgetCurrency;
  initialRows?: readonly BudgetLineSeedRow[] | null | undefined;
  onImported?: ((result: ProjectBudgetLineBulkUpsertResult) => void) | undefined;
}

function ProjectBudgetLineImportDialogContent({
  onOpenChange,
  projectId,
  projectCurrency,
  initialRows,
  onImported,
}: Omit<ProjectBudgetLineImportDialogProps, 'open'>) {
  const t = useTranslations('projects.budgetLines');
  const common = useTranslations('common');
  const f = useFormat();
  const idPrefix = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const selectionSeqRef = useRef(0);
  const idempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [rawText, setRawText] = useState<string>(() =>
    initialRows && initialRows.length > 0 ? seedRowsToDelimitedText(initialRows) : '',
  );
  const [uploadedMatrix, setUploadedMatrix] = useState<string[][] | null>(null);
  const [uploadedFilename, setUploadedFilename] = useState<string | null>(null);
  const [removedRowIndices, setRemovedRowIndices] = useState<ReadonlySet<number>>(() => new Set());
  const [readError, setReadError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    idempotencyRef.current.rotate();
    setUploadedMatrix(null);
    setUploadedFilename(null);
    setRemovedRowIndices(new Set());
    setReadError(null);
    if (initialRows && initialRows.length > 0) {
      setRawText(seedRowsToDelimitedText(initialRows));
    } else {
      setRawText('');
    }
  }, [projectId, initialRows]);

  const bulkUpsertMutation = useMutation(orpc.projects.budgetLines.bulkUpsert.mutationOptions());

  const parsedRows = useMemo(() => {
    const matrix = uploadedMatrix ?? parseDelimitedText(rawText);
    const allRows = parseBudgetLineImportMatrix(matrix);
    if (removedRowIndices.size === 0) return allRows;
    // Re-parse without removed rows so duplicate-code errors clear automatically.
    const headerMap = matrix.length > 0 ? detectHeaderColumnMap(matrix[0]!) : null;
    const keptMatrix = matrix.filter((_row, idx) => {
      if (headerMap && idx === 0) return true;
      return !removedRowIndices.has(idx + 1);
    });
    return parseBudgetLineImportMatrix(keptMatrix);
  }, [uploadedMatrix, rawText, removedRowIndices]);

  const validRows = useMemo(
    () => parsedRows.filter((row) => row.item !== null),
    [parsedRows],
  );
  const invalidRows = useMemo(
    () => parsedRows.filter((row) => row.errors.length > 0),
    [parsedRows],
  );
  const exceedsBatchMax = parsedRows.length > PROJECT_BUDGET_LINE_BULK_UPSERT_MAX;

  const totalPlannedDec = useMemo(() => {
    let total = ZERO;
    for (const row of validRows) {
      if (row.resolvedPlannedAmount !== null) {
        total = total.plus(money(row.resolvedPlannedAmount));
      }
    }
    return total.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
  }, [validRows]);

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    setReadError(null);
    if (!file) return;
    const mySeq = ++selectionSeqRef.current;

    if (file.size > MAX_XLSX_BYTES) {
      setReadError(t('import.errors.tooLarge'));
      return;
    }

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
      const isTextName = /\.(csv|tsv|txt)$/i.test(file.name);
      const isXlsxName = /\.xlsx$/i.test(file.name);

      let matrix: string[][];
      if (isXlsxName || (isZip && !isTextName)) {
        const sheet = await readFirstSheet(bytes, { refuseMacros: true, refuseFormulas: true });
        matrix = sheetRowsToMatrix(sheet);
      } else if (isZip) {
        try {
          const sheet = await readFirstSheet(bytes, { refuseMacros: true, refuseFormulas: true });
          matrix = sheetRowsToMatrix(sheet);
        } catch (err) {
          if (err instanceof XlsxError && err.reason === 'not_xlsx') {
            matrix = parseDelimitedText(new TextDecoder('utf-8').decode(bytes));
          } else {
            throw err;
          }
        }
      } else {
        matrix = parseDelimitedText(new TextDecoder('utf-8').decode(bytes));
      }

      if (!mountedRef.current || mySeq !== selectionSeqRef.current) return;
      if (matrix.length === 0) {
        setReadError(t('import.errors.emptyFile'));
        return;
      }
      idempotencyRef.current.rotate();
      setUploadedFilename(file.name);
      setUploadedMatrix(matrix);
      setRemovedRowIndices(new Set());
    } catch (err) {
      if (!mountedRef.current || mySeq !== selectionSeqRef.current) return;
      if (err instanceof XlsxError) {
        const keyMap: Record<XlsxError['reason'], string> = {
          too_large: 'import.errors.tooLarge',
          macro: 'import.errors.macroRefused',
          formula: 'import.errors.formulaRefused',
          unsupported: 'import.errors.unsupportedFile',
          not_xlsx: 'import.errors.notXlsx',
        };
        setReadError(t(keyMap[err.reason]));
      } else {
        setReadError(t('import.errors.unreadableFile'));
      }
    }
  };

  const handleDownloadTemplate = () => {
    const bytes = buildBudgetLineTemplateXlsx({
      sheetName: t('import.templateSheetName'),
      headers: [
        t('columns.code'),
        t('columns.name'),
        t('columns.category'),
        t('columns.unit'),
        t('columns.quantity'),
        t('columns.unitRate'),
        t('columns.plannedAmount'),
        t('columns.threshold'),
        t('columns.note'),
      ],
      sampleRow: [
        'BOQ-01',
        t('import.templateSampleName'),
        'materials',
        t('import.templateSampleUnit'),
        '10',
        '500000',
        '5000000',
        '80',
        '',
      ],
    });
    downloadBinary(
      'ludy-boq-template.xlsx',
      bytes,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
  };

  const handleSubmit = () => {
    if (
      bulkUpsertMutation.isPending ||
      validRows.length === 0 ||
      invalidRows.length > 0 ||
      exceedsBatchMax
    ) {
      return;
    }

    const items: ProjectBudgetLineBulkUpsertItem[] = validRows
      .map((row) => row.item)
      .filter((item): item is ProjectBudgetLineBulkUpsertItem => item !== null);
    if (items.length === 0) return;

    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    bulkUpsertMutation.mutate(
      {
        projectId,
        items,
        idempotencyKey: idempotencyRef.current.current(),
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          idempotencyRef.current.rotate();
          void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
          void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
          onImported?.(res);
          if (mountedRef.current) {
            onOpenChange(false);
          }
        },
      },
    );
  };

  const canSubmit =
    !bulkUpsertMutation.isPending &&
    validRows.length > 0 &&
    invalidRows.length === 0 &&
    !exceedsBatchMax;

  return (
    <DialogContent
      closeLabel={common('close')}
      className="sm:max-w-4xl"
      data-testid="budget-line-import-dialog"
    >
      <DialogHeader>
        <DialogTitle>{t('import.title')}</DialogTitle>
        <DialogDescription>{t('import.desc')}</DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3">
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-file`} className="text-xs font-medium text-foreground">
              {t('import.uploadLabel')}
            </Label>
            <p className="text-xs text-muted-foreground">{t('import.uploadHint')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              id={`${idPrefix}-file`}
              type="file"
              accept=".csv,.tsv,.txt,.xlsx"
              onChange={(e) => void handleFileChange(e)}
              className="sr-only"
              data-testid="budget-line-import-file-input"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs md:min-h-9"
              onClick={() => fileInputRef.current?.click()}
              data-testid="budget-line-import-choose-file-btn"
            >
              {t('import.chooseFileBtn')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 text-xs md:min-h-9"
              onClick={handleDownloadTemplate}
              data-testid="budget-line-import-template-btn"
            >
              {t('import.downloadTemplateBtn')}
            </Button>
          </div>
        </div>

        {uploadedFilename && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs"
            data-testid="budget-line-import-uploaded-file"
          >
            <span className="font-medium text-foreground">
              {t('import.fileLoadedNotice', { name: uploadedFilename })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => {
                setUploadedFilename(null);
                setUploadedMatrix(null);
                setRemovedRowIndices(new Set());
                if (fileInputRef.current) fileInputRef.current.value = '';
              }}
            >
              {t('import.clearFileBtn')}
            </Button>
          </div>
        )}

        {!uploadedMatrix && (
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-paste`} className="text-xs">
              {t('import.pasteLabel')}
            </Label>
            <Textarea
              id={`${idPrefix}-paste`}
              rows={5}
              value={rawText}
              placeholder={t('import.pastePlaceholder')}
              onChange={(e) => {
                setReadError(null);
                idempotencyRef.current.rotate();
                setRemovedRowIndices(new Set());
                setRawText(e.target.value);
              }}
              className="font-mono text-xs"
              data-testid="budget-line-import-textarea"
            />
            <p className="text-xs text-muted-foreground">{t('import.columnsFormatHint')}</p>
          </div>
        )}

        {readError && <ErrorText>{readError}</ErrorText>}

        {exceedsBatchMax && (
          <Alert variant="destructive" data-testid="budget-line-import-max-error">
            <AlertDescription className="text-xs">
              {t('import.errors.tooManyRows', {
                max: String(PROJECT_BUDGET_LINE_BULK_UPSERT_MAX),
                count: String(parsedRows.length),
              })}
            </AlertDescription>
          </Alert>
        )}

        {parsedRows.length > 0 && (
          <div className="space-y-2" data-testid="budget-line-import-preview">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="tabular-nums">
                  {t('import.summaryTotal', { count: String(parsedRows.length) })}
                </Badge>
                <Badge variant="success" className="tabular-nums">
                  {t('import.summaryValid', { count: String(validRows.length) })}
                </Badge>
                {invalidRows.length > 0 && (
                  <Badge variant="destructive" className="tabular-nums">
                    {t('import.summaryInvalid', { count: String(invalidRows.length) })}
                  </Badge>
                )}
              </div>
              <span className="font-semibold text-foreground tabular-nums">
                {t('import.summaryPlannedTotal', {
                  amount: f.money(totalPlannedDec, projectCurrency),
                })}
              </span>
            </div>

            <div
              tabIndex={0}
              role="region"
              aria-label={t('import.previewTableAria')}
              className="max-h-64 overflow-auto rounded-lg border border-border"
            >
              <Table className="text-xs">
                <TableHeader className="sticky top-0 z-10 bg-muted/80">
                  <TableRow>
                    <TableHead scope="col" className="px-2.5 py-2">
                      #
                    </TableHead>
                    <TableHead scope="col" className="px-2.5 py-2">
                      {t('columns.code')}
                    </TableHead>
                    <TableHead scope="col" className="px-2.5 py-2">
                      {t('columns.name')}
                    </TableHead>
                    <TableHead scope="col" className="px-2.5 py-2">
                      {t('columns.category')}
                    </TableHead>
                    <TableHead scope="col" className="px-2.5 py-2 text-right">
                      {t('columns.plannedAmount')}
                    </TableHead>
                    <TableHead scope="col" className="px-2.5 py-2">
                      {t('columns.status')}
                    </TableHead>
                    <TableHead scope="col" className="px-2.5 py-2 text-right">
                      <span className="sr-only">{t('columns.actions')}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="tabular-nums">
                  {parsedRows.map((row) => (
                    <TableRow key={row.rowIndex} data-testid={`budget-line-import-row-${row.rowIndex}`}>
                      <TableCell className="px-2.5 py-1.5 text-muted-foreground">
                        {row.rowIndex}
                      </TableCell>
                      <TableCell className="px-2.5 py-1.5 font-medium text-foreground">
                        {row.code || '-'}
                      </TableCell>
                      <TableCell className="max-w-52 truncate px-2.5 py-1.5 text-foreground">
                        {row.name || '-'}
                      </TableCell>
                      <TableCell className="px-2.5 py-1.5 text-muted-foreground">
                        {t(`categories.${row.category}`)}
                      </TableCell>
                      <TableCell className="px-2.5 py-1.5 text-right font-medium text-foreground">
                        {row.resolvedPlannedAmount !== null
                          ? f.money(row.resolvedPlannedAmount, projectCurrency)
                          : '-'}
                      </TableCell>
                      <TableCell className="px-2.5 py-1.5">
                        {row.errors.length === 0 ? (
                          <Badge variant="success" className="h-5 px-1.5 text-xs">
                            {t('import.rowValidBadge')}
                          </Badge>
                        ) : (
                          <span className="text-destructive">
                            {row.errors.map((errKey) => t(`import.rowErrors.${errKey}`)).join('; ')}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="px-2.5 py-1.5 text-right">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 px-2 text-xs text-muted-foreground hover:text-destructive md:min-h-8"
                          onClick={() => {
                            idempotencyRef.current.rotate();
                            setRemovedRowIndices((prev) => {
                              const next = new Set(prev);
                              next.add(row.rowIndex);
                              return next;
                            });
                          }}
                        >
                          {t('import.removeRowBtn')}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        )}

        {bulkUpsertMutation.error && <ErrorText>{errorMessage(bulkUpsertMutation.error)}</ErrorText>}
      </div>

      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={bulkUpsertMutation.isPending}
          onClick={() => onOpenChange(false)}
        >
          {t('cancelBtn')}
        </Button>
        <Button
          type="button"
          className="min-h-11"
          disabled={!canSubmit}
          loading={bulkUpsertMutation.isPending}
          onClick={handleSubmit}
          data-testid="budget-line-import-submit-btn"
        >
          {bulkUpsertMutation.isPending
            ? t('import.importingBtn')
            : t('import.confirmBtn', { count: String(validRows.length) })}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function ProjectBudgetLineImportDialog(props: ProjectBudgetLineImportDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open && (
        <ProjectBudgetLineImportDialogContent
          onOpenChange={props.onOpenChange}
          projectId={props.projectId}
          projectCurrency={props.projectCurrency}
          initialRows={props.initialRows}
          onImported={props.onImported}
        />
      )}
    </Dialog>
  );
}
