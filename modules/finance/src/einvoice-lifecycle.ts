// SPDX-License-Identifier: AGPL-3.0-only
// Database-backed e-invoice lifecycle export guard for PMKT exports (Wave 32-1, #13399).
// Reuses existing `ludy_finance.portal_invoice_row`, `ludy_finance.portal_invoice_list`,
// `ludy_finance.purchase_document`, and `ludy_finance.purchase_document_void` tables (zero new tables).
// Blocks PMKT exports when a cancelled or replaced invoice still carries an approved/posted voucher.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  applyLifecycleUpdate,
  mapVietnameseLifecycleLabel,
  type EInvoiceLifecycleStatus,
  type LifecycleUpdateResult,
  type RetainedLifecycleRecord,
} from '@ludy/einvoice';
import type { MemberRole } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import { normalizeNumber } from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  evaluateLifecycleExportGate,
  lifecycleMatchKey,
  mergeLifecycleStatus,
  type LifecycleExportGateResult,
  type LifecycleExportVoucherInput,
  type LifecycleStatusRecordInput,
} from './domain/einvoice-lifecycle.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { JOURNAL_EXPORT_LIMIT } from './queries.ts';
import { latestRevision } from './source-entry.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const LIFECYCLE_PORTAL_ROW_LIMIT = 10_000;
export const LIFECYCLE_EXPORT_GUARD_QUERY = 'finance.einvoice_lifecycle.assert_export_allowed';

function portalRowToLifecycleStatus(status: string, statusLabel: string | null): EInvoiceLifecycleStatus {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'cancelled') return 'cancelled';
  if (normalized === 'replaced') return 'replaced';
  if (normalized === 'adjusted') return 'adjusted_original';
  if (normalized === 'adjustment') return 'adjusted';
  if (normalized === 'original' || normalized === 'replacement') return 'active';
  if (statusLabel) {
    // Text-only Vietnamese label mapper: never apply provider-specific numeric codes to generic GDT portal rows.
    return mapVietnameseLifecycleLabel(statusLabel);
  }
  return 'active';
}

export interface LoadLifecycleStatusesInput {
  readonly legalEntityId: string;
  readonly direction: 'purchase' | 'sale';
  readonly invoiceNumbers?: readonly string[] | undefined;
  readonly limit?: number | undefined;
  readonly extraRecords?: readonly LifecycleStatusRecordInput[] | undefined;
}

