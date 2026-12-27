// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Wave 29-3 (Refs #13188): Project & Contract P&L UI, CSV export,
// optional cost-object tag validation/normalization, and voucher effective tag inheritance.
// Zero JS floats and zero runtime DOM dependencies.
import type {
  CostObjectKind,
  CostObjectTag,
  CostingProjectPnlBucketOut,
  CostingProjectPnlPeriodKind,
  CostingProjectPnlReportOut,
} from '@ludy/kernel-contract';

import { neutralizeHandoverCsvCell } from './tb-supporting-csv.ts';

export const COST_OBJECT_CODE_MAX = 64;
const RESERVED_COST_OBJECT_CODES: readonly string[] = ['UNASSIGNED', 'OTHER_ASSIGNED'];
const PROJECT_PNL_CSV_UTF8_BOM = '\uFEFF';

export interface CostObjectDraft {
  kind: CostObjectKind | '';
  code: string;
  id: string | null;
}

export const EMPTY_COST_OBJECT_DRAFT: CostObjectDraft = {
  kind: '',
  code: '',
  id: null,
};

// The form's draft of a stored tag, as a copied line starts with it (#13204); an untagged line starts empty.
export function costObjectDraftOf(tag: CostObjectTag | null | undefined): CostObjectDraft {
  return tag ? { kind: tag.kind, code: tag.code, id: tag.id ?? null } : { ...EMPTY_COST_OBJECT_DRAFT };
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type CostObjectValidationError =
  | 'code_required'
  | 'code_too_long'
  | 'control_chars'
  | 'reserved_code';

type CostObjectValidationResult =
  | { ok: true; value: CostObjectTag | null }
  | { ok: false; error: CostObjectValidationError };

export function validateCostObjectDraft(draft: CostObjectDraft | undefined): CostObjectValidationResult {
  if (!draft || draft.kind === '') {
    return { ok: true, value: null };
  }
  const trimmed = draft.code.trim();
  if (!trimmed) {
    return { ok: false, error: 'code_required' };
  }
  if (trimmed.length > COST_OBJECT_CODE_MAX) {
    return { ok: false, error: 'code_too_long' };
  }
  if (hasControlChars(trimmed)) {
    return { ok: false, error: 'control_chars' };
  }
  const upper = trimmed.toUpperCase();
  if (RESERVED_COST_OBJECT_CODES.includes(upper)) {
    return { ok: false, error: 'reserved_code' };
  }
  return {
    ok: true,
    value: {
      kind: draft.kind,
      code: upper,
      ...(draft.id ? { id: draft.id } : {}),
    },
  };
}

// Derives a stable, rename-proof uppercase costing code from the random tail of a project UUIDv7 ID.
// Using the trailing 12 hex characters avoids UUIDv7 timestamp-prefix collisions and prevents P&L
// splits when a project is renamed (users can still type a custom code manually if desired).
export function deriveProjectCostCode(_name: string, id: string): string {
  const cleaned = id.replaceAll('-', '').toUpperCase();
  const tail = cleaned.slice(-12) || 'ITEM';
  return `PRJ-${tail}`;
}

// Mirrors modules/finance/src/cash-voucher.ts inheritance rule:
// an explicit `null` on a voucher line opts out of the voucher-level default tag.
export function resolveEffectiveVoucherLineCostObject(
  lineTag: CostObjectTag | null | undefined,
  voucherTag: CostObjectTag | null | undefined,
): CostObjectTag | null {
  if (lineTag !== undefined) return lineTag;
  return voucherTag ?? null;
}

export function quarterOfMonth(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return `${new Date().getFullYear()}-Q1`;
  const year = match[1]!;
  const m = Number(match[2]);
  const q = Math.min(4, Math.max(1, Math.ceil(m / 3)));
  return `${year}-Q${q}`;
}

export function buildProjectPnlQuarterOptions(months: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of months) {
    const q = quarterOfMonth(m);
    if (!seen.has(q)) {
      seen.add(q);
      out.push(q);
    }
  }
  return out;
}

