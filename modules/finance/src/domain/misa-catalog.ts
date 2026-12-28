// SPDX-License-Identifier: AGPL-3.0-only
// Pure 5-catalog MISA master sync & code auto-mapping engine (#13401).
// Supports independent per-slot management for: partners, items, units, accounts, and general_ledger (NKC).
// - Replacing one catalog slot never mutates or wipes sibling slots.
// - Mismatched slot uploads (detectedSlot !== expectedSlot) are rejected cleanly with MISA_CATALOG_SLOT_MISMATCH.
// - Auto-maps stored catalog codes onto MISA/PMKT Excel exports (partner tax code then normalized name,
//   item code then normalized name, unit normalized name, account exact code).
import { createHash } from 'node:crypto';
import { money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

export const MISA_CATALOG_SLOTS = ['partners', 'items', 'units', 'accounts', 'general_ledger'] as const;
export type MisaCatalogSlot = (typeof MISA_CATALOG_SLOTS)[number];

export const MISA_CATALOG_SYNC_MODES = ['merge', 'replace'] as const;
export type MisaCatalogSyncMode = (typeof MISA_CATALOG_SYNC_MODES)[number];

export interface MisaCatalogEntry {
  readonly entryKey: string;
  readonly code: string;
  readonly name: string | null;
  readonly taxCode: string | null;
  readonly address: string | null;
  readonly unit: string | null;
  readonly warehouseCode: string | null;
  readonly stockAccount: string | null;
  readonly parentCode: string | null;
  readonly entryDate: string | null;
  readonly voucherNo: string | null;
  readonly debitAccount: string | null;
  readonly creditAccount: string | null;
  readonly amount: string | null;
}

export interface MisaCatalogStore {
  readonly partners: ReadonlyArray<MisaCatalogEntry>;
  readonly items: ReadonlyArray<MisaCatalogEntry>;
  readonly units: ReadonlyArray<MisaCatalogEntry>;
  readonly accounts: ReadonlyArray<MisaCatalogEntry>;
  readonly general_ledger: ReadonlyArray<MisaCatalogEntry>;
}

export const EMPTY_MISA_CATALOG_STORE: MisaCatalogStore = Object.freeze({
  partners: [],
  items: [],
  units: [],
  accounts: [],
  general_ledger: [],
});

export class MisaCatalogSlotMismatchError extends Error {
  readonly code = 'MISA_CATALOG_SLOT_MISMATCH';
  readonly expectedSlot: MisaCatalogSlot;
  readonly detectedSlot: MisaCatalogSlot;

  constructor(expectedSlot: MisaCatalogSlot, detectedSlot: MisaCatalogSlot) {
    super(
      `Catalog slot mismatch: expected "${expectedSlot}" but uploaded file matches "${detectedSlot}"`,
    );
    this.name = 'MisaCatalogSlotMismatchError';
    this.expectedSlot = expectedSlot;
    this.detectedSlot = detectedSlot;
  }
}

export interface MisaCatalogSyncInput {
  readonly expectedSlot: MisaCatalogSlot;
  readonly detectedSlot: MisaCatalogSlot;
  readonly mode: MisaCatalogSyncMode;
  readonly entries: ReadonlyArray<Omit<MisaCatalogEntry, 'entryKey'> & { entryKey?: string | undefined }>;
}

export interface MisaCatalogSyncResult {
  readonly store: MisaCatalogStore;
  readonly slot: MisaCatalogSlot;
  readonly mode: MisaCatalogSyncMode;
  readonly addedCount: number;
  readonly updatedCount: number;
  readonly unchangedCount: number;
  readonly replacedCount: number;
  readonly totalCount: number;
}

export function normalizeCatalogText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (ch) => (ch === 'đ' ? 'd' : 'D'))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCatalogTaxCode(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/[\s-]/g, '').toUpperCase();
}

// Strip ASCII control characters from catalog identifiers/keys before building stable entryKey values.
function stripControls(raw: string): string {
  // oxlint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]+/g, '');
}

