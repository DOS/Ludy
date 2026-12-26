// The tax portal's invoice list (issue #465). The accountant exports the month's purchase invoices from
// hoadondientu.gdt.gov.vn ("Tra cứu hóa đơn", "Hóa đơn điện tử mua vào", "Xuất Excel") and uploads the .xlsx here,
// for one client (the org) and one VAT period. The sales export ("Hóa đơn điện tử bán ra", same columns) goes through
// the same commands with direction 'sale' (#2141): the org is then the seller, and the comparison flags a sale the
// tax authority has that the books lack, or that is booked with another amount or VAT (flags only, nothing is written
// to the books):
// - finance.portal_list.import (owners, admins, members; R1) files an uploaded spreadsheet as a pending list of the
//   period and asks the worker to read it.
// - The worker reads the file in crove-extract (kind portal_invoice_list, External-tenant gate T12: nothing is parsed
//   in the API or the worker), checks the sandbox's answer again (importPortalList below) and records the outcome
//   with finance.portal_list.record (system only): the rows, or why the list could not be used.
// - finance.portal_list.remove (owners, admins, members; R1) takes a list out of its period (a wrong file, an older
//   export); it is kept, never deleted.
// - finance.portal_list.reconcile (every role) compares the rows of the period's lists with the purchase documents
//   Ludy recorded and the purchase proposals waiting in the Inbox (domain/portal-reconcile.ts).
// A period's lists of the two directions never mix: each has its own list limit, row limit and reconciliation.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  EXTRACT_LIMITS,
  EXTRACT_LIMIT_RETRIES,
  type ExtractClient,
  type ExtractFailure,
  type ExtractedPortalList,
} from '@ludy/extract-contract';
import {
  MAX_IMPORT_BYTES,
  MAX_PORTAL_LISTS_PER_PERIOD,
  PORTAL_LIST_DIRECTIONS,
  PORTAL_LIST_SKIP_REASONS,
  XLSX_CONTENT_TYPE,
  zId,
  zLocalDate,
  zPortalReconcileInput,
  zPortalThreeWayInput,
  zVatPeriod,
  type PortalExportXlsxOutput,
  type PortalListDirection,
  type PortalListView,
  type PortalReconciliation,
  type PortalThreeWayReconciliation,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { readAccessibleOrgFile } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, readVerified, type BlobStore, type QueryContext, type Runtime } from '@ludy/kernel-runtime';
import { notFeedRemovedBankLine } from './bank-open-line.ts';
import { isCalendarDate, money, normalizeNumber, parseTaxCode, toMoney, type TaxCodeInfo } from '@ludy/l10n-vn';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { portalStatus } from './domain/portal-status.ts';
import { PORTAL_SYNC_CONTENT_TYPE, readSyncedList } from './domain/portal-api.ts';
import {
  portalLookupWindows,
  reconcilePortalList,
  reconcilePortalThreeWay,
  shiftCalendarDate,
  type LudyInvoice,
  type PortalReconcileFilter,
  type PortalRow,
  type Reconciliation,
  type ThreeWayBankLine,
} from './domain/portal-reconcile.ts';
import { buildPortalReconcileWorkbook } from './portal-list-export.ts';
import { vatPeriod, type VatPeriod } from './domain/vat-return.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import {
  isOwnTaxCodeInfo,
  loadOwnTaxCodes,
  ownTaxCodeForEntity,
  ownTaxCodeInfoForEntity,
  parseOwnTaxCodes,
  readSellerInfo,
  type OwnTaxCodes,
  type ParsedOwnTaxCodes,
  type SellerReading,
} from './own-tax-code.ts';
import { latestRevision, reversedSource } from './source-entry.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
export const PORTAL_LIST_ACTOR = { type: 'system' as const, component: 'finance.portal_list' };
// Purchase documents and proposals read for one reconciliation; more is refused rather than cut short.
export const PORTAL_RECONCILE_LIMIT = 20_000;
// Rows of the done lists of one period, all lists together. A list that would take the period past it is recorded as
// failed, so a reconciliation (any role may run it, and the screen polls it while a list is read) reads a bounded
// number of rows (#506).
export const PORTAL_PERIOD_ROW_LIMIT = 50_000;
// Reconciliation items returned per outcome. The summary counts every item; a section past the limit shows its first
// items (in the order of reconcilePortalList) and says how many there are in all.
export const PORTAL_RECONCILE_ITEMS_PER_OUTCOME = 500;
// Settlement grace window (+/- days around VAT period) and max bank lines read for 3-way reconciliation (#7956).
export const PORTAL_THREE_WAY_DEFAULT_GRACE_DAYS = 15;
export const PORTAL_THREE_WAY_BANK_LIMIT = 20_000;
const ROW_INSERT_BATCH = 500;
const vnNumber = (n: number) => n.toLocaleString('vi-VN');
// The lists of one VAT period of one legal entity (#1280) are serialized; portal-sync.ts takes the same lock.
export const portalPeriodLock = (orgId: string, legalEntityId: string, period: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.portal_list:${orgId}:${legalEntityId}:${period}`}, 0))`;

export const portalListImport = defineCommand({
  name: 'finance.portal_list.import',
  // The list of one legal entity's period (#1280): legalEntityId as in zLegalEntityChoice.
  // direction: 'purchase' (the default) for the "mua vào" export, 'sale' for the "bán ra" export (#2141).
  input: z.object({ period: zVatPeriod, fileId: zId, legalEntityId: zId.optional(), direction: z.enum(PORTAL_LIST_DIRECTIONS).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    vatPeriod(input.period);
    const direction: PortalListDirection = input.direction ?? 'purchase';
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const file = await readAccessibleOrgFile(ctx, input.fileId);
    if (file.upload_entity_id !== null && file.upload_entity_id.toLowerCase() !== legalEntityId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Tệp đã tải lên thuộc pháp nhân khác với kỳ đối chiếu cổng thuế');
    }
    // Only a workbook uploaded for an import (purpose 'import': a ZIP container recorded as .xlsx, never sent to
    // extraction). An uploaded or emailed document, even a ZIP, is not a portal list (#506).
    if (file.source !== 'import' || file.content_type !== XLSX_CONTENT_TYPE) {
      throw new DomainError('UNSUPPORTED_TYPE', 415, 'Danh sách hóa đơn phải là tệp Excel .xlsx tải lên ở màn hình đối chiếu với cổng thuế');
    }
    if (Number(file.size_bytes) > MAX_IMPORT_BYTES) throw new DomainError('TOO_LARGE', 413, 'Tệp danh sách vượt quá 10 MB');
    // A portal list is told apart from another company's or the other direction's list by the entity's own tax code (checkPortalList).
    const ownTaxCode = parseTaxCode(ownTaxCodeForEntity(legalEntityId, await loadOwnTaxCodes(ctx)))?.normalized ?? null;
    if (!ownTaxCode) {
      const entity = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name', 'is_default'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      const entityName = entity?.name.replace(/\s+/g, ' ').trim();
      const message =
        entity && !entity.is_default
          ? entityName
            ? `Hãy nhập mã số thuế của pháp nhân "${entityName}" trong Cài đặt trước khi nhập danh sách hóa đơn từ cổng thuế`
            : 'Hãy nhập mã số thuế của chi nhánh / pháp nhân này trong Cài đặt trước khi nhập danh sách hóa đơn từ cổng thuế'
          : 'Hãy nhập mã số thuế của công ty trong Cài đặt trước khi nhập danh sách hóa đơn từ cổng thuế';
      throw new DomainError('TAX_CODE_REQUIRED', 409, message);
    }
    // Serializes imports of one period, so the count below and the unique index agree.
    await portalPeriodLock(ctx.orgId, legalEntityId, input.period).execute(ctx.trx);
    const active = await ctx.trx
      .selectFrom('ludy_finance.portal_invoice_list')
      .select(['id', 'file_id', 'legal_entity_id', 'direction'])
      .where('org_id', '=', ctx.orgId)
      .where('period', '=', input.period)
      .where('removed_at', 'is', null)
      .execute();
    // A file is one period's list once, in whichever entity it was imported (the unique index is per org and period).
    if (active.some((l) => l.file_id === input.fileId)) {
      throw new DomainError('PORTAL_LIST_EXISTS', 409, `Tệp này đã được nhập cho kỳ ${input.period}`);
    }
    if (active.filter((l) => l.legal_entity_id === legalEntityId && l.direction === direction).length >= MAX_PORTAL_LISTS_PER_PERIOD) {
      throw new DomainError('PORTAL_LIST_LIMIT', 409, `Mỗi kỳ nhập tối đa ${MAX_PORTAL_LISTS_PER_PERIOD} danh sách; hãy gỡ bớt danh sách cũ`);
    }
    const list = await ctx.trx
      .insertInto('ludy_finance.portal_invoice_list')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        period: input.period,
        direction,
        file_id: file.id,
        filename: file.filename.slice(0, 255),
        created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ period: input.period, file_id: file.id, legal_entity_id: legalEntityId, direction });
    await ctx.activity(
      'finance.portal_invoice_list',
      list.id,
      'portal_list.imported',
      `Nhập danh sách hóa đơn ${direction === 'sale' ? 'bán ra' : 'mua vào'} từ cổng thuế, kỳ ${input.period}`,
    );
    await ctx.emit('finance.portal_list.import_requested', { listId: list.id });
    return { listId: list.id };
  },
});

