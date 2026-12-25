// SPDX-License-Identifier: AGPL-3.0-only
// Pure, decimal-safe balance/hygiene filters, deterministic exposure sorting, live-query CSV sync guards,
// loaded totals, and formula-safe UTF-8 BOM RFC-4180 CRLF CSV export helpers for Customers (AR) and Vendors (AP) (#12205, #12831).
// All monetary math and sorting use decimal.js (@ludy/l10n-vn Decimal) and CURRENCY_MINOR_UNITS with zero JS float arithmetic.
import {
  CURRENCY_MINOR_UNITS,
  type Customer,
  type Party,
  type PartyBalanceConfirmationAccount,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const PARTIES_CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode format/invisible chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE = /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]+/u;
// Strict canonical signed decimal string (optional leading '-', no leading '+', no scientific notation or formula operators).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;
const BLOB_REVOKE_DELAY_MS = 10_000;

export const CUSTOMER_BALANCE_FILTERS = ['all', 'open_receivable'] as const;
export type CustomerBalanceFilter = (typeof CUSTOMER_BALANCE_FILTERS)[number];

export const CUSTOMER_SORT_OPTIONS = ['name_asc', 'receivable_desc', 'last_invoice_desc'] as const;
export type CustomerSortOption = (typeof CUSTOMER_SORT_OPTIONS)[number];

export const VENDOR_HYGIENE_FILTERS = ['all', 'missing_tax_code', 'missing_default_account'] as const;
export type VendorHygieneFilter = (typeof VENDOR_HYGIENE_FILTERS)[number];

export const VENDOR_SORT_OPTIONS = ['name_asc', 'documents_desc', 'missing_tax_code_first'] as const;
export type VendorSortOption = (typeof VENDOR_SORT_OPTIONS)[number];

export type PartyControlAccountCode = '131' | '331' | '1100' | '2000';

export interface PartyCsvExportSyncState {
  orgMatchesSlug: boolean;
  isPending: boolean;
  isPlaceholderData: boolean;
  liveQuery: string;
  deferredQuery: string;
  rowCount: number;
}

export interface CustomersLoadedSummary {
  totalCount: number;
  openReceivableCount: number;
  filteredCount: number;
  loadedReceivableTotal: string;
  openReceivableTotal: string;
  filteredReceivableTotal: string;
}

export interface VendorsLoadedSummary {
  totalCount: number;
  missingTaxCodeCount: number;
  missingDefaultAccountCount: number;
  filteredCount: number;
}

export interface CustomersCsvLabels {
  headers: {
    name: string;
    taxCode: string;
    address: string;
    phone: string;
    email: string;
    invoices: string;
    lastInvoice: string;
    receivable: string;
    currency: string;
    notes: string;
  };
  truncatedRowLabel: string;
  truncatedNotice: string;
}

export interface VendorsCsvLabels {
  headers: {
    name: string;
    taxCode: string;
    address: string;
    phone: string;
    email: string;
    documents: string;
    defaultAccount: string;
    notes: string;
  };
  truncatedRowLabel: string;
  truncatedNotice: string;
}

export interface BuildCustomersCsvInput {
  rows: readonly Customer[];
  currency: string;
  hasNextPage: boolean;
  labels: CustomersCsvLabels;
}

export interface BuildVendorsCsvInput {
  rows: readonly Party[];
  hasNextPage: boolean;
  labels: VendorsCsvLabels;
  resolveDefaultAccount?: ((accountCode: string | null) => string) | undefined;
}

function parseStrictDecimal(raw: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !CANONICAL_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function normalizeDecimalToString(dec: InstanceType<typeof Decimal>): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  return NEGATIVE_ZERO_RE.test(fixed) ? '0' : fixed;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PARTY_SEARCH_LENGTH = 100;

export function partiesCurrencyMinorUnits(currency: string | null | undefined): number {
  const code = (currency ?? '').trim().toUpperCase();
  if (code.length === 0) return 0;
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code)
    ? CURRENCY_MINOR_UNITS[code as keyof typeof CURRENCY_MINOR_UNITS]
    : 2;
}

