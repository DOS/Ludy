// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the MISA 5-catalog upload/sync panel and Smart Pro / EasyBooks quick export bar (#13538).
import {
  EXPORT_TEMPLATE_BUILTIN_IDS,
  MISA_CATALOG_MAX_BYTES,
  MISA_CATALOG_SLOTS,
  MISA_CATALOG_STALE_PENDING_MINUTES,
  type ExportTemplateBuiltinId,
  type ExportTemplateVoucherKind,
  type MisaCatalogSlot,
  type MisaCatalogSlotSummary,
  type MisaCatalogSyncMode,
  type MisaCatalogSyncStatus,
} from '@ludy/kernel-contract';
import { exportQuery } from './legal-entity-choice.ts';

export const MISA_CATALOG_ACCEPT =
  '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const MISA_CATALOG_BUILTIN_PRESETS: readonly ExportTemplateBuiltinId[] =
  EXPORT_TEMPLATE_BUILTIN_IDS;

export const MISA_CATALOG_PRESET_LABELS: Readonly<Record<ExportTemplateBuiltinId, string>> = {
  misa_sme: 'MISA SME',
  fast_accounting: 'Fast Accounting',
  bravo: 'Bravo',
  smart_pro: 'Smart Pro',
  easybooks: 'EasyBooks',
};

export type MisaCatalogFileValidationError = 'empty' | 'too_large' | 'invalid_type';

export interface MisaCatalogDisplayRow {
  readonly catalogSlot: MisaCatalogSlot;
  readonly entryCount: number;
  readonly skippedCount: number;
  readonly syncMode: MisaCatalogSyncMode | null;
  readonly updatedAt: string | null;
  readonly synced: boolean;
  readonly syncStatus: MisaCatalogSyncStatus;
  readonly pendingFileName: string | null;
  readonly pendingMode: MisaCatalogSyncMode | null;
  readonly syncErrorCode: string | null;
  readonly syncErrorMessage: string | null;
  readonly syncRequestedAt: string | null;
}

export function isMisaCatalogPendingStale(
  summary: Pick<MisaCatalogSlotSummary, 'syncStatus' | 'syncRequestedAt'>,
  nowMs: number = Date.now(),
): boolean {
  if (summary.syncStatus !== 'pending') return false;
  if (!summary.syncRequestedAt) return true;
  const requestedMs = Date.parse(summary.syncRequestedAt);
  if (!Number.isFinite(requestedMs)) return true;
  return nowMs - requestedMs >= MISA_CATALOG_STALE_PENDING_MINUTES * 60_000;
}

export function hasPendingMisaCatalogSync(
  summaries: readonly Pick<MisaCatalogSlotSummary, 'syncStatus' | 'syncRequestedAt'>[] | undefined,
  nowMs: number = Date.now(),
): boolean {
  return Boolean(
    summaries?.some((row) => row.syncStatus === 'pending' && !isMisaCatalogPendingStale(row, nowMs)),
  );
}

export function canManageMisaCatalog(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function validateMisaCatalogFile(file: {
  name: string;
  size: number;
  type?: string | undefined;
}): MisaCatalogFileValidationError | null {
  const lowerName = file.name.trim().toLowerCase();
  if (!lowerName.endsWith('.xlsx')) {
    return 'invalid_type';
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return 'empty';
  }
  if (file.size > MISA_CATALOG_MAX_BYTES) {
    return 'too_large';
  }
  return null;
}

export function formatCatalogFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  const mib = 1024 * 1024;
  if (bytes >= mib) {
    return `${(bytes / mib).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function buildMisaCatalogSlotRows(
  summaries: readonly MisaCatalogSlotSummary[],
): MisaCatalogDisplayRow[] {
  const bySlot = new Map<MisaCatalogSlot, MisaCatalogSlotSummary>();
  for (const row of summaries) {
    bySlot.set(row.catalogSlot, row);
  }
  return MISA_CATALOG_SLOTS.map((slot) => {
    const found = bySlot.get(slot);
    if (!found) {
      return {
        catalogSlot: slot,
        entryCount: 0,
        skippedCount: 0,
        syncMode: null,
        updatedAt: null,
        synced: false,
        syncStatus: 'idle',
        pendingFileName: null,
        pendingMode: null,
        syncErrorCode: null,
        syncErrorMessage: null,
        syncRequestedAt: null,
      };
    }
    return {
      catalogSlot: slot,
      entryCount: found.entryCount,
      skippedCount: found.skippedCount,
      syncMode: found.syncMode,
      updatedAt: found.updatedAt,
      synced: found.entryCount > 0,
      syncStatus: found.syncStatus,
      pendingFileName: found.pendingFileName,
      pendingMode: found.pendingMode,
      syncErrorCode: found.syncErrorCode,
      syncErrorMessage: found.syncErrorMessage,
      syncRequestedAt: found.syncRequestedAt,
    };
  });
}

// Formats a decimal string without converting to JS float so monetary precision is preserved.
export function formatCatalogDecimal(
  value: string | null | undefined,
  locale: 'vi' | 'en',
): string {
  if (value === null || value === undefined) return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return trimmed;
  const [, sign = '', intPart = '0', fracPart] = match;
  const groupSep = locale === 'vi' ? '.' : ',';
  const decimalSep = locale === 'vi' ? ',' : '.';
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
  const trimmedFrac = fracPart && !/^0+$/.test(fracPart) ? fracPart.replace(/0+$/, '') : '';
  const isZero = /^0+$/.test(intPart) && !trimmedFrac;
  if (isZero) return '0';
  return trimmedFrac ? `${sign}${grouped}${decimalSep}${trimmedFrac}` : `${sign}${grouped}`;
}

export function buildPresetExportUrl(
  presetId: ExportTemplateBuiltinId,
  voucherKind: ExportTemplateVoucherKind,
  legalEntityId?: string,
  range?: { from?: string; to?: string },
  misaPurchaseKind: 'services' | 'goods' = 'services',
): string {
  const base = exportQuery(
    {
      ...(range?.from ? { from: range.from } : {}),
      ...(range?.to ? { to: range.to } : {}),
    },
    legalEntityId,
  );
  // Route MISA SME purchase/sale through the dedicated endpoints that apply synced catalog code mapping.
  if (presetId === 'misa_sme' && voucherKind === 'purchase') {
    const path =
      misaPurchaseKind === 'goods'
        ? '/api/export/misa/goods-purchases.xlsx'
        : '/api/export/misa/purchases.xlsx';
    const qs = base.toString();
    return qs ? `${path}?${qs}` : path;
  }
  if (presetId === 'misa_sme' && voucherKind === 'sale') {
    const qs = base.toString();
    return qs ? `/api/export/misa/sales.xlsx?${qs}` : '/api/export/misa/sales.xlsx';
  }
  const query = new URLSearchParams(base);
  query.set('preset', presetId);
  query.set('voucherKind', voucherKind);
  return `/api/export/custom.xlsx?${query.toString()}`;
}
