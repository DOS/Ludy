// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted Keychain-chunked offline read cache for mobile Project Field Ops (issue #11749):
// Work Orders, Cash Advances (TK 141), and Warehouse Materials.
// Strictly scoped by (serverUrl, orgId, userId), sanitized for read-only offline viewing
// (never persists subcontractor bankInfo, vendor contacts/tax codes, magic URLs, or full scope blobs),
// with generation/epoch isolation, bounded LRU per-project retention, and complete wipe on org switch or sign-out.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.fieldOps.meta.v1';
const STAGE_KEY = 'ludy.teamwork.fieldOps.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.fieldOps.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.fieldOps.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 48;
export const MAX_FIELD_OPS_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_FIELD_OPS_PROJECTS = 4;
export const MAX_CACHED_WORK_ORDERS = 30;
export const MAX_CACHED_CASH_ADVANCES = 30;
export const MAX_CACHED_MATERIALS = 40;
const MAX_TEXT_LEN = 200;

export type CachedWorkOrderVendorKind = 'person' | 'company';
export type CachedFieldOpsCurrency = 'VND' | 'USD' | 'EUR';
export type CachedWorkOrderVatRate = 'KCT' | '0%' | '5%' | '8%' | '10%';
export type CachedWorkOrderStatus =
  | 'draft'
  | 'sent'
  | 'submitted'
  | 'revision_requested'
  | 'accepted'
  | 'cancelled';
export type CachedWorkOrderPayableStatus = 'none' | 'proposal_pending' | 'manual_recorded';
export type CachedCashAdvanceStatus = 'open' | 'partially_settled' | 'settled' | 'cancelled';
export type CachedCashAdvanceProposalStatus =
  | 'pending'
  | 'approved'
  | 'executed'
  | 'rejected'
  | 'failed'
  | 'cancelled'
  | 'expired';
export type CachedMaterialSourceKind = 'manual' | 'finance_stock';
export type CachedMaterialStatus = 'issued' | 'partially_returned' | 'fully_returned' | 'voided';

export interface CachedFieldOpsWorkOrder {
  id: string;
  projectId: string;
  vendorName: string;
  vendorKind: CachedWorkOrderVendorKind;
  title: string;
  agreedAmount: string;
  currency: CachedFieldOpsCurrency;
  vatRate: CachedWorkOrderVatRate;
  dueOn: string | null;
  status: CachedWorkOrderStatus;
  acceptedAmount: string | null;
  acceptedVatAmount: string | null;
  payableStatus: CachedWorkOrderPayableStatus;
  financeProposalId: string | null;
  latestRoundNo: number;
  latestClaimedAmount: string | null;
  pitReminderRequired: boolean;
  hasVendorParty: boolean;
  budgetLineId?: string | null;
  updatedAt: string;
}

export interface CachedFieldOpsWorkOrderSummary {
  totalCount: number;
  openCount: number;
  submittedCount: number;
  acceptedCount: number;
  agreedTotalByCurrency: Record<string, string>;
  acceptedTotalByCurrency: Record<string, string>;
}

export interface CachedFieldOpsCashAdvance {
  id: string;
  projectId: string;
  recipientName: string;
  advanceDate: string;
  dueDate: string | null;
  amount: string;
  settledExpenseAmount: string;
  returnedCashAmount: string;
  overspendReimbursedAmount: string;
  openRemainingAmount: string;
  currency: CachedFieldOpsCurrency;
  purpose: string;
  status: CachedCashAdvanceStatus;
  isOverdue: boolean;
  financeAdvanceId: string | null;
  financeAdvanceProposalId: string | null;
  financeAdvanceStatus: string | null;
  financeAdvanceCurrency: string | null;
  financeAdvanceProposalStatus: CachedCashAdvanceProposalStatus | null;
  settlementCount: number;
  unbridgedReceiptCount: number;
  unbridgedCashReturnCount: number;
  hasRecipientParty: boolean;
  canManage: boolean;
  budgetLineId?: string | null;
  updatedAt: string;
}

export interface CachedFieldOpsCashAdvanceSummary {
  totalAdvancedAmount: string;
  totalSettledExpenseAmount: string;
  totalReturnedCashAmount: string;
  totalOverspendAmount: string;
  openAdvanceAmount: string;
  openAdvanceCount: number;
  overdueOpenCount: number;
}

export interface CachedFieldOpsMaterial {
  id: string;
  projectId: string;
  sourceKind: CachedMaterialSourceKind;
  itemCode: string | null;
  itemName: string;
  unit: string;
  issuedOn: string;
  quantity: string;
  returnedQuantity: string;
  netQuantity: string;
  unitCost: string;
  unitCostProvisional: boolean;
  netCostAmount: string;
  currency: CachedFieldOpsCurrency;
  status: CachedMaterialStatus;
  returnCount: number;
  canManage: boolean;
  budgetLineId?: string | null;
  updatedAt: string;
}