// Loads monotonic lifecycle statuses for one legal entity and direction from completed (`status = 'done'`) portal lists,
// bounded by row limit and optional normalized invoice numbers, merged monotonically with caller-supplied snapshots.
export async function loadLifecycleStatusesForEntity(
  ctx: QueryContext,
  input: LoadLifecycleStatusesInput,
): Promise<LifecycleStatusRecordInput[]> {
  const rowLimit = Math.min(Math.max(1, input.limit ?? LIFECYCLE_PORTAL_ROW_LIMIT), LIFECYCLE_PORTAL_ROW_LIMIT);
  const numberFilter =
    input.invoiceNumbers && input.invoiceNumbers.length > 0
      ? [...new Set(input.invoiceNumbers.map((n) => normalizeNumber(n)).filter((n) => n !== ''))]
      : null;

  let query = ctx.trx
    .selectFrom('ludy_finance.portal_invoice_row as r')
    .innerJoin('ludy_finance.portal_invoice_list as l', (join) =>
      join
        .onRef('l.org_id', '=', 'r.org_id')
        .onRef('l.id', '=', 'r.list_id')
        .on('l.legal_entity_id', '=', input.legalEntityId),
    )
    .select([
      'r.legal_entity_id',
      'r.seller_tax_code',
      'r.series',
      'r.number',
      'r.status',
      'r.status_label',
    ])
    .where('r.org_id', '=', ctx.orgId)
    .where('r.legal_entity_id', '=', input.legalEntityId)
    .where('l.direction', '=', input.direction)
    .where('l.status', '=', 'done')
    .where('l.removed_at', 'is', null)
    .orderBy('l.recorded_at', 'desc')
    .limit(rowLimit + 1);

  if (numberFilter && numberFilter.length > 0) {
    // Normalize invoice numbers identically to @ludy/l10n-vn normalizeNumber() and fx-settlement.ts:306 in SQL:
    // strip all whitespace, strip leading zeros only when all digits, otherwise uppercase without dropping leading '0'.
    const normalizedNumberSql = sql<string>`CASE WHEN pg_catalog.regexp_replace(r.number, '[[:space:]]+', '', 'g') ~ '^[0-9]+$' THEN pg_catalog.regexp_replace(pg_catalog.regexp_replace(r.number, '[[:space:]]+', '', 'g'), '^0+(?=[0-9])', '') ELSE pg_catalog.upper(pg_catalog.regexp_replace(r.number, '[[:space:]]+', '', 'g')) END`;
    query = query.where(sql<boolean>`${normalizedNumberSql} = ANY(${numberFilter}::text[])`);
  }

  const rows = await query.execute();
  if (rows.length > rowLimit) {
    // Fail closed rather than silently dropping older terminal cancelled/replaced history rows.
    throw new DomainError(
      'EINVOICE_LIFECYCLE_QUERY_TRUNCATED',
      503,
      'Quá nhiều bản ghi lịch sử hóa đơn để kiểm tra đầy đủ trạng thái hủy/thay thế; hãy thu hẹp phạm vi chứng từ xuất',
      { limit: rowLimit },
    );
  }

  const merged = new Map<string, LifecycleStatusRecordInput>();
  const add = (rec: LifecycleStatusRecordInput): void => {
    const key = lifecycleMatchKey(rec.legalEntityId, rec.sellerTaxCode, rec.invoiceSeries, rec.invoiceNumber);
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, rec);
      return;
    }
    const status = mergeLifecycleStatus(prev.status, rec.status);
    merged.set(key, {
      ...prev,
      status,
      rawStatus: status !== prev.status ? rec.rawStatus : prev.rawStatus,
      ...(prev.documentId || rec.documentId ? { documentId: prev.documentId ?? rec.documentId } : {}),
    });
  };

  for (const row of rows) {
    add({
      legalEntityId: row.legal_entity_id,
      sellerTaxCode: row.seller_tax_code,
      invoiceSeries: row.series,
      invoiceNumber: row.number,
      status: portalRowToLifecycleStatus(row.status, row.status_label),
      rawStatus: row.status_label ?? row.status,
    });
  }

  for (const extra of input.extraRecords ?? []) {
    if (extra.legalEntityId !== input.legalEntityId) continue;
    add(extra);
  }

  return [...merged.values()];
}

export interface CheckLifecycleExportGateInput {
  readonly legalEntityId: string;
  readonly direction: 'purchase' | 'sale';
  readonly vouchers: readonly LifecycleExportVoucherInput[];
  readonly extraRecords?: readonly LifecycleStatusRecordInput[] | undefined;
}

// Evaluates PMKT export gate against live non-voided, non-reversed approved/posted documents and lifecycle statuses.
export async function checkLifecycleExportGate(
  ctx: QueryContext,
  input: CheckLifecycleExportGateInput,
): Promise<LifecycleExportGateResult> {
  const scopedVouchers = input.vouchers.filter((v) => v.legalEntityId === input.legalEntityId);
  if (scopedVouchers.length === 0) {
    return {
      blocked: false,
      checkedVoucherCount: 0,
      blockingFindings: [],
      blockedTotalAmount: '0',
    };
  }

  // Both purchase and sale documents live in ludy_finance.purchase_document (direction = 'purchase' | 'sale'),
  // share purchase_document_void, and post under source_type = 'finance.purchase_document'.
  const docIds = [...new Set(scopedVouchers.map((v) => v.documentId))];
  const voidedRows = await ctx.trx
    .selectFrom('ludy_finance.purchase_document_void')
    .select('document_id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', input.legalEntityId)
    .where(sql<boolean>`document_id = ANY(${docIds}::uuid[])`)
    .execute();
  const voidedIds = new Set(voidedRows.map((r) => r.document_id.toLowerCase()));

  const reversedRows = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .innerJoin('ludy_finance.journal_entry as r', (join) =>
      join
        .onRef('r.org_id', '=', 'e.org_id')
        .onRef('r.legal_entity_id', '=', 'e.legal_entity_id')
        .onRef('r.reverses_entry_id', '=', 'e.id'),
    )
    .select('e.source_id')
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', input.legalEntityId)
    .where(sql<boolean>`e.source_id = ANY(${docIds}::uuid[])`)
    .where('e.reverses_entry_id', 'is', null)
    .where(latestRevision('e'))
    .where('e.source_type', '=', 'finance.purchase_document')
    .execute();
  const reversedIds = new Set(reversedRows.map((r) => r.source_id.toLowerCase()));

  const lifecycleRecords = await loadLifecycleStatusesForEntity(ctx, {
    legalEntityId: input.legalEntityId,
    direction: input.direction,
    invoiceNumbers: scopedVouchers.map((v) => v.invoiceNumber),
    extraRecords: input.extraRecords,
  });

  const normalizedVouchers: LifecycleExportVoucherInput[] = scopedVouchers.map((v) => ({
    ...v,
    voidedOrReversed:
      v.voidedOrReversed === true ||
      voidedIds.has(v.documentId.toLowerCase()) ||
      reversedIds.has(v.documentId.toLowerCase()),
  }));

  return evaluateLifecycleExportGate(normalizedVouchers, lifecycleRecords);
}