function normalizeEntry(
  slot: MisaCatalogSlot,
  raw: Omit<MisaCatalogEntry, 'entryKey'> & { entryKey?: string | undefined },
  occurrenceIndex: number,
  glTupleCounts?: Map<string, number>,
): MisaCatalogEntry {
  const code = stripControls(raw.code).trim();
  const amount =
    raw.amount !== null && raw.amount !== undefined && raw.amount.trim() !== ''
      ? canonical(money(raw.amount.trim()))
      : null;
  let entryKey: string;
  if (slot === 'general_ledger') {
    // Never fall back to row-position-derived code (e.g. NKC-4) when voucherNo is absent.
    // Include normalized description so partial re-imports of same-tuple lines with distinct memos stay stable.
    const voucherKey = stripControls(raw.voucherNo ?? '').trim();
    const descKey = normalizeCatalogText(stripControls(raw.name ?? ''));
    const tuple = createHash('sha256')
      .update(
        JSON.stringify([
          stripControls(raw.entryDate ?? '').trim(),
          voucherKey,
          stripControls(raw.debitAccount ?? '').trim(),
          stripControls(raw.creditAccount ?? '').trim(),
          amount ?? '0',
          descKey,
        ]),
      )
      .digest('hex')
      .slice(0, 32);
    const occ = glTupleCounts ? (glTupleCounts.get(tuple) ?? 0) : occurrenceIndex;
    if (glTupleCounts) glTupleCounts.set(tuple, occ + 1);
    entryKey = `gl:${tuple}#${occ}`;
  } else {
    // Always derive non-GL entryKey server-side from normalized code so caller-supplied keys cannot duplicate codes.
    entryKey = normalizeCatalogText(code) || `${slot}-${occurrenceIndex}`;
  }

  return {
    entryKey,
    code,
    name: raw.name?.trim() || null,
    taxCode: raw.taxCode?.trim() || null,
    address: raw.address?.trim() || null,
    unit: raw.unit?.trim() || null,
    warehouseCode: raw.warehouseCode?.trim() || null,
    stockAccount: raw.stockAccount?.trim() || null,
    parentCode: raw.parentCode?.trim() || null,
    entryDate: raw.entryDate?.trim() || null,
    voucherNo: raw.voucherNo?.trim() || null,
    debitAccount: raw.debitAccount?.trim() || null,
    creditAccount: raw.creditAccount?.trim() || null,
    amount,
  };
}

function entriesEqual(a: MisaCatalogEntry, b: MisaCatalogEntry): boolean {
  return (
    a.code === b.code &&
    a.name === b.name &&
    a.taxCode === b.taxCode &&
    a.address === b.address &&
    a.unit === b.unit &&
    a.warehouseCode === b.warehouseCode &&
    a.stockAccount === b.stockAccount &&
    a.parentCode === b.parentCode &&
    a.entryDate === b.entryDate &&
    a.voucherNo === b.voucherNo &&
    a.debitAccount === b.debitAccount &&
    a.creditAccount === b.creditAccount &&
    a.amount === b.amount
  );
}

/**
 * Applies a merge or replace sync to exactly ONE catalog slot.
 * Sibling slots are copied by reference and never modified or cleared.
 */
export function applyMisaCatalogSync(
  current: MisaCatalogStore,
  input: MisaCatalogSyncInput,
): MisaCatalogSyncResult {
  if (input.expectedSlot !== input.detectedSlot) {
    throw new MisaCatalogSlotMismatchError(input.expectedSlot, input.detectedSlot);
  }

  const slot = input.expectedSlot;
  const glTupleCounts = slot === 'general_ledger' ? new Map<string, number>() : undefined;
  const incoming = input.entries.map((entry, idx) => normalizeEntry(slot, entry, idx, glTupleCounts));

  if (input.mode === 'replace') {
    const deduped = new Map<string, MisaCatalogEntry>();
    for (const entry of incoming) {
      deduped.set(entry.entryKey, entry);
    }
    const nextSlotRows = [...deduped.values()];
    const previousCount = current[slot].length;
    const nextStore: MisaCatalogStore = {
      ...current,
      [slot]: nextSlotRows,
    };
    return {
      store: nextStore,
      slot,
      mode: 'replace',
      addedCount: nextSlotRows.length,
      updatedCount: 0,
      unchangedCount: 0,
      replacedCount: previousCount,
      totalCount: nextSlotRows.length,
    };
  }

  const existing = current[slot];
  const merged = new Map<string, MisaCatalogEntry>();
  for (const row of existing) {
    merged.set(row.entryKey, row);
  }

  let addedCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;

  for (const entry of incoming) {
    const prev = merged.get(entry.entryKey);
    if (!prev) {
      merged.set(entry.entryKey, entry);
      addedCount += 1;
    } else if (entriesEqual(prev, entry)) {
      unchangedCount += 1;
    } else {
      merged.set(entry.entryKey, entry);
      updatedCount += 1;
    }
  }

  const nextSlotRows = [...merged.values()];
  const nextStore: MisaCatalogStore = {
    ...current,
    [slot]: nextSlotRows,
  };

  return {
    store: nextStore,
    slot,
    mode: 'merge',
    addedCount,
    updatedCount,
    unchangedCount,
    replacedCount: 0,
    totalCount: nextSlotRows.length,
  };
}

export interface MisaCatalogCodeIndex {
  readonly partnerByTaxCode: ReadonlyMap<string, string>;
  readonly partnerByName: ReadonlyMap<string, string>;
  readonly partnerTaxByName: ReadonlyMap<string, string | null>;
  readonly itemByCode: ReadonlyMap<string, string>;
  readonly itemByName: ReadonlyMap<string, string>;
  readonly unitByName: ReadonlyMap<string, string>;
  readonly accountCodes: ReadonlySet<string>;
}