export interface CachedFieldOpsMaterialSummary {
  totalIssuedCount: number;
  activeIssueCount: number;
  totalNetCostAmount: string;
  provisionalCount: number;
  hasProvisionalCost: boolean;
  manualCount: number;
  financeStockCount: number;
}

export interface CachedProjectFieldOpsSnapshot {
  projectId: string;
  projectName: string;
  projectCurrency: CachedFieldOpsCurrency;
  bookCurrency: string | null;
  savedAt: number;
  canManage: boolean;
  canWrite: boolean;
  canDirectStockWrite: boolean;
  financeEnabled: boolean;
  workOrders: CachedFieldOpsWorkOrder[];
  workOrdersTotal: number;
  workOrdersSummary: CachedFieldOpsWorkOrderSummary;
  workOrdersTruncated: boolean;
  cashAdvances: CachedFieldOpsCashAdvance[];
  cashAdvancesTotal: number;
  cashAdvancesSummary: CachedFieldOpsCashAdvanceSummary;
  cashAdvancesTruncated: boolean;
  materials: CachedFieldOpsMaterial[];
  materialsTotal: number;
  materialsSummary: CachedFieldOpsMaterialSummary;
  materialsTruncated: boolean;
}

export interface CachedTeamworkFieldOpsSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  projects: CachedProjectFieldOpsSnapshot[];
}