const MAX_BLOCKED_DETAIL_ITEMS = 50;

// Throws a structured DomainError (metadata only, zero PII) when a PMKT export is blocked by cancelled/replaced invoices.
export async function assertLifecycleExportAllowed(
  ctx: QueryContext,
  input: CheckLifecycleExportGateInput,
): Promise<LifecycleExportGateResult> {
  const result = await checkLifecycleExportGate(ctx, input);
  if (result.blocked) {
    throw new DomainError(
      'EINVOICE_LIFECYCLE_EXPORT_BLOCKED',
      409,
      `Có ${result.blockingFindings.length} hóa đơn đã hủy/thay thế vẫn đang ghi sổ; hãy đảo chứng từ trước khi xuất PMKT`,
      {
        checkedVoucherCount: result.checkedVoucherCount,
        findingsCount: result.blockingFindings.length,
        blockedTotalAmount: result.blockedTotalAmount,
        statuses: [...new Set(result.blockingFindings.map((f) => f.lifecycleStatus))],
        documentIds: result.blockingFindings.slice(0, MAX_BLOCKED_DETAIL_ITEMS).map((f) => f.documentId),
        blockedItems: result.blockingFindings.slice(0, MAX_BLOCKED_DETAIL_ITEMS).map((f) => ({
          documentId: f.documentId,
          voucherNo: f.voucherNo === f.invoiceNumber ? null : f.voucherNo,
          invoiceSeries: f.invoiceSeries,
          invoiceNumber: f.invoiceNumber,
          lifecycleStatus: f.lifecycleStatus,
          amount: f.amount,
        })),
        truncated: result.blockingFindings.length > MAX_BLOCKED_DETAIL_ITEMS,
      },
    );
  }
  return result;
}

// Monotonically merges a batch of incoming lifecycle snapshots into an existing keyed map,
// guaranteeing retained raw XML bytes are never overwritten.
export function mergeLifecycleSnapshotBatch(
  existingByKey: ReadonlyMap<string, RetainedLifecycleRecord>,
  incomingBatch: readonly Omit<RetainedLifecycleRecord, 'rawXmlSha256'>[],
  legalEntityId: string,
): {
  readonly records: Map<string, RetainedLifecycleRecord>;
  readonly results: readonly LifecycleUpdateResult[];
} {
  const records = new Map<string, RetainedLifecycleRecord>(existingByKey);
  const results: LifecycleUpdateResult[] = [];
  for (const incoming of incomingBatch) {
    const key = lifecycleMatchKey(legalEntityId, incoming.sellerTaxCode, incoming.symbol, incoming.number);
    const existing = records.get(key) ?? null;
    const result = applyLifecycleUpdate(existing, incoming);
    records.set(key, result.record);
    results.push(result);
  }
  return { records, results };
}

