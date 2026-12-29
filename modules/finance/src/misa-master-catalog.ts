// SPDX-License-Identifier: AGPL-3.0-only
// 1-row-per-slot MISA 5-catalog master sync commands & queries (#13401).
// Stores each of the 5 catalogs (partners, items, units, accounts, general_ledger) independently in
// ludy_finance.misa_master_catalog keyed by (org_id, legal_entity_id, catalog_slot).
// - finance.misa_master_catalog.list (ALL roles): summary + entries for all slots of a legal entity.
// - finance.misa_master_catalog.get (ALL roles): read one catalog slot (or null when empty).
// - finance.misa_master_catalog.sync (owner/admin, R1 internal, user-only): atomic per-slot merge or replace
//   via Runtime.execute() with pg_advisory_xact_lock; refuses mismatched slot uploads and never wipes siblings.
// - finance.misa_master_catalog.clear (owner/admin, R1 internal, user-only): clears exactly one slot.
// Audit detail is strictly metadata-only (zero PII, zero entry contents).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { readAccessibleOrgFile } from '@ludy/kernel';
import { MISA_CATALOG_STALE_PENDING_MINUTES, zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  EMPTY_MISA_CATALOG_STORE,
  MISA_CATALOG_SLOTS,
  MISA_CATALOG_SYNC_MODES,
  MisaCatalogSlotMismatchError,
  applyMisaCatalogSync,
  buildMisaCatalogCodeIndex,
  type MisaCatalogCodeIndex,
  type MisaCatalogEntry,
  type MisaCatalogSlot,
  type MisaCatalogStore,
  type MisaCatalogSyncMode,
} from './domain/misa-catalog.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const MAX_ENTRIES_PER_SLOT = 20_000;
const MAX_SLOT_JSON_BYTES = 8 * 1024 * 1024;
const MAX_MISA_CATALOG_UPLOAD_BYTES = 10 * 1024 * 1024;
const DECIMAL_STRING_RE = /^-?\d+(?:\.\d+)?$/;

export const MISA_CATALOG_SYNC_STATUSES = ['idle', 'pending', 'failed'] as const;
export type MisaCatalogSyncStatus = (typeof MISA_CATALOG_SYNC_STATUSES)[number];

export const zMisaCatalogSlot = z.enum(MISA_CATALOG_SLOTS);
export const zMisaCatalogSyncMode = z.enum(MISA_CATALOG_SYNC_MODES);

const zNullableShort = (max: number) => z.string().max(max).nullable().default(null);

export const zMisaCatalogEntryInput = z.object({
  entryKey: z.string().max(300).optional(),
  code: z.string().trim().min(1).max(120),
  name: zNullableShort(500),
  taxCode: zNullableShort(40),
  address: zNullableShort(500),
  unit: zNullableShort(100),
  warehouseCode: zNullableShort(60),
  stockAccount: zNullableShort(40),
  parentCode: zNullableShort(40),
  entryDate: zNullableShort(20),
  voucherNo: zNullableShort(80),
  debitAccount: zNullableShort(40),
  creditAccount: zNullableShort(40),
  amount: z
    .string()
    .max(40)
    .refine((v) => v.trim() === '' || DECIMAL_STRING_RE.test(v.trim()), {
      message: 'Số tiền phải là chuỗi số thập phân hợp lệ',
    })
    .nullable()
    .default(null),
});

const zStoredEntry = z.object({
  entryKey: z.string(),
  code: z.string(),
  name: z.string().nullable(),
  taxCode: z.string().nullable(),
  address: z.string().nullable(),
  unit: z.string().nullable(),
  warehouseCode: z.string().nullable(),
  stockAccount: z.string().nullable(),
  parentCode: z.string().nullable(),
  entryDate: z.string().nullable(),
  voucherNo: z.string().nullable(),
  debitAccount: z.string().nullable(),
  creditAccount: z.string().nullable(),
  amount: z.string().nullable(),
});