/**
 * Returns the canonical AR/AP control account code for the active localization pack:
 * Vietnam (TT133/TT99) uses 131 (AR) / 331 (AP); Global (IFRS/US/UK GAAP) uses 1100 (AR) / 2000 (AP).
 */
export function canonicalPartyControlAccount(
  side: 'customer' | 'vendor',
  isGlobal: boolean,
): PartyControlAccountCode {
  if (side === 'customer') return isGlobal ? '1100' : '131';
  return isGlobal ? '2000' : '331';
}

/**
 * Maps a regime-aware AR/AP control account code (131/1100 or 331/2000) to the kernel contract's
 * PartyBalanceConfirmationAccount direction enum ('131' | '331'). The backend resolves the legal
 * entity's effective books regime (1100/2000 for Global) and PartyBalanceConfirmationDialog displays
 * 1100/2000 labels when isGlobalPack={true} is passed.
 */
export function toBalanceConfirmationAccountDirection(
  accountCode: PartyControlAccountCode,
): PartyBalanceConfirmationAccount {
  return accountCode === '131' || accountCode === '1100' ? '131' : '331';
}

export function normalizePartySearchQuery(raw: string | null | undefined): string {
  return (raw ?? '').trim().slice(0, MAX_PARTY_SEARCH_LENGTH);
}

/**
 * Returns true when the live search input has not yet synchronized through useDeferredValue
 * or when keepPreviousData placeholder rows from a prior query are still displayed.
 */
export function isPartyQuerySyncPending(
  liveQuery: string,
  deferredQuery: string,
  isPlaceholderData: boolean,
): boolean {
  return normalizePartySearchQuery(liveQuery) !== normalizePartySearchQuery(deferredQuery) || isPlaceholderData;
}

/**
 * Fail-closed gate for CSV export: requires a verified org slug match, synchronized live query
 * (no useDeferredValue lag or stale placeholder rows), non-pending query state, and >= 1 row.
 */
export function canExportPartiesCsv(state: PartyCsvExportSyncState): boolean {
  if (!state.orgMatchesSlug) return false;
  if (state.isPending) return false;
  if (state.rowCount <= 0) return false;
  return !isPartyQuerySyncPending(state.liveQuery, state.deferredQuery, state.isPlaceholderData);
}