/**
 * Builds an immutable fast-lookup index from the stored 5-catalog master data
 * for auto-mapping codes onto MISA/PMKT Excel exports.
 * Ambiguous duplicate names are excluded from name-based lookup so we never map the wrong partner/item.
 */
export function buildMisaCatalogCodeIndex(store: MisaCatalogStore): MisaCatalogCodeIndex {
  const partnerByTaxCode = new Map<string, string>();
  const partnerByName = new Map<string, string>();
  const partnerTaxByName = new Map<string, string | null>();
  const ambiguousPartnerNames = new Set<string>();
  const ambiguousPartnerTax = new Set<string>();

  for (const p of store.partners) {
    const code = p.code.trim();
    if (!code) continue;
    const tax = normalizeCatalogTaxCode(p.taxCode);
    if (tax) {
      if (partnerByTaxCode.has(tax) && partnerByTaxCode.get(tax) !== code) {
        ambiguousPartnerTax.add(tax);
      } else {
        partnerByTaxCode.set(tax, code);
      }
    }
    const nameKey = normalizeCatalogText(p.name);
    if (nameKey) {
      if (partnerByName.has(nameKey) && partnerByName.get(nameKey) !== code) {
        ambiguousPartnerNames.add(nameKey);
      } else {
        partnerByName.set(nameKey, code);
        partnerTaxByName.set(nameKey, tax || null);
      }
    }
  }
  for (const tax of ambiguousPartnerTax) partnerByTaxCode.delete(tax);
  for (const nameKey of ambiguousPartnerNames) {
    partnerByName.delete(nameKey);
    partnerTaxByName.delete(nameKey);
  }

  const itemByCode = new Map<string, string>();
  const itemByName = new Map<string, string>();
  const ambiguousItemNames = new Set<string>();
  for (const item of store.items) {
    const code = item.code.trim();
    if (!code) continue;
    itemByCode.set(normalizeCatalogText(code), code);
    const nameKey = normalizeCatalogText(item.name);
    if (nameKey) {
      if (itemByName.has(nameKey) && itemByName.get(nameKey) !== code) {
        ambiguousItemNames.add(nameKey);
      } else {
        itemByName.set(nameKey, code);
      }
    }
  }
  for (const nameKey of ambiguousItemNames) itemByName.delete(nameKey);

  const unitByName = new Map<string, string>();
  for (const u of store.units) {
    const code = u.code.trim();
    if (!code) continue;
    const codeKey = normalizeCatalogText(code);
    if (codeKey) unitByName.set(codeKey, code);
    const nameKey = normalizeCatalogText(u.name ?? u.unit);
    if (nameKey) unitByName.set(nameKey, code);
  }

  const accountCodes = new Set<string>();
  for (const acc of store.accounts) {
    const code = acc.code.trim();
    if (code) accountCodes.add(code);
  }

  return {
    partnerByTaxCode,
    partnerByName,
    partnerTaxByName,
    itemByCode,
    itemByName,
    unitByName,
    accountCodes,
  };
}

export function resolveCatalogPartnerCode(
  index: MisaCatalogCodeIndex | undefined,
  party: { taxCode?: string | null; name?: string | null } | null | undefined,
): string | null {
  if (!index || !party) return null;
  const tax = normalizeCatalogTaxCode(party.taxCode);
  if (tax) {
    const byTax = index.partnerByTaxCode.get(tax);
    if (byTax) return byTax;
  }
  const nameKey = normalizeCatalogText(party.name);
  if (nameKey) {
    const byName = index.partnerByName.get(nameKey);
    if (byName) {
      const storedTax = index.partnerTaxByName.get(nameKey) ?? null;
      // Never map by name when the voucher and catalog entry carry conflicting tax codes.
      if (tax && storedTax && tax !== storedTax) return null;
      return byName;
    }
  }
  return null;
}

export function resolveCatalogItemCode(
  index: MisaCatalogCodeIndex | undefined,
  description: string | null | undefined,
  codeHint?: string | null | undefined,
): string | null {
  if (!index) return null;
  if (codeHint) {
    const byCode = index.itemByCode.get(normalizeCatalogText(codeHint));
    if (byCode) return byCode;
  }
  const nameKey = normalizeCatalogText(description);
  if (nameKey) {
    return index.itemByName.get(nameKey) ?? null;
  }
  return null;
}

export function resolveCatalogUnitCode(
  index: MisaCatalogCodeIndex | undefined,
  unit: string | null | undefined,
): string | null {
  if (!index || !unit) return null;
  const key = normalizeCatalogText(unit);
  return key ? (index.unitByName.get(key) ?? null) : null;
}
