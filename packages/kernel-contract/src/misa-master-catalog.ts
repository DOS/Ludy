// SPDX-License-Identifier: AGPL-3.0-only
// Shared wire contract for MISA 5-catalog master sync RPC procedures (Wave 33-1, Refs #13538; backend #13401).
// Uploads travel through POST /api/files (purpose='import', ZIP magic check, MAX_IMPORT_BYTES = 10 MiB) because
// /api/rpc/* enforces a 1 MiB body limit in apps/kernel/src/http.ts. Amounts stay strictly decimal strings.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const MISA_CATALOG_SLOTS = ['partners', 'items', 'units', 'accounts', 'general_ledger'] as const;
export type MisaCatalogSlot = (typeof MISA_CATALOG_SLOTS)[number];
export const zMisaCatalogSlot = z.enum(MISA_CATALOG_SLOTS);

export const MISA_CATALOG_SYNC_MODES = ['merge', 'replace'] as const;
export type MisaCatalogSyncMode = (typeof MISA_CATALOG_SYNC_MODES)[number];
export const zMisaCatalogSyncMode = z.enum(MISA_CATALOG_SYNC_MODES);

export const MISA_CATALOG_SYNC_STATUSES = ['idle', 'pending', 'failed'] as const;
export type MisaCatalogSyncStatus = (typeof MISA_CATALOG_SYNC_STATUSES)[number];
export const zMisaCatalogSyncStatus = z.enum(MISA_CATALOG_SYNC_STATUSES);

// Mirrors EXTRACT_LIMITS.maxMisaCatalogBytes and MAX_IMPORT_BYTES (10 MiB).
export const MISA_CATALOG_MAX_BYTES = 10 * 1024 * 1024;
export const MISA_CATALOG_MAX_PREVIEW_LIMIT = 200;
export const MISA_CATALOG_DEFAULT_PREVIEW_LIMIT = 50;
// A pending async catalog sync older than this is treated as recoverable on server & client.
export const MISA_CATALOG_STALE_PENDING_MINUTES = 15;

export const zMisaCatalogEntry = z.object({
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
export type MisaCatalogEntryView = z.infer<typeof zMisaCatalogEntry>;

export const zMisaCatalogSlotSummary = z.object({
  legalEntityId: zId,
  catalogSlot: zMisaCatalogSlot,
  entryCount: z.number().int().min(0),
  skippedCount: z.number().int().min(0),
  syncMode: zMisaCatalogSyncMode,
  sourceSha256: z.string().nullable(),
  updatedAt: z.string(),
  syncStatus: zMisaCatalogSyncStatus,
  pendingFileName: z.string().nullable(),
  pendingMode: zMisaCatalogSyncMode.nullable(),
  syncErrorCode: z.string().nullable(),
  syncErrorMessage: z.string().nullable(),
  syncRequestedAt: z.string().nullable(),
});
export type MisaCatalogSlotSummary = z.infer<typeof zMisaCatalogSlotSummary>;

export const zMisaCatalogSlotView = zMisaCatalogSlotSummary.extend({
  entries: z.array(zMisaCatalogEntry),
  previewTruncated: z.boolean(),
});
export type MisaCatalogSlotView = z.infer<typeof zMisaCatalogSlotView>;

export const zMisaCatalogListInput = z.strictObject({
  legalEntityId: zId.optional(),
  slots: z.array(zMisaCatalogSlot).min(1).max(5).optional(),
});
export type MisaCatalogListInput = z.infer<typeof zMisaCatalogListInput>;

export const zMisaCatalogGetInput = z.strictObject({
  catalogSlot: zMisaCatalogSlot,
  legalEntityId: zId.optional(),
  previewLimit: z.number().int().min(1).max(MISA_CATALOG_MAX_PREVIEW_LIMIT).optional(),
});
export type MisaCatalogGetInput = z.infer<typeof zMisaCatalogGetInput>;

export const zMisaCatalogUploadAndSyncInput = z.strictObject({
  fileId: zId,
  expectedSlot: zMisaCatalogSlot,
  mode: zMisaCatalogSyncMode,
  legalEntityId: zId.optional(),
});
export type MisaCatalogUploadAndSyncInput = z.infer<typeof zMisaCatalogUploadAndSyncInput>;

export const zMisaCatalogUploadAndSyncResult = z.object({
  legalEntityId: zId,
  catalogSlot: zMisaCatalogSlot,
  fileId: zId,
  syncMode: zMisaCatalogSyncMode,
  syncStatus: z.literal('pending'),
  requestedAt: z.string(),
});
export type MisaCatalogUploadAndSyncResult = z.infer<typeof zMisaCatalogUploadAndSyncResult>;

export const zMisaCatalogClearInput = z.strictObject({
  catalogSlot: zMisaCatalogSlot,
  legalEntityId: zId.optional(),
});
export type MisaCatalogClearInput = z.infer<typeof zMisaCatalogClearInput>;

export const zMisaCatalogClearResult = z.object({
  cleared: z.boolean(),
  catalogSlot: zMisaCatalogSlot,
});
export type MisaCatalogClearResult = z.infer<typeof zMisaCatalogClearResult>;