// Maps a Project P&L period selection to a period key accepted by /$slug/ledger?period=.
export function ledgerDrilldownPeriod(
  periodKind: CostingProjectPnlPeriodKind,
  period: string,
): string {
  if (periodKind === 'quarter' && /^\d{4}-Q[1-4]$/.test(period)) {
    return period;
  }
  if (/^\d{4}-\d{2}$/.test(period)) {
    return period;
  }
  if (/^\d{4}$/.test(period)) {
    return period;
  }
  return period;
}

const PLAIN_NUMBER = /^-?\d+(?:\.\d+)?$/;

export function escapeCostingCsvCell(value: string | null | undefined): string {
  const raw = value ?? '';
  // Preserve plain numeric decimals (including negative profit/loss) so spreadsheet SUM works,
  // while neutralizing formula injection prefixes (=, +, -, @, tab, CR) even after leading
  // whitespace, ASCII control chars, or invisible Unicode characters.
  const safe = PLAIN_NUMBER.test(raw) ? raw : neutralizeHandoverCsvCell(raw);
  if (
    safe.includes(',') ||
    safe.includes(';') ||
    safe.includes('"') ||
    safe.includes('\n') ||
    safe.includes('\r') ||
    safe.includes('\t')
  ) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

interface ProjectPnlCsvLabels {
  period: string;
  range: string;
  kind: string;
  code: string;
  label: string;
  revenue: string;
  directCost: string;
  grossProfit: string;
  opex: string;
  netProfit: string;
  netMarginPct: string;
  status: string;
  entryCount: string;
  kindNames: Readonly<Record<CostObjectKind | 'unassigned' | 'other_assigned' | 'total', string>>;
  statusNames: Readonly<Record<CostingProjectPnlBucketOut['status'], string>>;
}

export function buildProjectPnlCsv(
  report: CostingProjectPnlReportOut,
  rows: readonly CostingProjectPnlBucketOut[],
  labels: ProjectPnlCsvLabels,
  options?: {
    includeSummaryRows?: boolean | undefined;
    includeOtherAssigned?: boolean | undefined;
  },
): string {
  const headerCells = [
    labels.period,
    labels.range,
    labels.kind,
    labels.code,
    labels.label,
    labels.revenue,
    labels.directCost,
    labels.grossProfit,
    labels.opex,
    labels.netProfit,
    labels.netMarginPct,
    labels.status,
    labels.entryCount,
  ];
  const rangeText = `${report.from} .. ${report.to}`;
  const lines = [headerCells.map(escapeCostingCsvCell).join(',')];

  // The two summary buckets carry reserved codes (UNASSIGNED, OTHER_ASSIGNED) and English labels: the file names them in its own language
  // instead (#13204), with no code, as the total row has none.
  const pushBucket = (bucket: CostingProjectPnlBucketOut, kindLabel: string, summary = false) => {
    lines.push(
      [
        report.period,
        rangeText,
        kindLabel,
        summary ? '' : bucket.costObjectCode,
        summary ? kindLabel : bucket.label,
        bucket.revenue,
        bucket.directCost,
        bucket.grossProfit,
        bucket.opex,
        bucket.netProfit,
        bucket.netMarginPct ?? '',
        labels.statusNames[bucket.status],
        String(bucket.entryCount),
      ]
        .map(escapeCostingCsvCell)
        .join(','),
    );
  };

  for (const row of rows) {
    const kindLabel = row.costObjectKind ? labels.kindNames[row.costObjectKind] : labels.kindNames.unassigned;
    pushBucket(row, kindLabel);
  }

  const includeSummaryRows = options?.includeSummaryRows !== false;
  const includeOtherAssigned = options?.includeOtherAssigned ?? includeSummaryRows;
  if (includeOtherAssigned && report.otherAssigned) {
    pushBucket(report.otherAssigned, labels.kindNames.other_assigned, true);
  }
  if (includeSummaryRows) {
    pushBucket(report.unassigned, labels.kindNames.unassigned, true);
    lines.push(
      [
        report.period,
        rangeText,
        labels.kindNames.total,
        '',
        labels.kindNames.total,
        report.totals.revenue,
        report.totals.directCost,
        report.totals.grossProfit,
        report.totals.opex,
        report.totals.netProfit,
        report.totals.netMarginPct ?? '',
        '',
        '',
      ]
        .map(escapeCostingCsvCell)
        .join(','),
    );
  }

  return `${PROJECT_PNL_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}