// Read-only kernel query invoked by HTTP PMKT/MISA/custom export routes before generating workbooks.
// Loads canonical document metadata server-side under org + legalEntity scope so callers cannot spoof invoice keys.
export const einvoiceLifecycleExportCheckQuery = defineQuery({
  name: LIFECYCLE_EXPORT_GUARD_QUERY,
  input: z.object({
    legalEntityId: zId.optional(),
    direction: z.enum(['purchase', 'sale']),
    documentIds: z.array(zId).max(JOURNAL_EXPORT_LIMIT).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    useRange: z.boolean().optional(),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<LifecycleExportGateResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const uniqueDocIds = [...new Set(input.documentIds ?? [])];
    const checkByRange = uniqueDocIds.length === 0 && (input.useRange === true || input.from !== undefined || input.to !== undefined);
    if (uniqueDocIds.length === 0 && !checkByRange) {
      return {
        blocked: false,
        checkedVoucherCount: 0,
        blockingFindings: [],
        blockedTotalAmount: '0',
      };
    }

    let rows: Array<{
      id: string;
      invoice_series: string;
      invoice_number: string;
      total: string;
      party_tax_code: string | null;
    }>;

    if (uniqueDocIds.length > 0) {
      rows = await ctx.trx
        .selectFrom('ludy_finance.purchase_document as d')
        .innerJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'),
        )
        .select([
          'd.id',
          'd.invoice_series',
          'd.invoice_number',
          'd.total',
          'p.tax_code as party_tax_code',
        ])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.legal_entity_id', '=', legalEntityId)
        .where('d.direction', '=', input.direction)
        .where(sql<boolean>`d.id = ANY(${uniqueDocIds}::uuid[])`)
        .execute();
    } else {
      // Match loadVouchers (queries.ts): select posted non-voided documents by journal_entry.entry_date
      // so late-posted invoices (e.g. invoice_date in Nov, entry_date in Dec) match the exported period.
      let rangeQuery = ctx.trx
        .selectFrom('ludy_finance.journal_entry as j')
        .innerJoin('ludy_finance.purchase_document as d', (join) =>
          join
            .onRef('d.org_id', '=', 'j.org_id')
            .onRef('d.id', '=', 'j.source_id')
            .on('j.source_type', '=', 'finance.purchase_document')
            .on(latestRevision('j')),
        )
        .innerJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'),
        )
        .leftJoin('ludy_finance.purchase_document_void as v', (join) =>
          join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'),
        )
        .select([
          'd.id',
          'd.invoice_series',
          'd.invoice_number',
          'd.total',
          'p.tax_code as party_tax_code',
        ])
        .where('j.org_id', '=', ctx.orgId)
        .where('j.legal_entity_id', '=', legalEntityId)
        .where('d.legal_entity_id', '=', legalEntityId)
        .where('d.direction', '=', input.direction)
        .where('j.reverses_entry_id', 'is', null)
        .where('v.document_id', 'is', null)
        .orderBy('j.entry_date', 'desc')
        .orderBy('j.id', 'desc')
        .limit(JOURNAL_EXPORT_LIMIT + 1);
      if (input.from) {
        rangeQuery = rangeQuery.where('j.entry_date', '>=', input.from);
      }
      if (input.to) {
        rangeQuery = rangeQuery.where('j.entry_date', '<=', input.to);
      }
      rows = await rangeQuery.execute();
    }
    if (checkByRange && rows.length > JOURNAL_EXPORT_LIMIT) {
      throw new DomainError(
        'EINVOICE_LIFECYCLE_QUERY_TRUNCATED',
        503,
        'Quá nhiều chứng từ trong khoảng ngày để kiểm tra trạng thái hủy/thay thế; hãy thu hẹp khoảng ngày xuất',
        { limit: JOURNAL_EXPORT_LIMIT },
      );
    }

    // Match portal-list.ts:586 for sale documents: leave sellerTaxCode null so a branch's
    // 13-digit MST cancelled invoice still matches when uniquely identified by (entity, series, number).
    const vouchers: LifecycleExportVoucherInput[] = rows.map((r) => ({
      documentId: r.id,
      voucherNo: r.invoice_number,
      legalEntityId,
      direction: input.direction,
      sellerTaxCode: input.direction === 'purchase' ? r.party_tax_code : null,
      invoiceSeries: r.invoice_series,
      invoiceNumber: r.invoice_number,
      amount: r.total,
      approvedOrPosted: true,
    }));

    return assertLifecycleExportAllowed(ctx, {
      legalEntityId,
      direction: input.direction,
      vouchers,
    });
  },
});