export const portalListRemove = defineCommand({
  name: 'finance.portal_list.remove',
  input: z.object({ listId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới gỡ được danh sách');
    const removed = await ctx.trx
      .updateTable('ludy_finance.portal_invoice_list')
      .set({ removed_at: sql<Date>`pg_catalog.now()`, removed_by: ctx.actor.userId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.listId)
      .where('removed_at', 'is', null)
      .returning(['id', 'period'])
      .executeTakeFirst();
    if (!removed) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy danh sách, hoặc danh sách đã được gỡ');
    ctx.audit({ period: removed.period });
    await ctx.activity('finance.portal_invoice_list', removed.id, 'portal_list.removed', `Gỡ danh sách hóa đơn từ cổng thuế khỏi kỳ ${removed.period}`);
    return { listId: removed.id };
  },
});

// The list a worker job reads, while it is still pending.
export const portalListSource = defineQuery({
  name: 'finance.portal_list.source',
  input: z.object({ listId: zId }),
  access: 'system',
  handler: async (ctx, input) => {
    const row = await ctx.trx
      .selectFrom('ludy_finance.portal_invoice_list as l')
      .innerJoin('ludy_kernel.file as f', (join) => join.onRef('f.org_id', '=', 'l.org_id').onRef('f.id', '=', 'l.file_id'))
      .select(['l.id', 'l.status', 'l.period', 'l.direction', 'l.legal_entity_id', 'f.storage_key', 'f.generation', 'f.sha256', 'f.content_type'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.id', '=', input.listId)
      // A file whose original was deleted (#2516) is never read again.
      .where('f.original_deleted_at', 'is', null)
      .executeTakeFirst();
    if (!row) return null;
    const ownTaxCodes = await loadOwnTaxCodes(ctx);
    const ownTaxCode = ownTaxCodeForEntity(row.legal_entity_id, ownTaxCodes);
    return {
      id: row.id,
      pending: row.status === 'pending',
      period: row.period,
      direction: row.direction,
      legalEntityId: row.legal_entity_id,
      ownTaxCode,
      ownTaxCodes,
      file: { key: row.storage_key, generation: row.generation, sha256: row.sha256 },
      // An uploaded workbook, or the portal answer a sync stored (#325).
      contentType: row.content_type,
    };
  },
});

const zRecordRow = z.object({
  rowNo: z.number().int().min(1).max(1_048_576),
  sellerTaxCode: z.string().regex(/^[0-9]{10}(-[0-9]{3})?$|^[0-9]{12}$/),
  sellerName: z.string().max(500),
  // The buyer on a sales list's row; null on a purchase row.
  buyerTaxCode: z.string().regex(/^[0-9]{10}(-[0-9]{3})?$|^[0-9]{12}$/).nullable().default(null),
  buyerName: z.string().max(500).nullable().default(null),
  template: z.string().regex(/^[0-9A-Z]{1,11}$/).nullable(),
  series: z.string().min(1).max(20),
  number: z.string().min(1).max(20),
  issueDate: zLocalDate,
  currency: z.string().regex(/^[A-Z]{3}$/),
  subtotal: z.string().nullable(),
  vatAmount: z.string().nullable(),
  total: z.string().nullable(),
  status: z.enum(['original', 'replacement', 'adjustment', 'replaced', 'adjusted', 'cancelled', 'unknown']),
  statusLabel: z.string().max(200).nullable(),
  checkResult: z.string().max(200).nullable(),
});

export const portalListRecord = defineCommand({
  name: 'finance.portal_list.record',
  input: z.discriminatedUnion('status', [
    z.object({
      listId: zId,
      status: z.literal('done'),
      listFrom: zLocalDate.nullable(),
      listTo: zLocalDate.nullable(),
      buyerTaxCode: z.string().nullable(),
      rows: z
        .array(zRecordRow)
        .max(EXTRACT_LIMITS.maxPortalListRows)
        .refine((rows) => new Set(rows.map((r) => r.rowNo)).size === rows.length, 'rowNo repeats'),
      ownSalesCount: z.number().int().min(0).max(1_048_576),
      otherBuyerCount: z.number().int().min(0).max(1_048_576),
      skippedCount: z.number().int().min(0).max(1_048_576),
      skipped: z.array(z.object({ rowNo: z.number().int().min(1).max(1_048_576), reason: z.enum(PORTAL_LIST_SKIP_REASONS) })).max(EXTRACT_LIMITS.maxPortalListSkipped),
    }),
    z.object({ listId: zId, status: z.literal('failed'), error: z.string().min(1).max(2000) }),
  ]),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const list = await ctx.trx
      .selectFrom('ludy_finance.portal_invoice_list')
      .select(['id', 'status', 'period', 'legal_entity_id', 'direction'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.listId)
      .forUpdate()
      .executeTakeFirst();
    // A list already recorded (a retried job) or gone is left as it is.
    if (!list || list.status !== 'pending') return { listId: input.listId, recorded: false };
    if (input.status === 'done' && input.skippedCount < input.skipped.length) {
      throw new DomainError('INVALID', 400, 'Số dòng bỏ qua ít hơn số dòng được liệt kê');
    }
    const fail = async (error: string) => {
      await ctx.trx
        .updateTable('ludy_finance.portal_invoice_list')
        .set({ status: 'failed', error, recorded_at: sql<Date>`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', list.id)
        .execute();
      ctx.audit({ status: 'failed' });
      await ctx.activity('finance.portal_invoice_list', list.id, 'portal_list.failed', `Không đọc được danh sách hóa đơn kỳ ${list.period}`);
      // The importer and the owners and admins hear about it (#671, finance.notification.dispatch).
      await ctx.emit('finance.portal_list.recorded', { listId: list.id });
      return { listId: list.id, recorded: true };
    };
    if (input.status === 'failed') return fail(input.error);
    // The period's rows (of the list's legal entity, #1280) stay within PORTAL_PERIOD_ROW_LIMIT; serialized with the
    // period's imports and other records.
    await portalPeriodLock(ctx.orgId, list.legal_entity_id, list.period).execute(ctx.trx);
    const held = await ctx.trx
      .selectFrom('ludy_finance.portal_invoice_list')
      .select(sql<string>`coalesce(sum(row_count), 0)::text`.as('rows'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', list.legal_entity_id)
      .where('period', '=', list.period)
      .where('direction', '=', list.direction)
      .where('status', '=', 'done')
      .where('removed_at', 'is', null)
      .executeTakeFirstOrThrow();
    if (Number(held.rows) + input.rows.length > PORTAL_PERIOD_ROW_LIMIT) {
      return fail(
        `Kỳ ${list.period} đã có ${vnNumber(Number(held.rows))} hóa đơn từ các danh sách đã nhập, thêm ${vnNumber(input.rows.length)} hóa đơn của danh sách này sẽ vượt mức ${vnNumber(PORTAL_PERIOD_ROW_LIMIT)} hóa đơn mỗi kỳ; hãy gỡ các danh sách trùng hoặc cũ rồi nhập lại`,
      );
    }
    for (let i = 0; i < input.rows.length; i += ROW_INSERT_BATCH) {
      await ctx.trx
        .insertInto('ludy_finance.portal_invoice_row')
        .values(
          input.rows.slice(i, i + ROW_INSERT_BATCH).map((r) => ({
            org_id: ctx.orgId,
            list_id: list.id,
            row_no: r.rowNo,
            seller_tax_code: r.sellerTaxCode,
            seller_name: r.sellerName,
            buyer_tax_code: r.buyerTaxCode,
            buyer_name: r.buyerName,
            template: r.template,
            series: r.series,
            number: r.number,
            issue_date: r.issueDate,
            currency: r.currency,
            subtotal: r.subtotal,
            vat_amount: r.vatAmount,
            total: r.total,
            status: r.status,
            status_label: r.statusLabel,
            check_result: r.checkResult,
          })),
        )
        .execute();
    }
    await ctx.trx
      .updateTable('ludy_finance.portal_invoice_list')
      .set({
        status: 'done',
        row_count: input.rows.length,
        list_from: input.listFrom,
        list_to: input.listTo,
        buyer_tax_code: input.buyerTaxCode,
        skipped_count: input.skippedCount,
        skipped: input.skipped.length > 0 ? JSON.stringify(input.skipped) : null,
        own_sales_count: input.ownSalesCount,
        other_buyer_count: input.otherBuyerCount,
        recorded_at: sql<Date>`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', list.id)
      .execute();
    ctx.audit({ status: 'done', rows: input.rows.length, skipped: input.skippedCount, own_sales: input.ownSalesCount, other_buyers: input.otherBuyerCount });
    await ctx.activity(
      'finance.portal_invoice_list',
      list.id,
      'portal_list.read',
      `Đọc ${input.rows.length} hóa đơn ${list.direction === 'sale' ? 'bán ra' : 'mua vào'} từ danh sách của cổng thuế, kỳ ${list.period}`,
    );
    // Missing or different invoices are told to the importer and the owners and admins (#671).
    await ctx.emit('finance.portal_list.recorded', { listId: list.id });
    return { listId: list.id, recorded: true };
  },
});

async function periodLists(ctx: QueryContext, period: string, legalEntityId: string, direction: PortalListDirection): Promise<PortalListView[]> {
  const lists = await ctx.trx
    .selectFrom('ludy_finance.portal_invoice_list')
    .select(['id', 'period', 'direction', 'file_id', 'filename', 'status', 'error', 'row_count', 'list_from', 'list_to', 'skipped_count', 'skipped', 'own_sales_count', 'other_buyer_count', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('period', '=', period)
    .where('direction', '=', direction)
    .where('removed_at', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return lists.map((l) => ({
    id: l.id,
    period: l.period,
    direction: l.direction,
    fileId: l.file_id,
    filename: l.filename,
    status: l.status,
    error: l.error,
    rowCount: l.row_count,
    listFrom: l.list_from,
    listTo: l.list_to,
    skippedCount: l.skipped_count,
    skipped: skippedRows(l.skipped),
    ownSalesCount: l.own_sales_count,
    otherBuyerCount: l.other_buyer_count,
    createdAt: new Date(l.created_at).toISOString(),
  }));
}

// The skipped rows as stored (jsonb written by finance.portal_list.record from a checked list), read defensively.
function skippedRows(value: unknown): PortalListView['skipped'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v: unknown) => {
    const r = v as { rowNo?: unknown; reason?: unknown } | null;
    return r && typeof r.rowNo === 'number' && typeof r.reason === 'string' && (PORTAL_LIST_SKIP_REASONS as readonly string[]).includes(r.reason)
      ? [{ rowNo: r.rowNo, reason: r.reason as PortalListView['skipped'][number]['reason'] }]
      : [];
  });
}

const WINDOW_OR_MAX = 32;

const sqlNormalizedNumber = (column: ReturnType<typeof sql>) => {
  const squeezed = sql`pg_catalog.regexp_replace(pg_catalog.btrim(${column}), '[[:space:]]+', '', 'g')`;
  return sql<string>`CASE WHEN ${squeezed} ~ '^[0-9]+$' THEN pg_catalog.regexp_replace(${squeezed}, '^0+(?=[0-9])', '') ELSE pg_catalog.upper(${squeezed}) END`;
};

// Ludy's purchases for one reconciliation: every recorded (unvoided) document and pending proposal dated in the period
// (plus earlier documents posted in this period, #478/#560), and bounded matching candidates for out-of-period portal
// rows (matching normalized invoice numbers inside disjoint ±31d windows, #2157). One outlier row from years ago
// never sweeps unrelated historical documents past PORTAL_RECONCILE_LIMIT. All of one legal entity (#1280).
// direction 'sale' (#2141): recorded sales instead of purchases. A sale's party is its buyer; sellerTaxCode stays empty
// so reconcilePortalList matches on series and number alone when unambiguous.
async function ludyInvoices(
  ctx: QueryContext,
  rows: readonly PortalRow[],
  period: { from: string; to: string },
  legalEntityId: string,
  direction: PortalListDirection,
): Promise<LudyInvoice[]> {
  const sale = direction === 'sale';
  const tooLarge = () =>
    new DomainError('PERIOD_TOO_LARGE', 422, `Kỳ này có hơn ${PORTAL_RECONCILE_LIMIT} hóa đơn ${sale ? 'bán ra' : 'mua vào'}; hệ thống chưa đối chiếu được khối lượng này`);

  const baseDocuments = () =>
    ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .leftJoin('ludy_kernel.proposal as q', (join) => join.onRef('q.org_id', '=', 'd.org_id').onRef('q.id', '=', 'd.proposal_id'))
      .leftJoin('ludy_finance.journal_entry as j', (join) =>
        join.onRef('j.org_id', '=', 'd.org_id').onRef('j.source_id', '=', 'd.id').on('j.source_type', '=', 'finance.purchase_document').on(latestRevision('j')),
      )
      .select([
        'd.id',
        'p.tax_code',
        'p.name',
        'd.invoice_series',
        'd.invoice_number',
        'd.invoice_date',
        'd.currency',
        'd.vat_amount',
        'd.total',
        'd.foreign_vat_amount',
        'd.foreign_total',
        'd.source_file_id',
        'j.id as entry_id',
        'j.entry_date',
        'j.description as entry_description',
        sql<string | null>`q.payload #>> '{invoice,template}'`.as('template'),
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', legalEntityId)
      .where('d.direction', '=', direction)
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('ludy_finance.purchase_document_void as v').select('v.document_id').whereRef('v.org_id', '=', 'd.org_id').whereRef('v.document_id', '=', 'd.id'))),
      )
      .limit(PORTAL_RECONCILE_LIMIT + 1);

  const baseProposals = () =>
    ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'payload', 'source_file_id'])
      .where('org_id', '=', ctx.orgId)
      .where((eb) =>
        eb.or([
          eb.and([eb(sql<string | null>`payload ->> 'legalEntityId'`, 'is', null), eb('legal_entity_id', '=', legalEntityId)]),
          eb(sql<string>`pg_catalog.lower(payload ->> 'legalEntityId')`, '=', legalEntityId.toLowerCase()),
        ]),
      )
      .where('kind', '=', 'finance.purchase')
      .where('status', '=', 'pending')
      .where(sql`coalesce(payload ->> 'direction', 'purchase')`, '=', direction)
      .limit(PORTAL_RECONCILE_LIMIT + 1);

  const inPeriodDocs = await baseDocuments()
    .where((eb) =>
      eb.or([
        eb.and([eb('d.invoice_date', '>=', period.from), eb('d.invoice_date', '<=', period.to)]),
        eb.and([eb('d.invoice_date', '<', period.from), eb('j.entry_date', '>=', period.from), eb('j.entry_date', '<=', period.to)]),
      ]),
    )
    .execute();
  const inPeriodProposals = await baseProposals()
    .where(sql`payload #>> '{invoice,issueDate}'`, '>=', period.from)
    .where(sql`payload #>> '{invoice,issueDate}'`, '<=', period.to)
    .execute();
  if (inPeriodDocs.length + inPeriodProposals.length > PORTAL_RECONCILE_LIMIT) throw tooLarge();

  const portalNumbers = [...new Set(rows.map((r) => normalizeNumber(r.number)))];
  let outDocs: typeof inPeriodDocs = [];
  let outProposals: typeof inPeriodProposals = [];
  if (portalNumbers.length > 0) {
    const windows = portalLookupWindows(rows, period);
    const windowFroms = windows.map((w) => w.from);
    const windowTos = windows.map((w) => w.to);
    outDocs = await baseDocuments()
      .where((eb) =>
        eb.or([
          eb('d.invoice_date', '>', period.to),
          eb.and([
            eb('d.invoice_date', '<', period.from),
            eb.or([eb('j.entry_date', 'is', null), eb('j.entry_date', '<', period.from), eb('j.entry_date', '>', period.to)]),
          ]),
        ]),
      )
      .where((eb) =>
        windows.length <= WINDOW_OR_MAX
          ? eb.or(windows.map((w) => eb.and([eb('d.invoice_date', '>=', w.from), eb('d.invoice_date', '<=', w.to)])))
          : sql<boolean>`EXISTS (SELECT 1 FROM ROWS FROM (pg_catalog.unnest(${sql.val(windowFroms)}::date[]), pg_catalog.unnest(${sql.val(windowTos)}::date[])) AS w(f, t) WHERE d.invoice_date >= w.f AND d.invoice_date <= w.t)`,
      )
      .where(sql<boolean>`${sqlNormalizedNumber(sql.ref('d.invoice_number'))} = ANY(${sql.val(portalNumbers)}::text[])`)
      .execute();
    outProposals = await baseProposals()
      .where((eb) =>
        eb.or([
          eb(sql<string>`payload #>> '{invoice,issueDate}'`, '<', period.from),
          eb(sql<string>`payload #>> '{invoice,issueDate}'`, '>', period.to),
        ]),
      )
      .where((eb) =>
        windows.length <= WINDOW_OR_MAX
          ? eb.or(
              windows.map((w) =>
                eb.and([eb(sql<string>`payload #>> '{invoice,issueDate}'`, '>=', w.from), eb(sql<string>`payload #>> '{invoice,issueDate}'`, '<=', w.to)]),
              ),
            )
          : sql<boolean>`EXISTS (SELECT 1 FROM ROWS FROM (pg_catalog.unnest(${sql.val(windowFroms)}::text[]), pg_catalog.unnest(${sql.val(windowTos)}::text[])) AS w(f, t) WHERE (payload #>> '{invoice,issueDate}') >= w.f AND (payload #>> '{invoice,issueDate}') <= w.t)`,
      )
      .where(sql<boolean>`${sqlNormalizedNumber(sql`payload #>> '{invoice,number}'`)} = ANY(${sql.val(portalNumbers)}::text[])`)
      .execute();
  }

  const docsById = new Map([...inPeriodDocs, ...outDocs].map((d) => [d.id, d]));
  const proposalsById = new Map([...inPeriodProposals, ...outProposals].map((p) => [p.id, p]));
  if (docsById.size + proposalsById.size > PORTAL_RECONCILE_LIMIT) throw tooLarge();

  // Batch-load distinct journal account codes for booked documents so A/B/C/D categorization (#8834) uses deterministic ledger prefixes.
  const entryIds = [...new Set([...docsById.values()].map((d) => d.entry_id).filter((id): id is string => id !== null))];
  const accountsByEntry = new Map<string, string[]>();
  if (entryIds.length > 0) {
    const lineRows = await ctx.trx
      .selectFrom('ludy_finance.journal_line')
      .select(['entry_id', 'account_code'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where(sql<boolean>`entry_id = ANY(${sql.val(entryIds)}::uuid[])`)
      .distinct()
      .execute();
    for (const lr of lineRows) {
      const codes = accountsByEntry.get(lr.entry_id);
      if (codes) codes.push(lr.account_code);
      else accountsByEntry.set(lr.entry_id, [lr.account_code]);
    }
  }

  const out: LudyInvoice[] = [...docsById.values()].map((d) => {
    const currency = d.currency.trim().toUpperCase();
    const isForeign = currency !== 'VND';
    const hasForeign = isForeign && d.foreign_vat_amount !== null && d.foreign_total !== null;
    const accountCodes = d.entry_id ? accountsByEntry.get(d.entry_id) : undefined;
    return {
      kind: 'document',
      id: d.id,
      sellerTaxCode: sale ? null : d.tax_code,
      sellerName: sale ? '' : d.name,
      buyerTaxCode: sale ? d.tax_code : null,
      buyerName: sale ? d.name : null,
      template: d.template,
      series: d.invoice_series,
      number: d.invoice_number,
      issueDate: d.invoice_date,
      currency,
      vatAmount: hasForeign ? (d.foreign_vat_amount as string) : d.vat_amount,
      total: hasForeign ? (d.foreign_total as string) : d.total,
      sourceFileId: d.source_file_id,
      postingDate: d.entry_date,
      ...(isForeign && !hasForeign ? { foreignAmountsMissing: true } : {}),
      ...(accountCodes && accountCodes.length > 0 ? { accountCodes } : {}),
      ...(d.entry_description ? { description: d.entry_description } : {}),
    };
  });
  for (const p of proposalsById.values()) {
    // A pending proposal's payload passed zPurchaseProposal when it was stored; it is read defensively all the same.
    const payload = p.payload as {
      sourceFileId?: unknown;
      description?: unknown;
      seller?: { taxCode?: unknown; name?: unknown };
      buyer?: { taxCode?: unknown; name?: unknown };
      invoice?: Record<string, unknown>;
      lines?: unknown;
    } | null;
    const invoice = payload?.invoice;
    if (!invoice || typeof invoice.series !== 'string' || typeof invoice.number !== 'string' || typeof invoice.issueDate !== 'string') continue;
    const taxCode = typeof payload?.seller?.taxCode === 'string' ? (parseTaxCode(payload.seller.taxCode)?.normalized ?? null) : null;
    const buyerTaxCode = typeof payload?.buyer?.taxCode === 'string' ? (parseTaxCode(payload.buyer.taxCode)?.normalized ?? null) : null;
    // An upgraded PDF->XML proposal (#2269) keeps proposal.source_file_id on the PDF while payload.sourceFileId names the XML (#2326).
    const parsedSourceFileId = zId.safeParse(payload?.sourceFileId);
    const currency = typeof invoice.currency === 'string' ? invoice.currency.trim().toUpperCase() : 'VND';
    const foreign = invoice.foreign && typeof invoice.foreign === 'object' ? (invoice.foreign as Record<string, unknown>) : null;
    const isForeignConverted = currency !== 'VND' && foreign !== null;
    const hasForeign = isForeignConverted && typeof foreign.vatTotal === 'string' && typeof foreign.total === 'string';
    const proposalAccounts: string[] = [];
    if (Array.isArray(payload?.lines)) {
      for (const line of payload.lines) {
        if (!line || typeof line !== 'object') continue;
        const rec = line as Record<string, unknown>;
        if (typeof rec.debitAccount === 'string' && rec.debitAccount.trim()) proposalAccounts.push(rec.debitAccount.trim());
        if (typeof rec.accountCode === 'string' && rec.accountCode.trim()) proposalAccounts.push(rec.accountCode.trim());
      }
    }
    const proposalDescription =
      typeof payload?.description === 'string'
        ? payload.description
        : typeof invoice.description === 'string'
          ? invoice.description
          : null;
    out.push({
      kind: 'proposal',
      id: p.id,
      sellerTaxCode: sale ? null : taxCode,
      sellerName: sale ? '' : typeof payload?.seller?.name === 'string' ? payload.seller.name : '',
      buyerTaxCode: sale ? buyerTaxCode : null,
      buyerName: sale ? (typeof payload?.buyer?.name === 'string' ? payload.buyer.name : '') : null,
      template: typeof invoice.template === 'string' ? invoice.template : null,
      series: invoice.series,
      number: invoice.number,
      issueDate: invoice.issueDate,
      currency,
      vatAmount: hasForeign ? (foreign.vatTotal as string) : typeof invoice.vatTotal === 'string' ? invoice.vatTotal : '0',
      total: hasForeign ? (foreign.total as string) : typeof invoice.total === 'string' ? invoice.total : '0',
      sourceFileId: parsedSourceFileId.success ? parsedSourceFileId.data.toLowerCase() : p.source_file_id,
      postingDate: null,
      ...(isForeignConverted && !hasForeign ? { foreignAmountsMissing: true } : {}),
      ...(proposalAccounts.length > 0 ? { accountCodes: proposalAccounts } : {}),
      ...(proposalDescription ? { description: proposalDescription } : {}),
    });
  }
  return out;
}

// The first `limit` items of each outcome, in their order. The summary is computed before, over every item.
export function firstPerOutcome<T extends { outcome: string }>(items: readonly T[], limit: number): T[] {
  const seen = new Map<string, number>();
  return items.filter((item) => {
    const n = (seen.get(item.outcome) ?? 0) + 1;
    seen.set(item.outcome, n);
    return n <= limit;
  });
}

async function loadPortalRows(ctx: QueryContext, done: readonly string[]): Promise<PortalRow[]> {
  if (done.length === 0) return [];
  const rawRows = await ctx.trx
    .selectFrom('ludy_finance.portal_invoice_row')
    .select(['list_id', 'row_no', 'seller_tax_code', 'seller_name', 'buyer_tax_code', 'buyer_name', 'template', 'series', 'number', 'issue_date', 'currency', 'subtotal', 'vat_amount', 'total', 'status', 'status_label', 'check_result'])
    .where('org_id', '=', ctx.orgId)
    .where('list_id', 'in', done)
    .orderBy('list_id')
    .orderBy('row_no')
    .execute();
  return rawRows.map((r) => ({
    listId: r.list_id,
    rowNo: r.row_no,
    sellerTaxCode: r.seller_tax_code,
    sellerName: r.seller_name,
    buyerTaxCode: r.buyer_tax_code,
    buyerName: r.buyer_name,
    template: r.template,
    series: r.series,
    number: r.number,
    issueDate: r.issue_date,
    currency: r.currency,
    subtotal: r.subtotal,
    vatAmount: r.vat_amount,
    total: r.total,
    status: r.status,
    statusLabel: r.status_label,
    checkResult: r.check_result,
  }));
}

async function loadBankLinesForReconcile(
  ctx: QueryContext,
  period: { from: string; to: string },
  legalEntityId: string,
  graceDays: number,
): Promise<ThreeWayBankLine[]> {
  const windowFrom = shiftCalendarDate(period.from, -graceDays);
  const windowTo = shiftCalendarDate(period.to, graceDays);
  const rows = await ctx.trx
    .selectFrom('ludy_finance.bank_line as l')
    .leftJoin('ludy_finance.cash_voucher as v', (join) =>
      join
        .onRef('v.org_id', '=', 'l.org_id')
        .onRef('v.bank_line_id', '=', 'l.id')
        .on(sql<boolean>`NOT ${reversedSource('v', VOUCHER_SOURCE)}`),
    )
    .leftJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.party_id'))
    .select([
      'l.id',
      'l.bank_account',
      'l.value_date',
      'l.description',
      'l.amount',
      'l.bank_ref',
      sql<string | null>`v.id`.as('linked_voucher_id'),
      sql<string | null>`p.tax_code`.as('linked_party_tax_code'),
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('l.value_date', '>=', windowFrom)
    .where('l.value_date', '<=', windowTo)
    .where(notFeedRemovedBankLine('l'))
    .orderBy('l.value_date')
    .orderBy('l.id')
    .limit(PORTAL_THREE_WAY_BANK_LIMIT + 1)
    .execute();
  if (rows.length > PORTAL_THREE_WAY_BANK_LIMIT) {
    throw new DomainError('PERIOD_TOO_LARGE', 422, `Kỳ này có hơn ${PORTAL_THREE_WAY_BANK_LIMIT} dòng sao kê ngân hàng; hệ thống chưa đối chiếu 3 chiều được khối lượng này`);
  }
  const byId = new Map<string, ThreeWayBankLine>();
  for (const r of rows) {
    if (byId.has(r.id)) continue;
    byId.set(r.id, {
      id: r.id,
      bankAccount: r.bank_account,
      valueDate: r.value_date,
      description: r.description,
      amount: r.amount,
      reference: r.bank_ref,
      linkedVoucherId: r.linked_voucher_id,
      linkedPartyTaxCode: r.linked_party_tax_code ? (parseTaxCode(r.linked_party_tax_code)?.normalized ?? null) : null,
    });
  }
  return [...byId.values()];
}

// The full reconciliation of one VAT period: the period, its lists and every item (uncut). The reconcile query cuts
// the items per outcome; the missing-invoice request (#669) reads the 'missing' ones. Of one legal entity (#1280).
// direction 'sale' (#2141) reconciles the period's sales lists with the recorded sales instead; the default is the purchase
// side every caller before it meant. Of one legal entity (#1280).
export async function reconcilePeriod(
  ctx: QueryContext,
  periodKey: string,
  legalEntityId: string,
  direction: PortalListDirection = 'purchase',
  filter?: PortalReconcileFilter,
): Promise<{ period: VatPeriod; lists: PortalListView[]; reconciliation: Reconciliation }> {
  const period = vatPeriod(periodKey);
  const lists = await periodLists(ctx, periodKey, legalEntityId, direction);
  const done = lists.filter((l) => l.status === 'done').map((l) => l.id);
  const rows = await loadPortalRows(ctx, done);
  // Without a list there is nothing to compare: Ludy's invoices are not all reported as "not on the portal".
  const reconciliation =
    done.length === 0
      ? reconcilePortalList([], [], period, filter)
      : reconcilePortalList(rows, await ludyInvoices(ctx, rows, period, legalEntityId, direction), period, filter);
  return { period, lists, reconciliation };
}

export const portalListReconcile = defineQuery({
  name: 'finance.portal_list.reconcile',
  input: zPortalReconcileInput,
  access: ALL,
  handler: async (ctx, input): Promise<PortalReconciliation> => {
    const direction = input.direction ?? 'purchase';
    const filter: PortalReconcileFilter = {
      channel: input.channel,
      checkResultKind: input.checkResultKind,
      docCategory: input.docCategory,
    };
    const { period, lists, reconciliation } = await reconcilePeriod(ctx, input.period, await resolveLegalEntity(ctx, input.legalEntityId), direction, filter);
    const items = firstPerOutcome(reconciliation.items, PORTAL_RECONCILE_ITEMS_PER_OUTCOME).map((item) => {
      if (!item.ludy) return item;
      const { accountCodes: _accounts, description: _desc, ...wireLudy } = item.ludy;
      return { ...item, ludy: wireLudy };
    });
    return {
      direction,
      period,
      lists,
      summary: reconciliation.summary,
      items,
      truncated: items.length < reconciliation.items.length,
      threeWayVnd: reconciliation.threeWayVnd,
      channelCounts: reconciliation.channelCounts,
      categoryCounts: reconciliation.categoryCounts,
    };
  },
});

export const portalListExportXlsx = defineQuery({
  name: 'finance.portal_list.export_xlsx',
  input: zPortalReconcileInput,
  access: ALL,
  handler: async (ctx, input): Promise<PortalExportXlsxOutput> => {
    const direction = input.direction ?? 'purchase';
    const filter: PortalReconcileFilter = {
      channel: input.channel,
      checkResultKind: input.checkResultKind,
      docCategory: input.docCategory,
    };
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const { period, reconciliation } = await reconcilePeriod(ctx, input.period, legalEntityId, direction, filter);
    const entityRow = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst();
    const bytes = await buildPortalReconcileWorkbook({
      period,
      direction,
      reconciliation,
      filter,
      orgName: entityRow?.name,
    });
    const suffixParts = [input.channel, input.checkResultKind, input.docCategory ? `cat-${input.docCategory}` : undefined].filter(
      (v): v is NonNullable<typeof v> => Boolean(v),
    );
    const suffix = suffixParts.length > 0 ? `-${suffixParts.join('-')}` : '';
    return {
      filename: `doi-chieu-cqt-${direction}-${period.period}${suffix}.xlsx`,
      mimeType: XLSX_CONTENT_TYPE,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
      rowCount: reconciliation.items.length,
    };
  },
});

export const portalReconcileThreeWay = defineQuery({
  name: 'finance.portal_reconcile.three_way',
  input: zPortalThreeWayInput,
  access: ALL,
  handler: async (ctx, input): Promise<PortalThreeWayReconciliation> => {
    const direction: PortalListDirection = input.direction ?? 'purchase';
    const graceDays = input.graceDays ?? PORTAL_THREE_WAY_DEFAULT_GRACE_DAYS;
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const period = vatPeriod(input.period);
    const lists = await periodLists(ctx, input.period, legalEntityId, direction);
    const done = lists.filter((l) => l.status === 'done').map((l) => l.id);
    if (done.length === 0) {
      const empty = reconcilePortalThreeWay([], [], [], period, { direction, graceDays });
      return { direction, period, graceDays, lists, summary: empty.summary, items: empty.items, truncated: false };
    }
    const rows = await loadPortalRows(ctx, done);
    const [invoices, bankLines] = await Promise.all([
      ludyInvoices(ctx, rows, period, legalEntityId, direction),
      loadBankLinesForReconcile(ctx, period, legalEntityId, graceDays),
    ]);
    const reconciliation = reconcilePortalThreeWay(rows, invoices, bankLines, period, { direction, graceDays });
    const items = firstPerOutcome(reconciliation.items, PORTAL_RECONCILE_ITEMS_PER_OUTCOME);
    return {
      direction,
      period,
      graceDays,
      lists,
      summary: reconciliation.summary,
      items,
      truncated: items.length < reconciliation.items.length,
    };
  },
});

export interface PortalListDeps {
  runtime: Runtime;
  store: BlobStore;
  extract: ExtractClient;
}

interface ListSource {
  id: string;
  pending: boolean;
  period: string;
  direction: PortalListDirection;
  legalEntityId: string;
  ownTaxCode: string | null;
  ownTaxCodes?: OwnTaxCodes;
  file: { key: string; generation: string | null; sha256: string };
  contentType: string;
}

function unreadable(result: ExtractFailure): string {
  switch (result.code) {
    case 'too_large':
      return 'Tệp danh sách quá lớn (tối đa 10 MB)';
    case 'timeout':
      return 'Đọc tệp quá lâu nên đã dừng; hãy chia danh sách thành nhiều tệp nhỏ hơn';
    case 'memory':
      return 'Tệp quá phức tạp để đọc; hãy chia danh sách thành nhiều tệp nhỏ hơn';
    default:
      // The sandbox says what is wrong with the file; the text stays plain data wherever it is shown.
      return result.message || 'Không đọc được danh sách hóa đơn';
  }
}

export function recordPortalListFailure(runtime: Runtime, orgId: string, listId: string, error: string) {
  return runtime.execute('finance.portal_list.record', { listId, status: 'failed', error: error.slice(0, 2000) }, { actor: PORTAL_LIST_ACTOR, orgId });
}

// Checks the sandbox's answer again (it is untrusted) and turns it into the rows recorded for the list, or a reason the
// list cannot be used. Pure, so the rules are tested without a database. The portal's list names both parties on each
// row and has the same columns for purchases and sales, so readSeller and the legal entity's own tax code decide (#686,
// #2141, #2158, #2568): a purchase list keeps purchases of this entity and drops its own sales, other entities' sales,
// or rows naming another buyer; a sales list keeps sales of this entity and counts purchases and other entities' or
// foreign sellers' rows apart. A list with none left is refused with the reason.
// The sandbox reads dates as calendar dates and numbers rows by their place in the sheet; an answer that breaks either
// (an impossible date, a row number twice) is refused here with the reason, not left to the database insert (#506).
export interface CheckedPortalList {
  ok: true;
  rows: z.infer<typeof zRecordRow>[];
  listFrom: string | null;
  listTo: string | null;
  // Rows dropped as not this entity's purchases: its own sales, or another buyer. On a sales list: rows naming this
  // entity as the buyer (its purchases), and rows of another seller (another legal entity of the org or a stranger).
  ownSales: number;
  otherBuyers: number;
}

export type PortalListOwner = string | null | { entityId: string; own: OwnTaxCodes };

interface OtherEntityTaxCode {
  code: string;
  info: TaxCodeInfo;
  ownsOwn: boolean;
}

// A tax code claimed by another legal entity row of the org (#2568): a branch (<org>-NNN) that has its own
// legal_entity row belongs to that entity's books rather than the head office's (<org>), while a branch without its own
// entity row still belongs to its 10-digit parent entity.
function otherEntityOwner(info: TaxCodeInfo | null, ownInfo: TaxCodeInfo, otherEntities: readonly OtherEntityTaxCode[]): string | null {
  if (!info) return null;
  const isOwn = isOwnTaxCodeInfo(info, ownInfo);
  for (const other of otherEntities) {
    if (isOwnTaxCodeInfo(info, other.info) && (!isOwn || !other.ownsOwn)) {
      return other.code;
    }
  }
  return null;
}

function readPortalParty(
  seller: TaxCodeInfo,
  buyer: TaxCodeInfo | null,
  entityId: string,
  ownInfo: TaxCodeInfo,
  parsedOwn: ParsedOwnTaxCodes,
  otherEntities: readonly OtherEntityTaxCode[],
): { reading: SellerReading; ownBuyer: boolean } {
  const sellerOther = otherEntityOwner(seller, ownInfo, otherEntities);
  const ownBuyer = buyer !== null && isOwnTaxCodeInfo(buyer, ownInfo) && otherEntityOwner(buyer, ownInfo, otherEntities) === null;
  const raw = readSellerInfo({ seller, buyer, entityId }, parsedOwn);
  if (raw === 'sale' && sellerOther !== null) {
    return { reading: ownBuyer ? 'purchase' : 'sale_other_entity', ownBuyer };
  }
  if (raw === 'purchase' && !ownBuyer && (sellerOther !== null || (!isOwnTaxCodeInfo(seller, ownInfo) && isOwnTaxCodeInfo(seller, parsedOwn.tenant)))) {
    return { reading: 'sale_other_entity', ownBuyer };
  }
  return { reading: raw, ownBuyer };
}

export function checkPortalList(
  list: ExtractedPortalList,
  ownTaxCode: PortalListOwner,
  direction: PortalListDirection = 'purchase',
): CheckedPortalList | { ok: false; error: string } {
  const entityId = typeof ownTaxCode === 'object' && ownTaxCode !== null ? ownTaxCode.entityId : 'entity';
  const parsedOwn: ParsedOwnTaxCodes =
    typeof ownTaxCode === 'object' && ownTaxCode !== null
      ? parseOwnTaxCodes(ownTaxCode.own)
      : (() => {
          const info = parseTaxCode(ownTaxCode);
          return { tenant: info, entities: [{ id: entityId, taxCode: info }] };
        })();
  const ownInfo = ownTaxCodeInfoForEntity(entityId, parsedOwn);
  const own = ownInfo?.normalized ?? null;
  const sale = direction === 'sale';
  // Without the entity's own tax code any company's list, or the other direction's list, would pass as its own.
  if (!own || !ownInfo) return { ok: false, error: 'Hãy nhập mã số thuế của công ty trong Cài đặt rồi nhập lại danh sách' };
  const otherEntities: OtherEntityTaxCode[] = parsedOwn.entities.flatMap((e) => {
    if (e.id === entityId || !e.taxCode) return [];
    return [{ code: e.taxCode.normalized, info: e.taxCode, ownsOwn: isOwnTaxCodeInfo(ownInfo, e.taxCode) }];
  });
  const preambleInfo = parseTaxCode(list.buyerTaxCode);
  const preamble = preambleInfo?.normalized ?? null;
  const otherCompany = (code: string) =>
    `Danh sách này của mã số thuế ${code}, không phải của công ty này (${own}); hãy kiểm tra đã chọn đúng khách hàng chưa`;
  // The line above the header names the buyer (the purchase list's owner); a sales list has the entity as seller, which
  // the rows below tell.
  if (!sale && preambleInfo && preamble && (!isOwnTaxCodeInfo(preambleInfo, ownInfo) || otherEntityOwner(preambleInfo, ownInfo, otherEntities) !== null)) {
    return { ok: false, error: otherCompany(preamble) };
  }
  for (const date of [list.listFrom, list.listTo]) {
    if (date !== null && !isCalendarDate(date)) return { ok: false, error: `Khoảng ngày tra cứu trong tệp có ngày không hợp lệ (${date}); hãy xuất lại danh sách từ cổng thuế` };
  }
  if (list.listFrom !== null && list.listTo !== null && list.listFrom > list.listTo) {
    return { ok: false, error: `Khoảng ngày tra cứu trong tệp không hợp lệ (từ ${list.listFrom} đến ${list.listTo}); hãy xuất lại danh sách từ cổng thuế` };
  }
  const rowNos = new Set<number>();
  for (const r of list.rows) {
    if (rowNos.has(r.rowNo)) return { ok: false, error: `Kết quả đọc tệp có dòng ${r.rowNo} hai lần; hãy nhập lại danh sách` };
    rowNos.add(r.rowNo);
    if (!isCalendarDate(r.issueDate)) return { ok: false, error: `Dòng ${r.rowNo}: ngày lập hóa đơn không hợp lệ (${r.issueDate})` };
  }
  if (list.rows.length === 0 && list.skippedCount > 0) {
    return { ok: false, error: `Không đọc được hóa đơn nào trong danh sách (${list.skippedCount} dòng lỗi, ví dụ dòng ${list.skipped[0]?.rowNo ?? '?'}); hãy kiểm tra tệp` };
  }
  if (list.rows.length === 0) {
    return {
      ok: false,
      error: `Danh sách không có hóa đơn nào; hãy kiểm tra đã tra cứu đúng kỳ ở mục "Hóa đơn điện tử ${sale ? 'bán ra' : 'mua vào'}"`,
    };
  }
  const rows: z.infer<typeof zRecordRow>[] = [];
  // Rows of the other direction (a purchase list: this entity is the seller; a sales list: this entity is the buyer) and
  // rows of other entities or companies, counted apart.
  let otherDirection = 0;
  const foreignParties = new Map<string, number>();
  const amount = (value: string | null) => (value === null ? null : toMoney(money(value)));
  for (const r of list.rows) {
    const sellerInfo = parseTaxCode(r.sellerTaxCode);
    if (!sellerInfo) return { ok: false, error: `Dòng ${r.rowNo}: mã số thuế người bán không hợp lệ` };
    const seller = sellerInfo.normalized;
    const buyerInfo = parseTaxCode(r.buyerTaxCode);
    const buyer = buyerInfo?.normalized ?? null;
    const { reading, ownBuyer } = readPortalParty(sellerInfo, buyerInfo, entityId, ownInfo, parsedOwn, otherEntities);
    if (sale) {
      if (reading !== 'sale') {
        if (reading === 'purchase' && ownBuyer) otherDirection += 1;
        else foreignParties.set(seller, (foreignParties.get(seller) ?? 0) + 1);
        continue;
      }
    } else {
      if (reading === 'sale') {
        otherDirection += 1;
        continue;
      }
      if (reading === 'sale_other_entity') {
        foreignParties.set(buyer ?? seller, (foreignParties.get(buyer ?? seller) ?? 0) + 1);
        continue;
      }
      if (buyer && !ownBuyer) {
        foreignParties.set(buyer, (foreignParties.get(buyer) ?? 0) + 1);
        continue;
      }
    }
    const buyerName = r.buyerName?.replace(/\s+/g, ' ').trim() || null;
    rows.push({
      rowNo: r.rowNo,
      sellerName: r.sellerName,
      buyerTaxCode: sale ? buyer : null,
      buyerName: sale ? buyerName : null,
      template: r.template,
      series: r.series,
      number: r.number,
      issueDate: r.issueDate,
      currency: r.currency,
      statusLabel: r.statusLabel,
      checkResult: r.checkResult,
      sellerTaxCode: seller,
      subtotal: amount(r.subtotal),
      vatAmount: amount(r.vatAmount),
      total: amount(r.total),
      status: portalStatus(r.statusLabel),
    });
  }
  const others = [...foreignParties.values()].reduce((sum, n) => sum + n, 0);
  if (rows.length === 0) {
    if (otherDirection > 0 && otherDirection >= others) {
      return {
        ok: false,
        error: sale
          ? 'Đây là danh sách hóa đơn mua vào; hãy tra cứu ở mục "Hóa đơn điện tử bán ra" rồi xuất lại'
          : 'Đây là danh sách hóa đơn bán ra; hãy tra cứu ở mục "Hóa đơn điện tử mua vào" rồi xuất lại',
      };
    }
    const [mostCommon] = [...foreignParties].sort((a, b) => b[1] - a[1]);
    if (mostCommon) return { ok: false, error: otherCompany(mostCommon[0]) };
  }
  return { ok: true, rows, listFrom: list.listFrom, listTo: list.listTo, ownSales: otherDirection, otherBuyers: others };
}

// Reads one imported list and records the outcome. `attempt` is the job's retry count. A sandbox that cannot answer
// throws (ExtractServiceError) and the job is retried; a file the sandbox refuses is recorded as failed. A timeout or
// memory answer may come from load, so it is retried EXTRACT_LIMIT_RETRIES times first.
export async function importPortalList(deps: PortalListDeps, orgId: string, listId: string, attempt = 0): Promise<{ rows: number } | null> {
  const source = await deps.runtime.query<ListSource | null>('finance.portal_list.source', { listId }, { actor: PORTAL_LIST_ACTOR, orgId });
  if (!source || !source.pending) return null;
  const bytes = await readVerified(deps.store, source.file);
  let list: ExtractedPortalList;
  if (source.contentType === PORTAL_SYNC_CONTENT_TYPE) {
    // A list the assisted sync fetched from the portal's API (#325): JSON the API already checked and stored, read
    // here with the same rules (domain/portal-api.ts); no file format to parse, so no sandbox round trip.
    const range = vatPeriod(source.period);
    const synced = readSyncedList(bytes, range);
    if (!synced.ok) {
      await recordPortalListFailure(deps.runtime, orgId, listId, synced.error);
      return null;
    }
    list = synced.list;
  } else {
    const result = await deps.extract.extract('portal_invoice_list', bytes);
    if (!result.ok) {
      const limitHit = result.code === 'timeout' || result.code === 'memory';
      if (limitHit && attempt < EXTRACT_LIMIT_RETRIES) throw new Error(`crove-extract stopped at a limit: ${result.code}`);
      await recordPortalListFailure(deps.runtime, orgId, listId, unreadable(result));
      return null;
    }
    list = result.list;
  }
  const owner: PortalListOwner = source.ownTaxCodes ? { entityId: source.legalEntityId, own: source.ownTaxCodes } : source.ownTaxCode;
  const checked = checkPortalList(list, owner, source.direction);
  if (!checked.ok) {
    await recordPortalListFailure(deps.runtime, orgId, listId, checked.error);
    return null;
  }
  await deps.runtime.execute(
    'finance.portal_list.record',
    {
      listId,
      status: 'done',
      listFrom: checked.listFrom,
      listTo: checked.listTo,
      buyerTaxCode: parseTaxCode(list.buyerTaxCode)?.normalized ?? null,
      rows: checked.rows,
      skippedCount: list.skippedCount,
      skipped: list.skipped,
      ownSalesCount: checked.ownSales,
      otherBuyerCount: checked.otherBuyers,
    },
    { actor: PORTAL_LIST_ACTOR, orgId },
  );
  return { rows: checked.rows.length };
}