function foldPartySortName(raw: string): string {
  return raw
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function comparePartyIdentity(
  a: Pick<Customer | Party, 'name' | 'id'>,
  b: Pick<Customer | Party, 'name' | 'id'>,
): number {
  const normA = foldPartySortName(a.name);
  const normB = foldPartySortName(b.name);
  if (normA < normB) return -1;
  if (normA > normB) return 1;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareIsoDateDesc(a: string | null | undefined, b: string | null | undefined): number {
  const validA = a !== null && a !== undefined && ISO_DATE_RE.test(a) ? a : null;
  const validB = b !== null && b !== undefined && ISO_DATE_RE.test(b) ? b : null;
  if (validA !== null && validB !== null) {
    if (validB > validA) return 1;
    if (validB < validA) return -1;
    return 0;
  }
  if (validA !== null) return -1;
  if (validB !== null) return 1;
  return 0;
}

function compareReceivableDesc(a: string | null | undefined, b: string | null | undefined): number {
  const decA = parseStrictDecimal(a);
  const decB = parseStrictDecimal(b);
  if (decA !== null && decB !== null) {
    return decB.comparedTo(decA);
  }
  if (decA !== null) return -1;
  if (decB !== null) return 1;
  return 0;
}

function sanitizeDocumentCount(count: number): number {
  return Number.isInteger(count) && count >= 0 ? count : 0;
}

/**
 * Deterministically sorts loaded AR customers using exact decimal.js comparison (never JS Number for amounts).
 */
export function sortCustomers(
  rows: readonly Customer[],
  sortBy: CustomerSortOption,
): Customer[] {
  return [...rows].sort((a, b) => {
    if (sortBy === 'receivable_desc') {
      const byExposure = compareReceivableDesc(a.receivable, b.receivable);
      if (byExposure !== 0) return byExposure;
      const byDate = compareIsoDateDesc(a.lastInvoiceDate, b.lastInvoiceDate);
      if (byDate !== 0) return byDate;
      return comparePartyIdentity(a, b);
    }
    if (sortBy === 'last_invoice_desc') {
      const byDate = compareIsoDateDesc(a.lastInvoiceDate, b.lastInvoiceDate);
      if (byDate !== 0) return byDate;
      const byExposure = compareReceivableDesc(a.receivable, b.receivable);
      if (byExposure !== 0) return byExposure;
      return comparePartyIdentity(a, b);
    }
    return comparePartyIdentity(a, b);
  });
}

/**
 * Deterministically sorts loaded AP vendors by document volume, missing Tax ID hygiene, or Name A-Z.
 */
export function sortVendors(
  rows: readonly Party[],
  sortBy: VendorSortOption,
): Party[] {
  return [...rows].sort((a, b) => {
    if (sortBy === 'documents_desc') {
      const diff = sanitizeDocumentCount(b.documentCount) - sanitizeDocumentCount(a.documentCount);
      if (diff !== 0) return diff;
      return comparePartyIdentity(a, b);
    }
    if (sortBy === 'missing_tax_code_first') {
      const missA = isVendorMissingTaxCode(a) ? 0 : 1;
      const missB = isVendorMissingTaxCode(b) ? 0 : 1;
      if (missA !== missB) return missA - missB;
      const diff = sanitizeDocumentCount(b.documentCount) - sanitizeDocumentCount(a.documentCount);
      if (diff !== 0) return diff;
      return comparePartyIdentity(a, b);
    }
    return comparePartyIdentity(a, b);
  });
}

export function isCustomerOpenReceivable(customer: Pick<Customer, 'receivable'>): boolean {
  const dec = parseStrictDecimal(customer.receivable);
  return dec !== null && dec.greaterThan(0);
}

export function filterCustomers(
  rows: readonly Customer[],
  filter: CustomerBalanceFilter,
): Customer[] {
  if (filter === 'all') return [...rows];
  return rows.filter(isCustomerOpenReceivable);
}

export function summarizeLoadedCustomers(
  rows: readonly Customer[],
  filter: CustomerBalanceFilter,
): CustomersLoadedSummary {
  let openReceivableCount = 0;
  let loadedTotal = new Decimal(0);
  let openTotal = new Decimal(0);
  let filteredTotal = new Decimal(0);
  let filteredCount = 0;

  for (const row of rows) {
    const dec = parseStrictDecimal(row.receivable);
    const isOpen = dec !== null && dec.greaterThan(0);
    if (dec !== null) {
      loadedTotal = loadedTotal.plus(dec);
    }
    if (isOpen && dec !== null) {
      openReceivableCount += 1;
      openTotal = openTotal.plus(dec);
    }
    if (filter === 'all' || isOpen) {
      filteredCount += 1;
      if (dec !== null) {
        filteredTotal = filteredTotal.plus(dec);
      }
    }
  }

  return {
    totalCount: rows.length,
    openReceivableCount,
    filteredCount,
    loadedReceivableTotal: normalizeDecimalToString(loadedTotal),
    openReceivableTotal: normalizeDecimalToString(openTotal),
    filteredReceivableTotal: normalizeDecimalToString(filteredTotal),
  };
}

export function isVendorMissingTaxCode(vendor: Pick<Party, 'taxCode'>): boolean {
  return (vendor.taxCode ?? '').trim().length === 0;
}

export function isVendorMissingDefaultAccount(vendor: Pick<Party, 'defaultAccount'>): boolean {
  return (vendor.defaultAccount ?? '').trim().length === 0;
}

export function filterVendors(
  rows: readonly Party[],
  filter: VendorHygieneFilter,
): Party[] {
  if (filter === 'all') return [...rows];
  if (filter === 'missing_tax_code') return rows.filter(isVendorMissingTaxCode);
  return rows.filter(isVendorMissingDefaultAccount);
}

export function summarizeLoadedVendors(
  rows: readonly Party[],
  filter: VendorHygieneFilter,
): VendorsLoadedSummary {
  let missingTaxCodeCount = 0;
  let missingDefaultAccountCount = 0;
  let filteredCount = 0;

  for (const row of rows) {
    const missingTax = isVendorMissingTaxCode(row);
    const missingAccount = isVendorMissingDefaultAccount(row);
    if (missingTax) missingTaxCodeCount += 1;
    if (missingAccount) missingDefaultAccountCount += 1;
    if (
      filter === 'all' ||
      (filter === 'missing_tax_code' && missingTax) ||
      (filter === 'missing_default_account' && missingAccount)
    ) {
      filteredCount += 1;
    }
  }

  return {
    totalCount: rows.length,
    missingTaxCodeCount,
    missingDefaultAccountCount,
    filteredCount,
  };
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`) both raw
 * and after leading whitespace, control characters, or invisible Unicode format chars.
 */
export function neutralizePartiesCsvText(raw: string): string {
  if (raw.length === 0) return '';
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return `'${raw}`;
  }
  return raw;
}

function quoteCsvValue(value: string): string {
  if (CSV_NEEDS_QUOTING_RE.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function escapePartiesCsvCell(raw: string | null | undefined): string {
  return quoteCsvValue(neutralizePartiesCsvText(raw ?? ''));
}

/**
 * Formats a canonical decimal string cell for CSV without JS float conversion,
 * normalizing negative zero while neutralizing formula-like or malformed inputs.
 */
export function formatPartiesCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  if (CANONICAL_DECIMAL_RE.test(trimmed)) {
    return NEGATIVE_ZERO_RE.test(trimmed) ? trimmed.slice(1) : trimmed;
  }
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(trimmed) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return escapePartiesCsvCell(raw);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || Math.abs(dec.e) > 30) return escapePartiesCsvCell(raw);
    const fixed = dec.toFixed();
    const normalized = NEGATIVE_ZERO_RE.test(fixed) ? fixed.slice(1) : fixed;
    return CANONICAL_DECIMAL_RE.test(normalized) ? normalized : escapePartiesCsvCell(raw);
  } catch {
    return escapePartiesCsvCell(raw);
  }
}