export interface TeamworkFieldOpsCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkFieldOpsCache {
  epoch(): number;
  load(scope: TeamworkFieldOpsCacheScope): Promise<CachedTeamworkFieldOpsSnapshot | null>;
  loadProject(
    scope: TeamworkFieldOpsCacheScope,
    projectId: string,
  ): Promise<CachedProjectFieldOpsSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedTeamworkFieldOpsSnapshot | null>;
  saveProject(
    scope: TeamworkFieldOpsCacheScope & { orgSlug: string },
    project: CachedProjectFieldOpsSnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkFieldOpsSnapshot | null>;
  removeProject(scope: TeamworkFieldOpsCacheScope, projectId: string): Promise<void>;
  clearScope(scope: TeamworkFieldOpsCacheScope): Promise<void>;
  clear(): Promise<void>;
}

const VALID_VENDOR_KINDS = new Set<string>(['person', 'company']);
const VALID_CURRENCIES = new Set<string>(['VND', 'USD', 'EUR']);
const VALID_VAT_RATES = new Set<string>(['KCT', '0%', '5%', '8%', '10%']);
const VALID_WO_STATUSES = new Set<string>([
  'draft',
  'sent',
  'submitted',
  'revision_requested',
  'accepted',
  'cancelled',
]);
const VALID_PAYABLE_STATUSES = new Set<string>(['none', 'proposal_pending', 'manual_recorded']);
const VALID_CA_STATUSES = new Set<string>(['open', 'partially_settled', 'settled', 'cancelled']);
const VALID_PROPOSAL_STATUSES = new Set<string>([
  'pending',
  'approved',
  'executed',
  'rejected',
  'failed',
  'cancelled',
  'expired',
]);
const VALID_MATERIAL_SOURCES = new Set<string>(['manual', 'finance_stock']);
const VALID_MATERIAL_STATUSES = new Set<string>([
  'issued',
  'partially_returned',
  'fully_returned',
  'voided',
]);
const DECIMAL_STRING_RE = /^-?\d{1,24}(?:\.\d{1,6})?$/;

const encoder = new TextEncoder();

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function truncateText(value: string | null | undefined, max: number): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}...`;
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function sanitizeDecimal(value: unknown, fallback = '0'): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return DECIMAL_STRING_RE.test(trimmed) ? trimmed : fallback;
}

function sanitizeNullableDecimal(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return DECIMAL_STRING_RE.test(trimmed) ? trimmed : null;
}

function sanitizeCurrency(value: unknown): CachedFieldOpsCurrency {
  return typeof value === 'string' && VALID_CURRENCIES.has(value)
    ? (value as CachedFieldOpsCurrency)
    : 'VND';
}

function sanitizeCurrencyMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const code = k.trim().toUpperCase();
    if (!VALID_CURRENCIES.has(code)) continue;
    const dec = sanitizeNullableDecimal(v);
    if (dec !== null) out[code] = dec;
  }
  return out;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      end = start + Math.max(1, Math.floor((end - start) * 0.75));
    }
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

interface FieldOpsCacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface FieldOpsCacheStage {
  v: number;
  gen: number;
  chunks: number;
  prevGen?: number;
  prevChunks?: number;
}

interface VerifiedOrgRecord {
  v: number;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  orgId: string;
}

function isCacheMeta(raw: unknown): raw is FieldOpsCacheMeta {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Record<string, unknown>;
  return (
    m.v === CACHE_VERSION &&
    typeof m.gen === 'number' &&
    Number.isInteger(m.gen) &&
    m.gen >= 1 &&
    isNonEmptyString(m.serverUrl) &&
    isNonEmptyString(m.orgId) &&
    isNonEmptyString(m.orgSlug) &&
    isNonEmptyString(m.userId) &&
    typeof m.savedAt === 'number' &&
    Number.isFinite(m.savedAt) &&
    typeof m.chunks === 'number' &&
    Number.isInteger(m.chunks) &&
    m.chunks >= 1 &&
    m.chunks <= MAX_CHUNKS
  );
}

function isCacheStage(raw: unknown): raw is FieldOpsCacheStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  const prevValid =
    s.prevGen === undefined ||
    (typeof s.prevGen === 'number' &&
      Number.isInteger(s.prevGen) &&
      s.prevGen >= 1 &&
      typeof s.prevChunks === 'number' &&
      Number.isInteger(s.prevChunks) &&
      s.prevChunks >= 1 &&
      s.prevChunks <= MAX_CHUNKS);
  return (
    s.v === CACHE_VERSION &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    typeof s.chunks === 'number' &&
    Number.isInteger(s.chunks) &&
    s.chunks >= 1 &&
    s.chunks <= MAX_CHUNKS &&
    prevValid
  );
}

function isVerifiedOrgRecord(raw: unknown): raw is VerifiedOrgRecord {
  if (!raw || typeof raw !== 'object') return false;
  const v = raw as Record<string, unknown>;
  return (
    v.v === CACHE_VERSION &&
    isNonEmptyString(v.serverUrl) &&
    isNonEmptyString(v.orgSlug) &&
    isNonEmptyString(v.userId) &&
    isNonEmptyString(v.orgId)
  );
}

function sanitizeWorkOrder(raw: unknown): CachedFieldOpsWorkOrder | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.title) ||
    !isNonEmptyString(item.vendorName) ||
    typeof item.status !== 'string' ||
    !VALID_WO_STATUSES.has(item.status)
  ) {
    return null;
  }
  const vendorKind: CachedWorkOrderVendorKind =
    typeof item.vendorKind === 'string' && VALID_VENDOR_KINDS.has(item.vendorKind)
      ? (item.vendorKind as CachedWorkOrderVendorKind)
      : 'person';
  const vatRate: CachedWorkOrderVatRate =
    typeof item.vatRate === 'string' && VALID_VAT_RATES.has(item.vatRate)
      ? (item.vatRate as CachedWorkOrderVatRate)
      : 'KCT';
  const payableStatus: CachedWorkOrderPayableStatus =
    typeof item.payableStatus === 'string' && VALID_PAYABLE_STATUSES.has(item.payableStatus)
      ? (item.payableStatus as CachedWorkOrderPayableStatus)
      : 'none';
  return {
    id: item.id.trim().slice(0, 128),
    projectId: item.projectId.trim().slice(0, 128),
    vendorName: truncateText(item.vendorName, 120),
    vendorKind,
    title: truncateText(item.title, MAX_TEXT_LEN),
    agreedAmount: sanitizeDecimal(item.agreedAmount),
    currency: sanitizeCurrency(item.currency),
    vatRate,
    dueOn: isNonEmptyString(item.dueOn) ? item.dueOn.trim().slice(0, 16) : null,
    status: item.status as CachedWorkOrderStatus,
    acceptedAmount: sanitizeNullableDecimal(item.acceptedAmount),
    acceptedVatAmount: sanitizeNullableDecimal(item.acceptedVatAmount),
    payableStatus,
    financeProposalId: isNonEmptyString(item.financeProposalId)
      ? item.financeProposalId.trim().slice(0, 128)
      : null,
    latestRoundNo: nonNegInt(item.latestRoundNo),
    latestClaimedAmount: sanitizeNullableDecimal(item.latestClaimedAmount),
    pitReminderRequired: item.pitReminderRequired === true,
    hasVendorParty: item.hasVendorParty === true,
    budgetLineId: isNonEmptyString(item.budgetLineId)
      ? item.budgetLineId.trim().slice(0, 128)
      : null,
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim().slice(0, 40) : '',
  };
}

function sanitizeWorkOrderSummary(raw: unknown): CachedFieldOpsWorkOrderSummary {
  if (!raw || typeof raw !== 'object') {
    return {
      totalCount: 0,
      openCount: 0,
      submittedCount: 0,
      acceptedCount: 0,
      agreedTotalByCurrency: {},
      acceptedTotalByCurrency: {},
    };
  }
  const s = raw as Record<string, unknown>;
  return {
    totalCount: nonNegInt(s.totalCount),
    openCount: nonNegInt(s.openCount),
    submittedCount: nonNegInt(s.submittedCount),
    acceptedCount: nonNegInt(s.acceptedCount),
    agreedTotalByCurrency: sanitizeCurrencyMap(s.agreedTotalByCurrency),
    acceptedTotalByCurrency: sanitizeCurrencyMap(s.acceptedTotalByCurrency),
  };
}

function sanitizeCashAdvance(raw: unknown): CachedFieldOpsCashAdvance | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.recipientName) ||
    !isNonEmptyString(item.purpose) ||
    typeof item.status !== 'string' ||
    !VALID_CA_STATUSES.has(item.status)
  ) {
    return null;
  }
  const proposalStatus: CachedCashAdvanceProposalStatus | null =
    typeof item.financeAdvanceProposalStatus === 'string' &&
    VALID_PROPOSAL_STATUSES.has(item.financeAdvanceProposalStatus)
      ? (item.financeAdvanceProposalStatus as CachedCashAdvanceProposalStatus)
      : null;
  return {
    id: item.id.trim().slice(0, 128),
    projectId: item.projectId.trim().slice(0, 128),
    recipientName: truncateText(item.recipientName, 120),
    advanceDate: isNonEmptyString(item.advanceDate) ? item.advanceDate.trim().slice(0, 16) : '',
    dueDate: isNonEmptyString(item.dueDate) ? item.dueDate.trim().slice(0, 16) : null,
    amount: sanitizeDecimal(item.amount),
    settledExpenseAmount: sanitizeDecimal(item.settledExpenseAmount),
    returnedCashAmount: sanitizeDecimal(item.returnedCashAmount),
    overspendReimbursedAmount: sanitizeDecimal(item.overspendReimbursedAmount),
    openRemainingAmount: sanitizeDecimal(item.openRemainingAmount),
    currency: sanitizeCurrency(item.currency),
    purpose: truncateText(item.purpose, MAX_TEXT_LEN),
    status: item.status as CachedCashAdvanceStatus,
    isOverdue: item.isOverdue === true,
    financeAdvanceId: isNonEmptyString(item.financeAdvanceId)
      ? item.financeAdvanceId.trim().slice(0, 128)
      : null,
    financeAdvanceProposalId: isNonEmptyString(item.financeAdvanceProposalId)
      ? item.financeAdvanceProposalId.trim().slice(0, 128)
      : null,
    financeAdvanceStatus: isNonEmptyString(item.financeAdvanceStatus)
      ? item.financeAdvanceStatus.trim().slice(0, 40)
      : null,
    financeAdvanceCurrency: isNonEmptyString(item.financeAdvanceCurrency)
      ? item.financeAdvanceCurrency.trim().toUpperCase().slice(0, 8)
      : null,
    financeAdvanceProposalStatus: proposalStatus,
    settlementCount: nonNegInt(item.settlementCount),
    unbridgedReceiptCount: nonNegInt(item.unbridgedReceiptCount),
    unbridgedCashReturnCount: nonNegInt(item.unbridgedCashReturnCount),
    hasRecipientParty: item.hasRecipientParty === true,
    canManage: item.canManage === true,
    budgetLineId: isNonEmptyString(item.budgetLineId)
      ? item.budgetLineId.trim().slice(0, 128)
      : null,
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim().slice(0, 40) : '',
  };
}

function sanitizeCashAdvanceSummary(raw: unknown): CachedFieldOpsCashAdvanceSummary {
  if (!raw || typeof raw !== 'object') {
    return {
      totalAdvancedAmount: '0',
      totalSettledExpenseAmount: '0',
      totalReturnedCashAmount: '0',
      totalOverspendAmount: '0',
      openAdvanceAmount: '0',
      openAdvanceCount: 0,
      overdueOpenCount: 0,
    };
  }
  const s = raw as Record<string, unknown>;
  return {
    totalAdvancedAmount: sanitizeDecimal(s.totalAdvancedAmount),
    totalSettledExpenseAmount: sanitizeDecimal(s.totalSettledExpenseAmount),
    totalReturnedCashAmount: sanitizeDecimal(s.totalReturnedCashAmount),
    totalOverspendAmount: sanitizeDecimal(s.totalOverspendAmount),
    openAdvanceAmount: sanitizeDecimal(s.openAdvanceAmount),
    openAdvanceCount: nonNegInt(s.openAdvanceCount),
    overdueOpenCount: nonNegInt(s.overdueOpenCount),
  };
}

function sanitizeMaterial(raw: unknown): CachedFieldOpsMaterial | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.itemName) ||
    !isNonEmptyString(item.unit) ||
    typeof item.status !== 'string' ||
    !VALID_MATERIAL_STATUSES.has(item.status)
  ) {
    return null;
  }
  const sourceKind: CachedMaterialSourceKind =
    typeof item.sourceKind === 'string' && VALID_MATERIAL_SOURCES.has(item.sourceKind)
      ? (item.sourceKind as CachedMaterialSourceKind)
      : 'manual';
  return {
    id: item.id.trim().slice(0, 128),
    projectId: item.projectId.trim().slice(0, 128),
    sourceKind,
    itemCode: isNonEmptyString(item.itemCode) ? truncateText(item.itemCode, 64) : null,
    itemName: truncateText(item.itemName, MAX_TEXT_LEN),
    unit: truncateText(item.unit, 40),
    issuedOn: isNonEmptyString(item.issuedOn) ? item.issuedOn.trim().slice(0, 16) : '',
    quantity: sanitizeDecimal(item.quantity),
    returnedQuantity: sanitizeDecimal(item.returnedQuantity),
    netQuantity: sanitizeDecimal(item.netQuantity),
    unitCost: sanitizeDecimal(item.unitCost),
    unitCostProvisional: item.unitCostProvisional === true,
    netCostAmount: sanitizeDecimal(item.netCostAmount),
    currency: sanitizeCurrency(item.currency),
    status: item.status as CachedMaterialStatus,
    returnCount: nonNegInt(item.returnCount),
    canManage: item.canManage === true,
    budgetLineId: isNonEmptyString(item.budgetLineId)
      ? item.budgetLineId.trim().slice(0, 128)
      : null,
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim().slice(0, 40) : '',
  };
}

function sanitizeMaterialSummary(raw: unknown): CachedFieldOpsMaterialSummary {
  if (!raw || typeof raw !== 'object') {
    return {
      totalIssuedCount: 0,
      activeIssueCount: 0,
      totalNetCostAmount: '0',
      provisionalCount: 0,
      hasProvisionalCost: false,
      manualCount: 0,
      financeStockCount: 0,
    };
  }
  const s = raw as Record<string, unknown>;
  return {
    totalIssuedCount: nonNegInt(s.totalIssuedCount),
    activeIssueCount: nonNegInt(s.activeIssueCount),
    totalNetCostAmount: sanitizeDecimal(s.totalNetCostAmount),
    provisionalCount: nonNegInt(s.provisionalCount),
    hasProvisionalCost: s.hasProvisionalCost === true,
    manualCount: nonNegInt(s.manualCount),
    financeStockCount: nonNegInt(s.financeStockCount),
  };
}

export function sanitizeProjectFieldOpsSnapshot(
  raw: unknown,
): CachedProjectFieldOpsSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (!isNonEmptyString(p.projectId) || !isNonEmptyString(p.projectName)) {
    return null;
  }
  const rawWos = Array.isArray(p.workOrders) ? p.workOrders : [];
  const workOrders = rawWos
    .slice(0, MAX_CACHED_WORK_ORDERS)
    .map((item) => sanitizeWorkOrder(item))
    .filter((item): item is CachedFieldOpsWorkOrder => item !== null);
  const clippedWos = rawWos.length > MAX_CACHED_WORK_ORDERS;

  const rawCas = Array.isArray(p.cashAdvances) ? p.cashAdvances : [];
  const cashAdvances = rawCas
    .slice(0, MAX_CACHED_CASH_ADVANCES)
    .map((item) => sanitizeCashAdvance(item))
    .filter((item): item is CachedFieldOpsCashAdvance => item !== null);
  const clippedCas = rawCas.length > MAX_CACHED_CASH_ADVANCES;

  const rawMats = Array.isArray(p.materials) ? p.materials : [];
  const materials = rawMats
    .slice(0, MAX_CACHED_MATERIALS)
    .map((item) => sanitizeMaterial(item))
    .filter((item): item is CachedFieldOpsMaterial => item !== null);
  const clippedMats = rawMats.length > MAX_CACHED_MATERIALS;

  return {
    projectId: p.projectId.trim().slice(0, 128),
    projectName: truncateText(p.projectName, MAX_TEXT_LEN),
    projectCurrency: sanitizeCurrency(p.projectCurrency),
    bookCurrency: isNonEmptyString(p.bookCurrency)
      ? p.bookCurrency.trim().toUpperCase().slice(0, 8)
      : null,
    savedAt: typeof p.savedAt === 'number' && Number.isFinite(p.savedAt) ? p.savedAt : Date.now(),
    canManage: p.canManage === true,
    canWrite: p.canWrite === true,
    canDirectStockWrite: p.canDirectStockWrite === true,
    financeEnabled: p.financeEnabled === true,
    workOrders,
    workOrdersTotal: Math.max(workOrders.length, nonNegInt(p.workOrdersTotal)),
    workOrdersSummary: sanitizeWorkOrderSummary(p.workOrdersSummary),
    workOrdersTruncated: p.workOrdersTruncated === true || clippedWos,
    cashAdvances,
    cashAdvancesTotal: Math.max(cashAdvances.length, nonNegInt(p.cashAdvancesTotal)),
    cashAdvancesSummary: sanitizeCashAdvanceSummary(p.cashAdvancesSummary),
    cashAdvancesTruncated: p.cashAdvancesTruncated === true || clippedCas,
    materials,
    materialsTotal: Math.max(materials.length, nonNegInt(p.materialsTotal)),
    materialsSummary: sanitizeMaterialSummary(p.materialsSummary),
    materialsTruncated: p.materialsTruncated === true || clippedMats,
  };
}

function sanitizeProjectsLru(rawProjects: readonly unknown[]): CachedProjectFieldOpsSnapshot[] {
  const seen = new Set<string>();
  const sanitized: CachedProjectFieldOpsSnapshot[] = [];
  for (const raw of rawProjects) {
    const proj = sanitizeProjectFieldOpsSnapshot(raw);
    if (!proj || seen.has(proj.projectId)) continue;
    seen.add(proj.projectId);
    sanitized.push(proj);
  }
  sanitized.sort((a, b) => b.savedAt - a.savedAt);
  return sanitized.slice(0, MAX_CACHED_FIELD_OPS_PROJECTS);
}

function sanitizeSnapshot(
  snapshot: Omit<CachedTeamworkFieldOpsSnapshot, 'v'>,
): CachedTeamworkFieldOpsSnapshot {
  return {
    v: CACHE_VERSION,
    serverUrl: snapshot.serverUrl.trim(),
    orgId: snapshot.orgId.trim(),
    orgSlug: snapshot.orgSlug.trim(),
    userId: snapshot.userId.trim(),
    savedAt: Number.isFinite(snapshot.savedAt) ? snapshot.savedAt : Date.now(),
    projects: sanitizeProjectsLru(snapshot.projects),
  };
}

function parseSnapshotBody(raw: unknown): CachedTeamworkFieldOpsSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (
    s.v !== CACHE_VERSION ||
    !isNonEmptyString(s.serverUrl) ||
    !isNonEmptyString(s.orgId) ||
    !isNonEmptyString(s.orgSlug) ||
    !isNonEmptyString(s.userId) ||
    typeof s.savedAt !== 'number' ||
    !Number.isFinite(s.savedAt) ||
    !Array.isArray(s.projects)
  ) {
    return null;
  }
  return sanitizeSnapshot({
    serverUrl: s.serverUrl,
    orgId: s.orgId,
    orgSlug: s.orgSlug,
    userId: s.userId,
    savedAt: s.savedAt,
    projects: s.projects as CachedProjectFieldOpsSnapshot[],
  });
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function trimProjectPayload(
  project: CachedProjectFieldOpsSnapshot,
): CachedProjectFieldOpsSnapshot {
  const nextWos =
    project.workOrders.length > 5
      ? project.workOrders.slice(0, Math.floor(project.workOrders.length * 0.7))
      : project.workOrders;
  const nextCas =
    project.cashAdvances.length > 5
      ? project.cashAdvances.slice(0, Math.floor(project.cashAdvances.length * 0.7))
      : project.cashAdvances;
  const nextMats =
    project.materials.length > 5
      ? project.materials.slice(0, Math.floor(project.materials.length * 0.7))
      : project.materials;
  return {
    ...project,
    workOrders: nextWos,
    workOrdersTruncated: project.workOrdersTruncated || nextWos.length < project.workOrders.length,
    cashAdvances: nextCas,
    cashAdvancesTruncated:
      project.cashAdvancesTruncated || nextCas.length < project.cashAdvances.length,
    materials: nextMats,
    materialsTruncated: project.materialsTruncated || nextMats.length < project.materials.length,
  };
}

function fitChunksBudget(snapshot: CachedTeamworkFieldOpsSnapshot): {
  fitted: CachedTeamworkFieldOpsSnapshot;
  chunks: string[];
} | null {
  let candidate: CachedTeamworkFieldOpsSnapshot = snapshot;
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_FIELD_OPS_CACHE_CHUNK_BYTES);
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  // Evict oldest projects (LRU) first so the active project stays intact.
  while (candidate.projects.length > 1 && chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      projects: candidate.projects.slice(0, candidate.projects.length - 1),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_FIELD_OPS_CACHE_CHUNK_BYTES);
  }
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  // Trim list tails on the active project if a single project exceeds storage limits.
  let trimAttempts = 0;
  while (candidate.projects.length === 1 && chunks.length > MAX_CHUNKS && trimAttempts < 6) {
    const active = candidate.projects[0];
    if (!active) break;
    const trimmed = trimProjectPayload(active);
    if (
      trimmed.workOrders.length === active.workOrders.length &&
      trimmed.cashAdvances.length === active.cashAdvances.length &&
      trimmed.materials.length === active.materials.length
    ) {
      break;
    }
    candidate = { ...candidate, projects: [trimmed] };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_FIELD_OPS_CACHE_CHUNK_BYTES);
    trimAttempts += 1;
  }

  return chunks.length <= MAX_CHUNKS ? { fitted: candidate, chunks } : null;
}

export function createTeamworkFieldOpsCache(store: KeyValue): TeamworkFieldOpsCache {
  let opChain: Promise<void> = Promise.resolve();
  let clearEpoch = 0;
  let highestGen = 0;

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function readMeta(): Promise<FieldOpsCacheMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<FieldOpsCacheStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheStage(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readVerifiedOrg(): Promise<VerifiedOrgRecord | null> {
    const raw = await store.get(VERIFIED_ORG_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isVerifiedOrgRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function removeChunks(gen: number, count: number): Promise<boolean> {
    const bounded = Math.min(Math.max(0, count), MAX_CHUNKS);
    const removals: Promise<void>[] = [];
    for (let i = 0; i < bounded; i += 1) {
      removals.push(store.remove(chunkKey(gen, i)));
    }
    const results = await Promise.allSettled(removals);
    return results.every((r) => r.status === 'fulfilled');
  }

  async function clearUnlocked(): Promise<void> {
    let meta: FieldOpsCacheMeta | null = null;
    let stage: FieldOpsCacheStage | null = null;
    try {
      meta = await readMeta();
    } catch {
      meta = null;
    }
    try {
      stage = await readStage();
    } catch {
      stage = null;
    }
    const gens = new Map<number, number>();
    if (meta) gens.set(meta.gen, Math.max(gens.get(meta.gen) ?? 0, meta.chunks));
    if (stage) {
      gens.set(stage.gen, Math.max(gens.get(stage.gen) ?? 0, stage.chunks));
      if (stage.prevGen !== undefined && stage.prevChunks !== undefined) {
        gens.set(stage.prevGen, Math.max(gens.get(stage.prevGen) ?? 0, stage.prevChunks));
      }
    }
    if (gens.size === 0 && highestGen > 0) {
      gens.set(highestGen, MAX_CHUNKS);
    }
    await Promise.allSettled([
      store.remove(META_KEY),
      store.remove(STAGE_KEY),
      store.remove(VERIFIED_ORG_KEY),
      ...[...gens.entries()].map(([gen, count]) => removeChunks(gen, count)),
    ]);
  }

  async function loadUnlocked(
    scope: TeamworkFieldOpsCacheScope,
  ): Promise<CachedTeamworkFieldOpsSnapshot | null> {
    const serverUrl = scope.serverUrl.trim();
    const orgId = scope.orgId.trim();
    const userId = scope.userId.trim();
    if (!serverUrl || !orgId || !userId) return null;

    const meta = await readMeta();
    if (!meta) return null;
    if (meta.serverUrl !== serverUrl || meta.orgId !== orgId || meta.userId !== userId) {
      return null;
    }
    highestGen = Math.max(highestGen, meta.gen);

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) return null;
      parts.push(part);
    }
    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      const snapshot = parseSnapshotBody(parsed);
      if (!snapshot) return null;
      if (
        snapshot.serverUrl !== serverUrl ||
        snapshot.orgId !== orgId ||
        snapshot.userId !== userId
      ) {
        return null;
      }
      return snapshot;
    } catch {
      return null;
    }
  }

  async function saveUnlocked(
    snapshot: Omit<CachedTeamworkFieldOpsSnapshot, 'v'>,
    expectedEpoch?: number,
  ): Promise<CachedTeamworkFieldOpsSnapshot | null> {
    if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return null;

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen =
      (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0, staged?.prevGen ?? 0) %
        1_000_000) +
      1;
    highestGen = nextGen;

    const sanitized = sanitizeSnapshot(snapshot);
    const budgetResult = fitChunksBudget(sanitized);
    if (!budgetResult) return null;
    const { fitted, chunks } = budgetResult;

    if (staged) {
      if (staged.gen !== previous?.gen) {
        await removeChunks(staged.gen, staged.chunks);
      }
      if (
        staged.prevGen !== undefined &&
        staged.prevChunks !== undefined &&
        staged.prevGen !== previous?.gen
      ) {
        await removeChunks(staged.prevGen, staged.prevChunks);
      }
    }

    // Persist BOTH nextGen and retiring previous.gen in STAGE_KEY BEFORE committing META_KEY
    // so a crash at any point leaves both generations discoverable for cleanup on clear() or next save.
    const nextStage: FieldOpsCacheStage = {
      v: CACHE_VERSION,
      gen: nextGen,
      chunks: chunks.length,
      ...(previous && previous.gen !== nextGen
        ? { prevGen: previous.gen, prevChunks: previous.chunks }
        : {}),
    };
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
      await removeChunks(nextGen, chunks.length);
      if (previous && previous.gen !== nextGen) {
        await store.set(
          STAGE_KEY,
          JSON.stringify({ v: CACHE_VERSION, gen: previous.gen, chunks: previous.chunks }),
        );
      } else {
        await store.remove(STAGE_KEY);
      }
      return null;
    }

    const meta: FieldOpsCacheMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      serverUrl: fitted.serverUrl,
      orgId: fitted.orgId,
      orgSlug: fitted.orgSlug,
      userId: fitted.userId,
      savedAt: fitted.savedAt,
      chunks: chunks.length,
    };
    const verified: VerifiedOrgRecord = {
      v: CACHE_VERSION,
      serverUrl: fitted.serverUrl,
      orgSlug: fitted.orgSlug,
      userId: fitted.userId,
      orgId: fitted.orgId,
    };
    await store.set(META_KEY, JSON.stringify(meta));
    await store.set(VERIFIED_ORG_KEY, JSON.stringify(verified));

    if (previous && previous.gen !== nextGen) {
      const allRemoved = await removeChunks(previous.gen, previous.chunks);
      if (allRemoved) {
        await store.remove(STAGE_KEY);
      }
    } else {
      await store.remove(STAGE_KEY);
    }
    return fitted;
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
    },

    loadProject(scope, projectId) {
      if (!isNonEmptyString(projectId)) return Promise.resolve(null);
      const targetId = projectId.trim();
      return serialize(async () => {
        const snapshot = await loadUnlocked(scope);
        if (!snapshot) return null;
        return snapshot.projects.find((p) => p.projectId === targetId) ?? null;
      });
    },

    loadByVerifiedSlug(serverUrl, orgSlug, userId) {
      if (!isNonEmptyString(serverUrl) || !isNonEmptyString(orgSlug) || !isNonEmptyString(userId)) {
        return Promise.resolve(null);
      }
      return serialize(async () => {
        const verified = await readVerifiedOrg();
        if (
          !verified ||
          verified.serverUrl !== serverUrl.trim() ||
          verified.orgSlug !== orgSlug.trim() ||
          verified.userId !== userId.trim()
        ) {
          return null;
        }
        return loadUnlocked({
          serverUrl: verified.serverUrl,
          orgId: verified.orgId,
          userId: verified.userId,
        });
      });
    },

    saveProject(scope, project, options) {
      const expectedEpoch = options?.expectedEpoch;
      if (
        !isNonEmptyString(scope.serverUrl) ||
        !isNonEmptyString(scope.orgId) ||
        !isNonEmptyString(scope.orgSlug) ||
        !isNonEmptyString(scope.userId)
      ) {
        return Promise.resolve(null);
      }
      if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
        return Promise.resolve(null);
      }
      return serialize(async () => {
        if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return null;
        const cleanProject = sanitizeProjectFieldOpsSnapshot(project);
        if (!cleanProject) return null;
        const existing = await loadUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          userId: scope.userId,
        });
        const mergedProjects = [
          cleanProject,
          ...(existing?.projects ?? []).filter((p) => p.projectId !== cleanProject.projectId),
        ].slice(0, MAX_CACHED_FIELD_OPS_PROJECTS);
        const nextSnapshot: Omit<CachedTeamworkFieldOpsSnapshot, 'v'> = {
          serverUrl: scope.serverUrl.trim(),
          orgId: scope.orgId.trim(),
          orgSlug: scope.orgSlug.trim(),
          userId: scope.userId.trim(),
          savedAt: Math.max(existing?.savedAt ?? 0, cleanProject.savedAt),
          projects: mergedProjects,
        };
        return saveUnlocked(nextSnapshot, expectedEpoch);
      });
    },

    removeProject(scope, projectId) {
      if (
        !isNonEmptyString(scope.serverUrl) ||
        !isNonEmptyString(scope.orgId) ||
        !isNonEmptyString(scope.userId) ||
        !isNonEmptyString(projectId)
      ) {
        return Promise.resolve();
      }
      const trimmedProjectId = projectId.trim();
      return serialize(async () => {
        const existing = await loadUnlocked(scope);
        if (!existing) return;
        const remaining = existing.projects.filter((p) => p.projectId !== trimmedProjectId);
        if (remaining.length === existing.projects.length) return;
        const { v: _version, ...withoutVersion } = existing;
        await saveUnlocked({
          ...withoutVersion,
          projects: remaining,
        });
      });
    },

    clearScope(scope) {
      return serialize(async () => {
        const serverUrl = scope.serverUrl.trim();
        const orgId = scope.orgId.trim();
        const userId = scope.userId.trim();
        const meta = await readMeta();
        const verified = await readVerifiedOrg();
        const metaMatches =
          meta !== null &&
          meta.serverUrl === serverUrl &&
          meta.orgId === orgId &&
          meta.userId === userId;
        const verifiedMatches =
          verified !== null &&
          verified.serverUrl === serverUrl &&
          verified.orgId === orgId &&
          verified.userId === userId;
        if (metaMatches || verifiedMatches) {
          clearEpoch += 1;
          await clearUnlocked();
        }
      });
    },

    clear() {
      clearEpoch += 1;
      return serialize(() => clearUnlocked());
    },
  };
}

export interface SessionLifecycleSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching org/user/server immediately wipes
 * the encrypted Field Ops cache without relying solely on React component mount order.
 */
export function bindFieldOpsCacheSessionWipe(
  sessionSource: SessionLifecycleSource,
  cache: Pick<TeamworkFieldOpsCache, 'clear'>,
  onClear?: () => void,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null = initial.status === 'active' ? initial.orgSlug : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    onClear?.();
    void cache.clear().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = sessionSource.state();
    if (nextState.status === 'signed-out') {
      prevServerUrl = null;
      prevOrgSlug = null;
      prevUserId = null;
      if (lastStatus !== 'signed-out') {
        triggerClear();
      }
      lastStatus = nextState.status;
      return;
    }

    if (nextState.status === 'active') {
      const nextServerUrl = nextState.serverUrl;
      const nextOrgSlug = nextState.orgSlug;
      const nextUserId = sessionSource.boundUserId();

      // Only wipe when a previously known non-null server, orgSlug, or userId changes to a different value.
      // Initial null -> bound transitions (e.g., silent session.bindUser() before lock -> offline unlock) preserve the cache.
      const serverChanged = prevServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug !== null && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerClear();
        prevServerUrl = nextServerUrl;
        prevOrgSlug = nextOrgSlug;
        prevUserId = nextUserId;
      } else {
        if (nextServerUrl) prevServerUrl = nextServerUrl;
        if (nextOrgSlug !== null) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}
