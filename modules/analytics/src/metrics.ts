// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 2A: bounded CSV metric import into ludy_analytics.metric_daily (issue #9127, docs/plan/analytics-v1.md).
// Enforces owner/admin user actor, MODULE_OFF gating, max 500 rows/call, strict decimal-string money via @ludy/l10n-vn,
// idempotent upsert on (org_id, source_id, metric_date, metric_key, dimension_hash), and ID/count-only audit log.
import { createHash } from 'node:crypto';
import type { MemberRole } from '@ludy/db';
import {
  ANALYTICS_CSV_MAX_ROWS,
  tableWrite,
  zAnalyticsMetricImportCsvInput,
  type AnalyticsMetricImportCsvResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { analyticsManifest } from './manifest.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DEFAULT_CURRENCY = 'VND';
const MAX_DIMENSION_COLUMNS = 10;
const MAX_DIMENSION_KEY_LEN = 64;
const MAX_DIMENSION_VAL_LEN = 120;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const UINT_RE = /^\d+$/;
// NUMERIC(20, 6) holds 14 integer digits (< 10^14) and 6 fractional digits.
const MAX_ABS_NUMERIC = '100000000000000';

interface ParsedMetricRow {
  metricDate: string;
  metricKey: string;
  valueNumeric: string;
  currencyCode: string;
  sampleCount: string;
  dimensionJson: Record<string, string>;
  dimensionHash: string;
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function parseCsvRows(raw: string): string[][] {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new DomainError('VALIDATION_ERROR', 400, 'CSV contains an unterminated quoted field');
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function hashDimensions(dimensions: Record<string, string>): string {
  const keys = Object.keys(dimensions);
  if (keys.length === 0) return '';
  keys.sort();
  const canonical: Record<string, string> = {};
  for (const key of keys) {
    canonical[key] = dimensions[key]!;
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function parseDecimalValue(raw: string, rowNumber: number): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new DomainError('VALIDATION_ERROR', 400, `CSV row ${rowNumber}: missing numeric value`);
  }
  let parsed;
  try {
    parsed = money(trimmed);
  } catch {
    throw new DomainError('VALIDATION_ERROR', 400, `CSV row ${rowNumber}: invalid decimal value`);
  }
  if (!parsed.isFinite() || parsed.abs().gte(MAX_ABS_NUMERIC)) {
    throw new DomainError('VALIDATION_ERROR', 400, `CSV row ${rowNumber}: numeric value out of range`);
  }
  return parsed.toDecimalPlaces(6).toFixed();
}

export function parseAnalyticsMetricCsv(csv: string, defaultCurrencyCode: string): {
  rowsProcessed: number;
  rows: ParsedMetricRow[];
} {
  const allRows = parseCsvRows(csv);
  if (allRows.length < 2) {
    throw new DomainError('VALIDATION_ERROR', 400, 'CSV must include a header row and at least one data row');
  }

  const headerRow = allRows[0]!.map((cell) => cell.trim().toLowerCase());
  const dataRows = allRows.slice(1);
  if (dataRows.length > ANALYTICS_CSV_MAX_ROWS) {
    throw new DomainError(
      'VALIDATION_ERROR',
      400,
      `CSV import is limited to ${ANALYTICS_CSV_MAX_ROWS} rows per call`,
    );
  }

  let dateIdx = -1;
  let metricIdx = -1;
  let valueIdx = -1;
  let currencyIdx = -1;
  let sampleIdx = -1;
  const dimensionCols: Array<{ idx: number; key: string }> = [];
  const seenHeaders = new Set<string>();

  for (let idx = 0; idx < headerRow.length; idx += 1) {
    const col = headerRow[idx]!;
    if (!col) {
      throw new DomainError('VALIDATION_ERROR', 400, `CSV header column ${idx + 1} is empty`);
    }
    if (seenHeaders.has(col)) {
      throw new DomainError('VALIDATION_ERROR', 400, `CSV header has duplicate column "${col}"`);
    }
    seenHeaders.add(col);

    if (col === 'date' || col === 'metric_date') {
      if (dateIdx !== -1) throw new DomainError('VALIDATION_ERROR', 400, 'CSV header has multiple date columns');
      dateIdx = idx;
    } else if (col === 'metric' || col === 'metric_key') {
      if (metricIdx !== -1) throw new DomainError('VALIDATION_ERROR', 400, 'CSV header has multiple metric columns');
      metricIdx = idx;
    } else if (col === 'value' || col === 'amount' || col === 'value_numeric') {
      if (valueIdx !== -1) throw new DomainError('VALIDATION_ERROR', 400, 'CSV header has multiple value columns');
      valueIdx = idx;
    } else if (col === 'currency' || col === 'currency_code') {
      if (currencyIdx !== -1) throw new DomainError('VALIDATION_ERROR', 400, 'CSV header has multiple currency columns');
      currencyIdx = idx;
    } else if (col === 'sample_count' || col === 'samples' || col === 'count') {
      if (sampleIdx !== -1) throw new DomainError('VALIDATION_ERROR', 400, 'CSV header has multiple sample_count columns');
      sampleIdx = idx;
    } else {
      if (col.length > MAX_DIMENSION_KEY_LEN) {
        throw new DomainError('VALIDATION_ERROR', 400, `CSV dimension column "${col.slice(0, 24)}" is too long`);
      }
      dimensionCols.push({ idx, key: col });
    }
  }

  if (dateIdx === -1 || metricIdx === -1 || valueIdx === -1) {
    throw new DomainError(
      'VALIDATION_ERROR',
      400,
      'CSV header must include date (or metric_date), metric (or metric_key), and value (or amount)',
    );
  }
  if (dimensionCols.length > MAX_DIMENSION_COLUMNS) {
    throw new DomainError(
      'VALIDATION_ERROR',
      400,
      `CSV supports at most ${MAX_DIMENSION_COLUMNS} dimension columns`,
    );
  }

  const deduped = new Map<string, ParsedMetricRow>();
  for (let i = 0; i < dataRows.length; i += 1) {
    const row = dataRows[i]!;
    const rowNumber = i + 2;
    const metricDate = (row[dateIdx] ?? '').trim();
    if (!isValidIsoDate(metricDate)) {
      throw new DomainError('VALIDATION_ERROR', 400, `CSV row ${rowNumber}: date must be a valid YYYY-MM-DD value`);
    }

    const metricKey = (row[metricIdx] ?? '').trim();
    if (metricKey.length < 1 || metricKey.length > 120) {
      throw new DomainError('VALIDATION_ERROR', 400, `CSV row ${rowNumber}: metric key must be 1 to 120 characters`);
    }

    const valueNumeric = parseDecimalValue(row[valueIdx] ?? '', rowNumber);

    const rawCurrency = currencyIdx !== -1 ? (row[currencyIdx] ?? '').trim().toUpperCase() : '';
    const currencyCode = rawCurrency.length > 0 ? rawCurrency : defaultCurrencyCode;
    if (!CURRENCY_RE.test(currencyCode)) {
      throw new DomainError('VALIDATION_ERROR', 400, `CSV row ${rowNumber}: currency must be a 3-letter ISO code`);
    }

    const rawSample = sampleIdx !== -1 ? (row[sampleIdx] ?? '').trim() : '';
    let sampleCount = '0';
    if (rawSample.length > 0) {
      if (!UINT_RE.test(rawSample) || Number(rawSample) > Number.MAX_SAFE_INTEGER) {
        throw new DomainError('VALIDATION_ERROR', 400, `CSV row ${rowNumber}: sample_count must be a non-negative integer`);
      }
      sampleCount = String(Number(rawSample));
    }

    const dimensionJson: Record<string, string> = {};
    for (const dim of dimensionCols) {
      const dimVal = (row[dim.idx] ?? '').trim();
      if (dimVal.length > MAX_DIMENSION_VAL_LEN) {
        throw new DomainError('VALIDATION_ERROR', 400, `CSV row ${rowNumber}: dimension "${dim.key}" exceeds ${MAX_DIMENSION_VAL_LEN} characters`);
      }
      if (dimVal.length > 0) {
        dimensionJson[dim.key] = dimVal;
      }
    }
    const dimensionHash = hashDimensions(dimensionJson);

    const key = `${metricDate}\0${metricKey}\0${dimensionHash}`;
    deduped.set(key, {
      metricDate,
      metricKey,
      valueNumeric,
      currencyCode,
      sampleCount,
      dimensionJson,
      dimensionHash,
    });
  }

  return {
    rowsProcessed: dataRows.length,
    rows: [...deduped.values()],
  };
}

export const analyticsMetricImportCsv = defineCommand({
  name: 'analytics.metric.import_csv',
  input: zAnalyticsMetricImportCsvInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(analyticsManifest.tables, 'ludy_analytics', 'metric_daily', [
      'source_id',
      'metric_date',
      'metric_key',
      'dimension_json',
      'dimension_hash',
      'value_numeric',
      'currency_code',
      'sample_count',
      'updated_at',
    ]),
    tableWrite(analyticsManifest.tables, 'ludy_analytics', 'data_source', [
      'last_synced_at',
      'last_error',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<AnalyticsMetricImportCsvResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in owners or admins can import analytics CSV metrics');
    }

    const source = await ctx.trx
      .selectFrom('ludy_analytics.data_source')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceId)
      .executeTakeFirst();
    if (!source) {
      throw new DomainError('NOT_FOUND', 404, 'Analytics data source not found');
    }

    const parsed = parseAnalyticsMetricCsv(input.csv, input.defaultCurrencyCode ?? DEFAULT_CURRENCY);

    await ctx.trx
      .insertInto('ludy_analytics.metric_daily')
      .values(
        parsed.rows.map((row) => ({
          org_id: ctx.orgId,
          source_id: input.sourceId,
          metric_date: row.metricDate,
          metric_key: row.metricKey,
          dimension_json: JSON.stringify(row.dimensionJson),
          dimension_hash: row.dimensionHash,
          value_numeric: row.valueNumeric,
          currency_code: row.currencyCode,
          sample_count: row.sampleCount,
          updated_at: ctx.now,
        })),
      )
      .onConflict((oc) =>
        oc.columns(['org_id', 'source_id', 'metric_date', 'metric_key', 'dimension_hash']).doUpdateSet({
          dimension_json: (eb) => eb.ref('excluded.dimension_json'),
          value_numeric: (eb) => eb.ref('excluded.value_numeric'),
          currency_code: (eb) => eb.ref('excluded.currency_code'),
          sample_count: (eb) => eb.ref('excluded.sample_count'),
          updated_at: ctx.now,
        }),
      )
      .execute();

    await ctx.trx
      .updateTable('ludy_analytics.data_source')
      .set({
        last_synced_at: ctx.now,
        last_error: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceId)
      .execute();

    const metricKeys = [...new Set(parsed.rows.map((r) => r.metricKey))].sort();
    let minDate = parsed.rows[0]!.metricDate;
    let maxDate = parsed.rows[0]!.metricDate;
    for (const row of parsed.rows) {
      if (row.metricDate < minDate) minDate = row.metricDate;
      if (row.metricDate > maxDate) maxDate = row.metricDate;
    }

    // ID and counts only in audit log (never raw CSV values or dimension text).
    ctx.audit({
      sourceId: input.sourceId,
      rowsProcessed: parsed.rowsProcessed,
      rowsUpserted: parsed.rows.length,
      metricKeyCount: metricKeys.length,
    });

    return {
      sourceId: input.sourceId,
      rowsProcessed: parsed.rowsProcessed,
      rowsUpserted: parsed.rows.length,
      metricKeys,
      dateRange: {
        from: minDate,
        to: maxDate,
      },
    };
  },
});

export const metricCommands = [analyticsMetricImportCsv];