function formatNonNegativeIntCell(value: number): string {
  return Number.isInteger(value) && value >= 0 ? String(value) : '0';
}

export function buildCustomersCsv(input: BuildCustomersCsvInput): string {
  const currency = (input.currency || 'VND').trim().toUpperCase() || 'VND';
  const headerCells = [
    input.labels.headers.name,
    input.labels.headers.taxCode,
    input.labels.headers.address,
    input.labels.headers.phone,
    input.labels.headers.email,
    input.labels.headers.invoices,
    input.labels.headers.lastInvoice,
    input.labels.headers.receivable,
    input.labels.headers.currency,
    input.labels.headers.notes,
  ];
  const lines: string[] = [headerCells.map(escapePartiesCsvCell).join(',')];

  for (const row of input.rows) {
    lines.push(
      [
        escapePartiesCsvCell(row.name),
        escapePartiesCsvCell(row.taxCode),
        escapePartiesCsvCell(row.address),
        escapePartiesCsvCell(row.phone),
        escapePartiesCsvCell(row.email),
        formatNonNegativeIntCell(row.invoiceCount),
        escapePartiesCsvCell(row.lastInvoiceDate),
        formatPartiesCsvDecimalCell(row.receivable),
        escapePartiesCsvCell(currency),
        '',
      ].join(','),
    );
  }

  if (input.hasNextPage) {
    lines.push(
      [
        escapePartiesCsvCell(input.labels.truncatedRowLabel),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        escapePartiesCsvCell(currency),
        escapePartiesCsvCell(input.labels.truncatedNotice),
      ].join(','),
    );
  }

  return `${PARTIES_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function buildVendorsCsv(input: BuildVendorsCsvInput): string {
  const headerCells = [
    input.labels.headers.name,
    input.labels.headers.taxCode,
    input.labels.headers.address,
    input.labels.headers.phone,
    input.labels.headers.email,
    input.labels.headers.documents,
    input.labels.headers.defaultAccount,
    input.labels.headers.notes,
  ];
  const lines: string[] = [headerCells.map(escapePartiesCsvCell).join(',')];

  for (const row of input.rows) {
    const resolvedAccount = input.resolveDefaultAccount
      ? input.resolveDefaultAccount(row.defaultAccount)
      : (row.defaultAccount ?? '');
    lines.push(
      [
        escapePartiesCsvCell(row.name),
        escapePartiesCsvCell(row.taxCode),
        escapePartiesCsvCell(row.address),
        escapePartiesCsvCell(row.phone),
        escapePartiesCsvCell(row.email),
        formatNonNegativeIntCell(row.documentCount),
        escapePartiesCsvCell(resolvedAccount),
        '',
      ].join(','),
    );
  }

  if (input.hasNextPage) {
    lines.push(
      [
        escapePartiesCsvCell(input.labels.truncatedRowLabel),
        '',
        '',
        '',
        '',
        '',
        '',
        escapePartiesCsvCell(input.labels.truncatedNotice),
      ].join(','),
    );
  }

  return `${PARTIES_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizePartiesCsvSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength: number = 48,
): string {
  const cleaned = (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function todayExportIsoDate(now: Date = new Date()): string {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function customersCsvFilename(
  filter: CustomerBalanceFilter,
  dateIso: string,
  orgSlug?: string,
): string {
  const slugSegment = orgSlug ? sanitizePartiesCsvSegment(orgSlug, '') : '';
  const filterSegment = filter === 'all' ? '' : `-${sanitizePartiesCsvSegment(filter, 'filtered')}`;
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso : 'export';
  const rawName = `${slugSegment ? `${slugSegment}-` : ''}customers${filterSegment}-${safeDate}.csv`;
  return sanitizeDownloadFilename(rawName);
}

export function vendorsCsvFilename(
  filter: VendorHygieneFilter,
  dateIso: string,
  orgSlug?: string,
): string {
  const slugSegment = orgSlug ? sanitizePartiesCsvSegment(orgSlug, '') : '';
  const filterSegment = filter === 'all' ? '' : `-${sanitizePartiesCsvSegment(filter, 'filtered')}`;
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso : 'export';
  const rawName = `${slugSegment ? `${slugSegment}-` : ''}vendors${filterSegment}-${safeDate}.csv`;
  return sanitizeDownloadFilename(rawName);
}

function ensureCsvExtension(filename: string, fallbackBase: string): string {
  const sanitized = sanitizeDownloadFilename(filename);
  const withoutExt = sanitized.replace(/\.csv$/i, '');
  const base = sanitizePartiesCsvSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function downloadPartiesCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = ensureCsvExtension(filename, 'parties-export');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let revokeScheduled = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.rel = 'noopener noreferrer';
    if (link.style && typeof link.style === 'object') {
      link.style.display = 'none';
    }
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      try {
        if (typeof link.remove === 'function') {
          link.remove();
        } else if (link.parentNode && typeof link.parentNode.removeChild === 'function') {
          link.parentNode.removeChild(link);
        }
      } catch {
        // Best-effort DOM cleanup so click errors are not masked.
      }
    }
    return true;
  } finally {
    try {
      if (typeof setTimeout === 'function') {
        setTimeout(() => revokeObjectUrlSafely(url), BLOB_REVOKE_DELAY_MS);
        revokeScheduled = true;
      }
    } catch {
      // Fall through to immediate revoke below.
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}