export function parseStoredEntries(raw: unknown): MisaCatalogEntry[] {
  let decoded: unknown = raw;
  if (typeof raw === 'string') {
    try {
      decoded = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const parsed = z.array(zStoredEntry).safeParse(decoded);
  return parsed.success ? parsed.data : [];
}

export interface MisaMasterCatalogSlotView {
  readonly legalEntityId: string;
  readonly catalogSlot: MisaCatalogSlot;
  readonly entryCount: number;
  readonly skippedCount: number;
  readonly syncMode: MisaCatalogSyncMode;
  readonly sourceSha256: string | null;
  readonly entries: ReadonlyArray<MisaCatalogEntry>;
  readonly updatedAt: string;
  readonly syncStatus: MisaCatalogSyncStatus;
  readonly pendingFileName: string | null;
  readonly pendingMode: MisaCatalogSyncMode | null;
  readonly syncErrorCode: string | null;
  readonly syncErrorMessage: string | null;
  readonly syncRequestedAt: string | null;
}

export interface MisaMasterCatalogRequestSyncResult {
  readonly legalEntityId: string;
  readonly catalogSlot: MisaCatalogSlot;
  readonly fileId: string;
  readonly syncMode: MisaCatalogSyncMode;
  readonly syncStatus: 'pending';
  readonly requestedAt: string;
}

export interface MisaMasterCatalogSyncResult {
  readonly legalEntityId: string;
  readonly catalogSlot: MisaCatalogSlot;
  readonly syncMode: MisaCatalogSyncMode;
  readonly addedCount: number;
  readonly updatedCount: number;
  readonly unchangedCount: number;
  readonly replacedCount: number;
  readonly totalCount: number;
  readonly sourceSha256: string | null;
  readonly updatedAt: string;
}

function normalizeSyncStatus(raw: string | undefined): MisaCatalogSyncStatus {
  return raw === 'pending' || raw === 'failed' ? raw : 'idle';
}

function normalizePendingMode(raw: string | null | undefined): MisaCatalogSyncMode | null {
  return raw === 'merge' || raw === 'replace' ? raw : null;
}

function isStalePending(
  syncStatus: string | undefined,
  syncRequestedAt: Date | null | undefined,
  now: Date,
): boolean {
  if (syncStatus !== 'pending') return false;
  if (!syncRequestedAt) return true;
  const requestedMs = new Date(syncRequestedAt).getTime();
  if (!Number.isFinite(requestedMs)) return true;
  return now.getTime() - requestedMs >= MISA_CATALOG_STALE_PENDING_MINUTES * 60_000;
}

function toSlotView(row: {
  legal_entity_id: string;
  catalog_slot: MisaCatalogSlot;
  catalog_entries: unknown;
  entry_count: number;
  skipped_count?: number;
  sync_mode: MisaCatalogSyncMode;
  source_sha256: string | null;
  updated_at: Date;
  sync_status?: string;
  pending_file_name?: string | null;
  pending_mode?: string | null;
  sync_error_code?: string | null;
  sync_error_message?: string | null;
  sync_requested_at?: Date | null;
}): MisaMasterCatalogSlotView {
  return {
    legalEntityId: row.legal_entity_id,
    catalogSlot: row.catalog_slot,
    entryCount: row.entry_count,
    skippedCount: row.skipped_count ?? 0,
    syncMode: row.sync_mode,
    sourceSha256: row.source_sha256,
    entries: parseStoredEntries(row.catalog_entries),
    updatedAt: new Date(row.updated_at).toISOString(),
    syncStatus: normalizeSyncStatus(row.sync_status),
    pendingFileName: row.pending_file_name ?? null,
    pendingMode: normalizePendingMode(row.pending_mode),
    syncErrorCode: row.sync_error_code ?? null,
    syncErrorMessage: row.sync_error_message ?? null,
    syncRequestedAt: row.sync_requested_at ? new Date(row.sync_requested_at).toISOString() : null,
  };
}

/** Loads the fast lookup code index for a legal entity's stored 5-catalog master data (for Excel export auto-mapping). */
export async function loadMisaCatalogCodeIndex(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
): Promise<MisaCatalogCodeIndex> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.misa_master_catalog')
    .select(['catalog_slot', 'catalog_entries'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('catalog_slot', 'in', ['partners', 'items', 'units', 'accounts'])
    .execute();

  const store: Record<MisaCatalogSlot, MisaCatalogEntry[]> = {
    partners: [],
    items: [],
    units: [],
    accounts: [],
    general_ledger: [],
  };
  for (const row of rows) {
    store[row.catalog_slot] = parseStoredEntries(row.catalog_entries);
  }
  return buildMisaCatalogCodeIndex(store as MisaCatalogStore);
}

export const misaMasterCatalogList = defineQuery({
  name: 'finance.misa_master_catalog.list',
  input: z.object({
    legalEntityId: zId.optional(),
    slots: z.array(zMisaCatalogSlot).min(1).max(5).optional(),
    includeEntries: z.boolean().optional(),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<MisaMasterCatalogSlotView[]> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.includeEntries === false) {
      let query = ctx.trx
        .selectFrom('ludy_finance.misa_master_catalog')
        .select([
          'legal_entity_id',
          'catalog_slot',
          'entry_count',
          'skipped_count',
          'sync_mode',
          'source_sha256',
          'updated_at',
          'sync_status',
          'pending_file_name',
          'pending_mode',
          'sync_error_code',
          'sync_error_message',
          'sync_requested_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId);
      if (input.slots && input.slots.length > 0) {
        query = query.where('catalog_slot', 'in', input.slots);
      }
      const rows = await query.orderBy('catalog_slot', 'asc').execute();
      return rows.map((row) => ({
        legalEntityId: row.legal_entity_id,
        catalogSlot: row.catalog_slot,
        entryCount: row.entry_count,
        skippedCount: row.skipped_count,
        syncMode: row.sync_mode,
        sourceSha256: row.source_sha256,
        entries: [],
        updatedAt: new Date(row.updated_at).toISOString(),
        syncStatus: normalizeSyncStatus(row.sync_status),
        pendingFileName: row.pending_file_name ?? null,
        pendingMode: normalizePendingMode(row.pending_mode),
        syncErrorCode: row.sync_error_code ?? null,
        syncErrorMessage: row.sync_error_message ?? null,
        syncRequestedAt: row.sync_requested_at ? new Date(row.sync_requested_at).toISOString() : null,
      }));
    }
    let query = ctx.trx
      .selectFrom('ludy_finance.misa_master_catalog')
      .select([
        'legal_entity_id',
        'catalog_slot',
        'catalog_entries',
        'entry_count',
        'skipped_count',
        'sync_mode',
        'source_sha256',
        'updated_at',
        'sync_status',
        'pending_file_name',
        'pending_mode',
        'sync_error_code',
        'sync_error_message',
        'sync_requested_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);
    if (input.slots && input.slots.length > 0) {
      query = query.where('catalog_slot', 'in', input.slots);
    }
    const rows = await query.orderBy('catalog_slot', 'asc').execute();
    return rows.map(toSlotView);
  },
});

export const misaMasterCatalogGet = defineQuery({
  name: 'finance.misa_master_catalog.get',
  input: z.object({ catalogSlot: zMisaCatalogSlot, legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<MisaMasterCatalogSlotView | null> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const row = await ctx.trx
      .selectFrom('ludy_finance.misa_master_catalog')
      .select([
        'legal_entity_id',
        'catalog_slot',
        'catalog_entries',
        'entry_count',
        'skipped_count',
        'sync_mode',
        'source_sha256',
        'updated_at',
        'sync_status',
        'pending_file_name',
        'pending_mode',
        'sync_error_code',
        'sync_error_message',
        'sync_requested_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('catalog_slot', '=', input.catalogSlot)
      .executeTakeFirst();
    return row ? toSlotView(row) : null;
  },
});

export const misaMasterCatalogSource = defineQuery({
  name: 'finance.misa_master_catalog.source',
  input: z.object({
    legalEntityId: zId,
    catalogSlot: zMisaCatalogSlot,
    fileId: zId,
  }),
  access: 'system',
  handler: async (ctx, input) => {
    const row = await ctx.trx
      .selectFrom('ludy_finance.misa_master_catalog as c')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'c.org_id').onRef('f.id', '=', 'c.pending_file_id'),
      )
      .select([
        'c.legal_entity_id',
        'c.catalog_slot',
        'c.sync_status',
        'c.pending_file_id',
        'c.pending_mode',
        'c.sync_requested_at',
        'f.storage_key',
        'f.generation',
        'f.sha256',
        'f.size_bytes',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', input.legalEntityId)
      .where('c.catalog_slot', '=', input.catalogSlot)
      .where('c.pending_file_id', '=', input.fileId)
      .where('f.source', 'in', ['import', 'upload'])
      .where('f.erased_at', 'is', null)
      .where('f.original_deleted_at', 'is', null)
      .executeTakeFirst();
    if (!row || row.sync_status !== 'pending' || !row.pending_file_id) return null;
    const mode = normalizePendingMode(row.pending_mode);
    if (!mode) return null;
    return {
      legalEntityId: row.legal_entity_id,
      catalogSlot: row.catalog_slot,
      fileId: row.pending_file_id,
      mode,
      requestedAt: row.sync_requested_at ? new Date(row.sync_requested_at).toISOString() : null,
      pending: true,
      file: {
        key: row.storage_key,
        generation: row.generation,
        sha256: row.sha256.toLowerCase(),
        sizeBytes: Number(row.size_bytes),
      },
    };
  },
});

export const misaMasterCatalogSync = defineCommand({
  name: 'finance.misa_master_catalog.sync',
  input: z.object({
    legalEntityId: zId.optional(),
    expectedSlot: zMisaCatalogSlot,
    detectedSlot: zMisaCatalogSlot,
    mode: zMisaCatalogSyncMode,
    truncated: z.boolean().optional(),
    skippedCount: z.number().int().min(0).max(MAX_ENTRIES_PER_SLOT + 1000).optional(),
    sourceSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
    entries: z.array(zMisaCatalogEntryInput).max(MAX_ENTRIES_PER_SLOT),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<MisaMasterCatalogSyncResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đồng bộ được danh mục MISA');
    }
    if (input.mode === 'replace' && input.truncated === true) {
      throw new DomainError(
        'MISA_CATALOG_TRUNCATED_REPLACE',
        422,
        'Không thể thay thế toàn bộ danh mục bằng tệp bị cắt bớt dữ liệu; hãy chia nhỏ hoặc dùng chế độ gộp (merge)',
      );
    }
    if (input.mode === 'replace' && input.entries.length === 0) {
      throw new DomainError(
        'MISA_CATALOG_EMPTY_REPLACE',
        422,
        'Tệp tải lên không có dòng dữ liệu hợp lệ nên không thể thay thế toàn bộ danh mục; hãy kiểm tra tệp hoặc dùng nút Xóa',
      );
    }
    if (input.expectedSlot !== input.detectedSlot) {
      throw new DomainError(
        'MISA_CATALOG_SLOT_MISMATCH',
        422,
        `Tệp tải lên không khớp danh mục: đang chọn "${input.expectedSlot}" nhưng tệp thuộc "${input.detectedSlot}"`,
        { expectedSlot: input.expectedSlot, detectedSlot: input.detectedSlot },
      );
    }

    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const lockKey = `finance.misa_master_catalog:${ctx.orgId}:${legalEntityId}:${input.expectedSlot}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_finance.misa_master_catalog')
      .select(['id', 'catalog_entries'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('catalog_slot', '=', input.expectedSlot)
      .forUpdate()
      .executeTakeFirst();

    const currentStore: MisaCatalogStore = {
      ...EMPTY_MISA_CATALOG_STORE,
      [input.expectedSlot]: existing ? parseStoredEntries(existing.catalog_entries) : [],
    };

    let syncResult;
    try {
      syncResult = applyMisaCatalogSync(currentStore, {
        expectedSlot: input.expectedSlot,
        detectedSlot: input.detectedSlot,
        mode: input.mode,
        entries: input.entries,
      });
    } catch (error) {
      if (error instanceof MisaCatalogSlotMismatchError) {
        throw new DomainError(error.code, 422, error.message, {
          expectedSlot: error.expectedSlot,
          detectedSlot: error.detectedSlot,
        });
      }
      throw error;
    }

    const nextEntries = syncResult.store[input.expectedSlot];
    if (nextEntries.length > MAX_ENTRIES_PER_SLOT) {
      throw new DomainError('MISA_CATALOG_TOO_LARGE', 422, `Danh mục ${input.expectedSlot} vượt quá giới hạn ${MAX_ENTRIES_PER_SLOT} dòng`);
    }

    const sourceSha256 = input.sourceSha256 ?? null;
    const skippedCount = input.skippedCount ?? 0;
    const serialized = JSON.stringify(nextEntries);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SLOT_JSON_BYTES) {
      throw new DomainError('MISA_CATALOG_TOO_LARGE', 422, `Danh mục ${input.expectedSlot} vượt quá giới hạn dung lượng 8 MB`);
    }
    let updatedAt: Date;

    if (existing) {
      const updated = await ctx.trx
        .updateTable('ludy_finance.misa_master_catalog')
        .set({
          catalog_entries: serialized,
          entry_count: syncResult.totalCount,
          skipped_count: skippedCount,
          sync_mode: input.mode,
          source_sha256: sourceSha256,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
          sync_status: 'idle',
          pending_file_id: null,
          pending_file_name: null,
          pending_mode: null,
          sync_error_code: null,
          sync_error_message: null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning('updated_at')
        .executeTakeFirstOrThrow();
      updatedAt = new Date(updated.updated_at);
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_finance.misa_master_catalog')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          catalog_slot: input.expectedSlot,
          catalog_entries: serialized,
          entry_count: syncResult.totalCount,
          skipped_count: skippedCount,
          sync_mode: input.mode,
          source_sha256: sourceSha256,
          updated_by: ctx.actor.userId,
          sync_status: 'idle',
        })
        .returning('updated_at')
        .executeTakeFirstOrThrow();
      updatedAt = new Date(inserted.updated_at);
    }

    // Metadata-only audit detail (zero PII, zero entry rows).
    ctx.audit({
      legal_entity_id: legalEntityId,
      catalog_slot: input.expectedSlot,
      sync_mode: input.mode,
      source_sha256: sourceSha256,
      added_count: syncResult.addedCount,
      updated_count: syncResult.updatedCount,
      unchanged_count: syncResult.unchangedCount,
      replaced_count: syncResult.replacedCount,
      skipped_count: skippedCount,
      total_count: syncResult.totalCount,
    });

    return {
      legalEntityId,
      catalogSlot: input.expectedSlot,
      syncMode: input.mode,
      addedCount: syncResult.addedCount,
      updatedCount: syncResult.updatedCount,
      unchangedCount: syncResult.unchangedCount,
      replacedCount: syncResult.replacedCount,
      totalCount: syncResult.totalCount,
      sourceSha256,
      updatedAt: updatedAt.toISOString(),
    };
  },
});

export const misaMasterCatalogClear = defineCommand({
  name: 'finance.misa_master_catalog.clear',
  input: z.object({
    legalEntityId: zId.optional(),
    catalogSlot: zMisaCatalogSlot,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ cleared: boolean; catalogSlot: MisaCatalogSlot }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xóa được danh mục MISA');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const removed = await ctx.trx
      .deleteFrom('ludy_finance.misa_master_catalog')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('catalog_slot', '=', input.catalogSlot)
      .returning(['id', 'entry_count'])
      .executeTakeFirst();

    ctx.audit({
      legal_entity_id: legalEntityId,
      catalog_slot: input.catalogSlot,
      cleared: removed !== undefined,
      removed_count: removed?.entry_count ?? 0,
    });

    return { cleared: removed !== undefined, catalogSlot: input.catalogSlot };
  },
});

export const misaMasterCatalogRequestSync = defineCommand({
  name: 'finance.misa_master_catalog.request_sync',
  input: z.object({
    fileId: zId,
    expectedSlot: zMisaCatalogSlot,
    mode: zMisaCatalogSyncMode,
    legalEntityId: zId.optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<MisaMasterCatalogRequestSyncResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu đồng bộ danh mục MISA');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const file = await readAccessibleOrgFile(ctx, input.fileId);
    // Defense-in-depth: readAccessibleOrgFile only refuses erased_at for HR evidence files; reject erased import/upload files up front.
    const fileState = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', file.id)
      .executeTakeFirst();
    if (!fileState || fileState.erased_at !== null) {
      throw new DomainError(
        'MISA_CATALOG_FILE_MISSING',
        404,
        'Không tìm thấy tệp Excel danh mục đã tải lên; hãy tải lên lại rồi thử lại',
      );
    }
    if (file.upload_entity_id !== null && file.upload_entity_id.toLowerCase() !== legalEntityId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Tệp đã tải lên thuộc pháp nhân khác với danh mục đang chọn');
    }
    if (file.source !== 'import' && file.source !== 'upload') {
      throw new DomainError(
        'MISA_CATALOG_INVALID_FILE',
        422,
        'Tệp danh mục MISA phải được tải lên qua mục nhập Excel (.xlsx)',
      );
    }
    const sizeBytes = Number(file.size_bytes);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw new DomainError('MISA_CATALOG_INVALID_FILE', 422, 'Tệp Excel danh mục MISA rỗng');
    }
    if (sizeBytes > MAX_MISA_CATALOG_UPLOAD_BYTES) {
      throw new DomainError('MISA_CATALOG_TOO_LARGE', 413, 'Tệp Excel danh mục MISA vượt quá giới hạn 10 MB');
    }

    const lockKey = `finance.misa_master_catalog:${ctx.orgId}:${legalEntityId}:${input.expectedSlot}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_finance.misa_master_catalog')
      .select(['id', 'sync_status', 'sync_requested_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('catalog_slot', '=', input.expectedSlot)
      .forUpdate()
      .executeTakeFirst();
    const recoveredStalePending = Boolean(
      existing && isStalePending(existing.sync_status, existing.sync_requested_at, ctx.now),
    );

    const pendingFileName = file.filename.slice(0, 255);
    if (existing) {
      await ctx.trx
        .updateTable('ludy_finance.misa_master_catalog')
        .set({
          sync_status: 'pending',
          pending_file_id: file.id,
          pending_file_name: pendingFileName,
          pending_mode: input.mode,
          sync_error_code: null,
          sync_error_message: null,
          sync_requested_at: ctx.now,
          sync_requested_by: ctx.actor.userId,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_finance.misa_master_catalog')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          catalog_slot: input.expectedSlot,
          catalog_entries: '[]',
          entry_count: 0,
          sync_mode: input.mode,
          source_sha256: null,
          updated_by: ctx.actor.userId,
          sync_status: 'pending',
          pending_file_id: file.id,
          pending_file_name: pendingFileName,
          pending_mode: input.mode,
          sync_error_code: null,
          sync_error_message: null,
          sync_requested_at: ctx.now,
          sync_requested_by: ctx.actor.userId,
        })
        .execute();
    }

    ctx.audit({
      legal_entity_id: legalEntityId,
      catalog_slot: input.expectedSlot,
      sync_mode: input.mode,
      file_id: file.id,
      sync_status: 'pending',
      ...(recoveredStalePending ? { recovered_stale_pending: true } : {}),
    });

    await ctx.emit('finance.misa_master_catalog.sync_requested', {
      legalEntityId,
      catalogSlot: input.expectedSlot,
      fileId: file.id,
      mode: input.mode,
      requestedAt: ctx.now.toISOString(),
    });

    return {
      legalEntityId,
      catalogSlot: input.expectedSlot,
      fileId: file.id,
      syncMode: input.mode,
      syncStatus: 'pending',
      requestedAt: ctx.now.toISOString(),
    };
  },
});

export const misaMasterCatalogRecordSync = defineCommand({
  name: 'finance.misa_master_catalog.record_sync',
  input: z.discriminatedUnion('outcome', [
    z.object({
      legalEntityId: zId,
      catalogSlot: zMisaCatalogSlot,
      fileId: zId,
      requestedAt: z.string().datetime().optional(),
      outcome: z.literal('ok'),
      detectedSlot: zMisaCatalogSlot,
      mode: zMisaCatalogSyncMode,
      truncated: z.boolean().optional(),
      skippedCount: z.number().int().min(0).max(MAX_ENTRIES_PER_SLOT + 1000).optional(),
      sourceSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
      entries: z.array(zMisaCatalogEntryInput).max(MAX_ENTRIES_PER_SLOT),
    }),
    z.object({
      legalEntityId: zId,
      catalogSlot: zMisaCatalogSlot,
      fileId: zId,
      requestedAt: z.string().datetime().optional(),
      outcome: z.literal('failed'),
      errorCode: z.string().min(1).max(80),
      errorMessage: z.string().min(1).max(500),
    }),
  ]),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ applied: boolean; status: 'idle' | 'failed' | 'stale' }> => {
    const lockKey = `finance.misa_master_catalog:${ctx.orgId}:${input.legalEntityId}:${input.catalogSlot}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_finance.misa_master_catalog')
      .select(['id', 'catalog_entries', 'sync_status', 'pending_file_id', 'pending_mode', 'sync_requested_at', 'sync_requested_by'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', input.legalEntityId)
      .where('catalog_slot', '=', input.catalogSlot)
      .forUpdate()
      .executeTakeFirst();

    // CAS guard: match pending state, fileId, requestedAt token (when carried), and mode (for ok outcomes)
    // so a re-queued request on the exact same deduplicated fileId (e.g. replace -> merge) is never overwritten.
    if (!existing || existing.sync_status !== 'pending' || existing.pending_file_id !== input.fileId) {
      return { applied: false, status: 'stale' };
    }
    if (input.requestedAt !== undefined) {
      const currentMs = existing.sync_requested_at ? new Date(existing.sync_requested_at).getTime() : NaN;
      const expectedMs = new Date(input.requestedAt).getTime();
      if (!Number.isFinite(currentMs) || currentMs !== expectedMs) {
        return { applied: false, status: 'stale' };
      }
    }
    if (input.outcome === 'ok' && existing.pending_mode !== input.mode) {
      return { applied: false, status: 'stale' };
    }

    const markFailed = async (errorCode: string, errorMessage: string) => {
      await ctx.trx
        .updateTable('ludy_finance.misa_master_catalog')
        .set({
          sync_status: 'failed',
          pending_file_id: null,
          pending_mode: null,
          sync_error_code: errorCode.slice(0, 80),
          sync_error_message: errorMessage.slice(0, 500),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      ctx.audit({
        legal_entity_id: input.legalEntityId,
        catalog_slot: input.catalogSlot,
        file_id: input.fileId,
        sync_status: 'failed',
        error_code: errorCode.slice(0, 80),
      });
      return { applied: true, status: 'failed' as const };
    };

    if (input.outcome === 'failed') {
      return markFailed(input.errorCode, input.errorMessage);
    }
    if (input.truncated === true) {
      return markFailed(
        input.mode === 'replace' ? 'MISA_CATALOG_TRUNCATED_REPLACE' : 'MISA_CATALOG_TRUNCATED',
        'Tệp Excel vượt quá giới hạn 20.000 dòng nên chưa được nhập để tránh mất dữ liệu; hãy chia nhỏ tệp rồi thử lại',
      );
    }
    if (input.mode === 'replace' && input.entries.length === 0) {
      return markFailed(
        'MISA_CATALOG_EMPTY_REPLACE',
        'Tệp tải lên không có dòng dữ liệu hợp lệ nên không thể thay thế toàn bộ danh mục; hãy kiểm tra tệp hoặc dùng nút Xóa',
      );
    }
    if (input.catalogSlot !== input.detectedSlot) {
      return markFailed(
        'MISA_CATALOG_SLOT_MISMATCH',
        `Tệp tải lên không khớp danh mục: đang chọn "${input.catalogSlot}" nhưng tệp thuộc "${input.detectedSlot}"`,
      );
    }

    const currentStore: MisaCatalogStore = {
      ...EMPTY_MISA_CATALOG_STORE,
      [input.catalogSlot]: parseStoredEntries(existing.catalog_entries),
    };
    let syncResult;
    try {
      syncResult = applyMisaCatalogSync(currentStore, {
        expectedSlot: input.catalogSlot,
        detectedSlot: input.detectedSlot,
        mode: input.mode,
        entries: input.entries,
      });
    } catch (error) {
      if (error instanceof MisaCatalogSlotMismatchError) {
        return markFailed(error.code, error.message);
      }
      throw error;
    }

    const nextEntries = syncResult.store[input.catalogSlot];
    if (nextEntries.length > MAX_ENTRIES_PER_SLOT) {
      return markFailed(
        'MISA_CATALOG_TOO_LARGE',
        `Danh mục ${input.catalogSlot} vượt quá giới hạn ${MAX_ENTRIES_PER_SLOT} dòng`,
      );
    }
    const serialized = JSON.stringify(nextEntries);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SLOT_JSON_BYTES) {
      return markFailed(
        'MISA_CATALOG_TOO_LARGE',
        `Danh mục ${input.catalogSlot} vượt quá giới hạn dung lượng 8 MB`,
      );
    }

    const skippedCount = input.skippedCount ?? 0;
    await ctx.trx
      .updateTable('ludy_finance.misa_master_catalog')
      .set({
        catalog_entries: serialized,
        entry_count: syncResult.totalCount,
        skipped_count: skippedCount,
        sync_mode: input.mode,
        source_sha256: input.sourceSha256 ?? null,
        updated_by: existing.sync_requested_by,
        updated_at: ctx.now,
        sync_status: 'idle',
        pending_file_id: null,
        pending_file_name: null,
        pending_mode: null,
        sync_error_code: null,
        sync_error_message: null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      legal_entity_id: input.legalEntityId,
      catalog_slot: input.catalogSlot,
      file_id: input.fileId,
      sync_mode: input.mode,
      sync_status: 'idle',
      source_sha256: input.sourceSha256 ?? null,
      added_count: syncResult.addedCount,
      updated_count: syncResult.updatedCount,
      unchanged_count: syncResult.unchangedCount,
      replaced_count: syncResult.replacedCount,
      skipped_count: skippedCount,
      total_count: syncResult.totalCount,
    });

    return { applied: true, status: 'idle' };
  },
});

export const misaMasterCatalogCommands = [
  misaMasterCatalogSync,
  misaMasterCatalogRequestSync,
  misaMasterCatalogRecordSync,
  misaMasterCatalogClear,
] as const;
export const misaMasterCatalogQueries = [
  misaMasterCatalogList,
  misaMasterCatalogGet,
  misaMasterCatalogSource,
] as const;
