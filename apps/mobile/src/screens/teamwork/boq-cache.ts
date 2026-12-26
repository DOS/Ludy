// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted Keychain-chunked offline read cache for Mobile Project BOQ Budget Lines & Variance
// (issue #12053, Wave 38B Slice 2). Strictly scoped by (serverUrl, orgId, userId), sanitized for
// read-only offline viewing with generation/epoch isolation, bounded LRU per-project retention,
// and complete wipe on 401/403, org switch, or sign-out.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.boq.meta.v1';
const STAGE_KEY = 'ludy.teamwork.boq.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.boq.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.boq.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 48;
const MAX_BOQ_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_BOQ_PROJECTS = 4;
export const MAX_CACHED_BOQ_LINES = 80;
const MAX_TEXT_LEN = 200;

export type CachedBoqCurrency = 'VND' | 'USD' | 'EUR';
export type CachedBoqCategory =
  | 'materials'
  | 'subcontractor'
  | 'labor'
  | 'equipment'
  | 'travel'
  | 'software'
  | 'overhead'
  | 'other';
export type CachedBoqStatus = 'active' | 'locked' | 'archived';
export type CachedBoqVarianceStatus = 'healthy' | 'warning' | 'over_budget' | 'no_budget';
type CachedBoqSourceKind =
  | 'manual'
  | 'crm_quote'
  | 'change_order'
  | 'csv_import'
  | 'template';

export interface CachedBoqLine {
  id: string;
  projectId: string;
  code: string;
  name: string;
  category: CachedBoqCategory;
  unit: string | null;
  plannedQuantity: string | null;
  plannedUnitRate: string | null;
  plannedAmount: string;
  revisedAmount: string;
  currency: CachedBoqCurrency;
  changeOrderId: string | null;
  sourceKind: CachedBoqSourceKind;
  alertThresholdPct: number;
  status: CachedBoqStatus;
  sortOrder: number;
  note: string | null;
  actualExpenseAmount: string;
  actualMaterialAmount: string;
  actualAmount: string;
  committedWorkOrderAmount: string;
  committedAdvanceAmount: string;
  committedAmount: string;
  totalExposureAmount: string;
  remainingAmount: string;
  varianceAmount: string;
  actualUtilizationPct: string | null;
  exposureUtilizationPct: string | null;
  varianceStatus: CachedBoqVarianceStatus;
  expenseCount: number;
  materialIssueCount: number;
  openWorkOrderCount: number;
  openAdvanceCount: number;
  updatedAt: string;
}

interface CachedBoqUnallocatedBucket {
  laborCostAmount: string;
  actualExpenseAmount: string;
  actualMaterialAmount: string;
  actualAmount: string;
  committedWorkOrderAmount: string;
  committedAdvanceAmount: string;
  committedAmount: string;
  totalExposureAmount: string;
  expenseCount: number;
  materialIssueCount: number;
  openWorkOrderCount: number;
  openAdvanceCount: number;
}

interface CachedBoqTotals {
  plannedTotal: string;
  revisedTotal: string;
  laborCostTotal: string;
  actualExpenseTotal: string;
  actualMaterialTotal: string;
  actualTotal: string;
  committedWorkOrderTotal: string;
  committedAdvanceTotal: string;
  committedTotal: string;
  totalExposureTotal: string;
  remainingTotal: string;
  varianceTotal: string;
  activeLineCount: number;
  lockedLineCount: number;
  overBudgetLineCount: number;
  warningLineCount: number;
  projectBudgetAmount: string | null;
  budgetAllocationDelta: string | null;
}

export interface CachedProjectBoqSnapshot {
  projectId: string;
  projectName: string;
  projectCurrency: CachedBoqCurrency;
  savedAt: number;
  canManage: boolean;
  canWrite: boolean;
  lines: CachedBoqLine[];
  linesTotal: number;
  linesTruncated: boolean;
  unallocated: CachedBoqUnallocatedBucket;
  totals: CachedBoqTotals;
}

interface CachedTeamworkBoqSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  projects: CachedProjectBoqSnapshot[];
}

interface TeamworkBoqCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkBoqCache {
  epoch(): number;
  load(scope: TeamworkBoqCacheScope): Promise<CachedTeamworkBoqSnapshot | null>;
  loadProject(
    scope: TeamworkBoqCacheScope,
    projectId: string,
  ): Promise<CachedProjectBoqSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedTeamworkBoqSnapshot | null>;
  saveProject(
    scope: TeamworkBoqCacheScope & { orgSlug: string },
    project: CachedProjectBoqSnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkBoqSnapshot | null>;
  removeProject(scope: TeamworkBoqCacheScope, projectId: string): Promise<void>;
  clearScope(scope: TeamworkBoqCacheScope): Promise<void>;
  clear(): Promise<void>;
}

const VALID_CURRENCIES = new Set<string>(['VND', 'USD', 'EUR']);
const VALID_CATEGORIES = new Set<string>([
  'materials',
  'subcontractor',
  'labor',
  'equipment',
  'travel',
  'software',
  'overhead',
  'other',
]);
const VALID_STATUSES = new Set<string>(['active', 'locked', 'archived']);
const VALID_VARIANCE_STATUSES = new Set<string>([
  'healthy',
  'warning',
  'over_budget',
  'no_budget',
]);
const VALID_SOURCE_KINDS = new Set<string>([
  'manual',
  'crm_quote',
  'change_order',
  'csv_import',
  'template',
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

function clampThresholdPct(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 200) {
    return value;
  }
  return 80;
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

function sanitizeCurrency(value: unknown): CachedBoqCurrency {
  return typeof value === 'string' && VALID_CURRENCIES.has(value)
    ? (value as CachedBoqCurrency)
    : 'VND';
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

interface BoqCacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface BoqCacheStage {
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

function isCacheMeta(raw: unknown): raw is BoqCacheMeta {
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

function isCacheStage(raw: unknown): raw is BoqCacheStage {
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

function sanitizeBoqLine(raw: unknown): CachedBoqLine | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.code) ||
    !isNonEmptyString(item.name)
  ) {
    return null;
  }
  const category: CachedBoqCategory =
    typeof item.category === 'string' && VALID_CATEGORIES.has(item.category)
      ? (item.category as CachedBoqCategory)
      : 'other';
  const status: CachedBoqStatus =
    typeof item.status === 'string' && VALID_STATUSES.has(item.status)
      ? (item.status as CachedBoqStatus)
      : 'active';
  const varianceStatus: CachedBoqVarianceStatus =
    typeof item.varianceStatus === 'string' && VALID_VARIANCE_STATUSES.has(item.varianceStatus)
      ? (item.varianceStatus as CachedBoqVarianceStatus)
      : 'no_budget';
  const sourceKind: CachedBoqSourceKind =
    typeof item.sourceKind === 'string' && VALID_SOURCE_KINDS.has(item.sourceKind)
      ? (item.sourceKind as CachedBoqSourceKind)
      : 'manual';

  return {
    id: item.id.trim().slice(0, 128),
    projectId: item.projectId.trim().slice(0, 128),
    code: truncateText(item.code, 32),
    name: truncateText(item.name, MAX_TEXT_LEN),
    category,
    unit: isNonEmptyString(item.unit) ? truncateText(item.unit, 40) : null,
    plannedQuantity: sanitizeNullableDecimal(item.plannedQuantity),
    plannedUnitRate: sanitizeNullableDecimal(item.plannedUnitRate),
    plannedAmount: sanitizeDecimal(item.plannedAmount),
    revisedAmount: sanitizeDecimal(item.revisedAmount),
    currency: sanitizeCurrency(item.currency),
    changeOrderId: isNonEmptyString(item.changeOrderId)
      ? item.changeOrderId.trim().slice(0, 128)
      : null,
    sourceKind,
    alertThresholdPct: clampThresholdPct(item.alertThresholdPct),
    status,
    sortOrder: nonNegInt(item.sortOrder),
    note: isNonEmptyString(item.note) ? truncateText(item.note, 300) : null,
    actualExpenseAmount: sanitizeDecimal(item.actualExpenseAmount),
    actualMaterialAmount: sanitizeDecimal(item.actualMaterialAmount),
    actualAmount: sanitizeDecimal(item.actualAmount),
    committedWorkOrderAmount: sanitizeDecimal(item.committedWorkOrderAmount),
    committedAdvanceAmount: sanitizeDecimal(item.committedAdvanceAmount),
    committedAmount: sanitizeDecimal(item.committedAmount),
    totalExposureAmount: sanitizeDecimal(item.totalExposureAmount),
    remainingAmount: sanitizeDecimal(item.remainingAmount),
    varianceAmount: sanitizeDecimal(item.varianceAmount),
    actualUtilizationPct: sanitizeNullableDecimal(item.actualUtilizationPct),
    exposureUtilizationPct: sanitizeNullableDecimal(item.exposureUtilizationPct),
    varianceStatus,
    expenseCount: nonNegInt(item.expenseCount),
    materialIssueCount: nonNegInt(item.materialIssueCount),
    openWorkOrderCount: nonNegInt(item.openWorkOrderCount),
    openAdvanceCount: nonNegInt(item.openAdvanceCount),
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim().slice(0, 40) : '',
  };
}

function sanitizeUnallocatedBucket(raw: unknown): CachedBoqUnallocatedBucket {
  if (!raw || typeof raw !== 'object') {
    return {
      laborCostAmount: '0',
      actualExpenseAmount: '0',
      actualMaterialAmount: '0',
      actualAmount: '0',
      committedWorkOrderAmount: '0',
      committedAdvanceAmount: '0',
      committedAmount: '0',
      totalExposureAmount: '0',
      expenseCount: 0,
      materialIssueCount: 0,
      openWorkOrderCount: 0,
      openAdvanceCount: 0,
    };
  }
  const u = raw as Record<string, unknown>;
  return {
    laborCostAmount: sanitizeDecimal(u.laborCostAmount),
    actualExpenseAmount: sanitizeDecimal(u.actualExpenseAmount),
    actualMaterialAmount: sanitizeDecimal(u.actualMaterialAmount),
    actualAmount: sanitizeDecimal(u.actualAmount),
    committedWorkOrderAmount: sanitizeDecimal(u.committedWorkOrderAmount),
    committedAdvanceAmount: sanitizeDecimal(u.committedAdvanceAmount),
    committedAmount: sanitizeDecimal(u.committedAmount),
    totalExposureAmount: sanitizeDecimal(u.totalExposureAmount),
    expenseCount: nonNegInt(u.expenseCount),
    materialIssueCount: nonNegInt(u.materialIssueCount),
    openWorkOrderCount: nonNegInt(u.openWorkOrderCount),
    openAdvanceCount: nonNegInt(u.openAdvanceCount),
  };
}

function sanitizeTotals(raw: unknown): CachedBoqTotals {
  if (!raw || typeof raw !== 'object') {
    return {
      plannedTotal: '0',
      revisedTotal: '0',
      laborCostTotal: '0',
      actualExpenseTotal: '0',
      actualMaterialTotal: '0',
      actualTotal: '0',
      committedWorkOrderTotal: '0',
      committedAdvanceTotal: '0',
      committedTotal: '0',
      totalExposureTotal: '0',
      remainingTotal: '0',
      varianceTotal: '0',
      activeLineCount: 0,
      lockedLineCount: 0,
      overBudgetLineCount: 0,
      warningLineCount: 0,
      projectBudgetAmount: null,
      budgetAllocationDelta: null,
    };
  }
  const t = raw as Record<string, unknown>;
  return {
    plannedTotal: sanitizeDecimal(t.plannedTotal),
    revisedTotal: sanitizeDecimal(t.revisedTotal),
    laborCostTotal: sanitizeDecimal(t.laborCostTotal),
    actualExpenseTotal: sanitizeDecimal(t.actualExpenseTotal),
    actualMaterialTotal: sanitizeDecimal(t.actualMaterialTotal),
    actualTotal: sanitizeDecimal(t.actualTotal),
    committedWorkOrderTotal: sanitizeDecimal(t.committedWorkOrderTotal),
    committedAdvanceTotal: sanitizeDecimal(t.committedAdvanceTotal),
    committedTotal: sanitizeDecimal(t.committedTotal),
    totalExposureTotal: sanitizeDecimal(t.totalExposureTotal),
    remainingTotal: sanitizeDecimal(t.remainingTotal),
    varianceTotal: sanitizeDecimal(t.varianceTotal),
    activeLineCount: nonNegInt(t.activeLineCount),
    lockedLineCount: nonNegInt(t.lockedLineCount),
    overBudgetLineCount: nonNegInt(t.overBudgetLineCount),
    warningLineCount: nonNegInt(t.warningLineCount),
    projectBudgetAmount: sanitizeNullableDecimal(t.projectBudgetAmount),
    budgetAllocationDelta: sanitizeNullableDecimal(t.budgetAllocationDelta),
  };
}

export function sanitizeProjectBoqSnapshot(raw: unknown): CachedProjectBoqSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (!isNonEmptyString(p.projectId) || !isNonEmptyString(p.projectName)) {
    return null;
  }
  const rawLines = Array.isArray(p.lines) ? p.lines : [];
  const lines = rawLines
    .slice(0, MAX_CACHED_BOQ_LINES)
    .map((item) => sanitizeBoqLine(item))
    .filter((item): item is CachedBoqLine => item !== null);
  const clipped = rawLines.length > MAX_CACHED_BOQ_LINES;

  return {
    projectId: p.projectId.trim().slice(0, 128),
    projectName: truncateText(p.projectName, MAX_TEXT_LEN),
    projectCurrency: sanitizeCurrency(p.projectCurrency),
    savedAt: typeof p.savedAt === 'number' && Number.isFinite(p.savedAt) ? p.savedAt : Date.now(),
    canManage: p.canManage === true,
    canWrite: p.canWrite === true,
    lines,
    linesTotal: Math.max(lines.length, nonNegInt(p.linesTotal)),
    linesTruncated: p.linesTruncated === true || clipped,
    unallocated: sanitizeUnallocatedBucket(p.unallocated),
    totals: sanitizeTotals(p.totals),
  };
}

function sanitizeProjectsLru(rawProjects: readonly unknown[]): CachedProjectBoqSnapshot[] {
  const seen = new Set<string>();
  const sanitized: CachedProjectBoqSnapshot[] = [];
  for (const raw of rawProjects) {
    const proj = sanitizeProjectBoqSnapshot(raw);
    if (!proj || seen.has(proj.projectId)) continue;
    seen.add(proj.projectId);
    sanitized.push(proj);
  }
  sanitized.sort((a, b) => b.savedAt - a.savedAt);
  return sanitized.slice(0, MAX_CACHED_BOQ_PROJECTS);
}

function sanitizeSnapshot(
  snapshot: Omit<CachedTeamworkBoqSnapshot, 'v'>,
): CachedTeamworkBoqSnapshot {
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

function parseSnapshotBody(raw: unknown): CachedTeamworkBoqSnapshot | null {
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
    projects: s.projects as CachedProjectBoqSnapshot[],
  });
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function fitChunksBudget(snapshot: CachedTeamworkBoqSnapshot): {
  fitted: CachedTeamworkBoqSnapshot;
  chunks: string[];
} | null {
  let candidate: CachedTeamworkBoqSnapshot = snapshot;
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_BOQ_CACHE_CHUNK_BYTES);
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  while (candidate.projects.length > 1 && chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      projects: candidate.projects.slice(0, candidate.projects.length - 1),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_BOQ_CACHE_CHUNK_BYTES);
  }
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  let trimAttempts = 0;
  while (candidate.projects.length === 1 && chunks.length > MAX_CHUNKS && trimAttempts < 8) {
    const active = candidate.projects[0];
    if (!active || active.lines.length <= 5) break;
    const nextLines = active.lines.slice(0, Math.floor(active.lines.length * 0.7));
    candidate = {
      ...candidate,
      projects: [
        {
          ...active,
          lines: nextLines,
          linesTruncated: true,
        },
      ],
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_BOQ_CACHE_CHUNK_BYTES);
    trimAttempts += 1;
  }

  return chunks.length <= MAX_CHUNKS ? { fitted: candidate, chunks } : null;
}

export function createTeamworkBoqCache(store: KeyValue): TeamworkBoqCache {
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

  async function readMeta(): Promise<BoqCacheMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<BoqCacheStage | null> {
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
    let meta: BoqCacheMeta | null = null;
    let stage: BoqCacheStage | null = null;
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
    scope: TeamworkBoqCacheScope,
  ): Promise<CachedTeamworkBoqSnapshot | null> {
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
    snapshot: Omit<CachedTeamworkBoqSnapshot, 'v'>,
    expectedEpoch?: number,
  ): Promise<CachedTeamworkBoqSnapshot | null> {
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

    const nextStage: BoqCacheStage = {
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

    const meta: BoqCacheMeta = {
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
        const cleanProject = sanitizeProjectBoqSnapshot(project);
        if (!cleanProject) return null;
        const existing = await loadUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          userId: scope.userId,
        });
        const mergedProjects = [
          cleanProject,
          ...(existing?.projects ?? []).filter((p) => p.projectId !== cleanProject.projectId),
        ].slice(0, MAX_CACHED_BOQ_PROJECTS);
        const nextSnapshot: Omit<CachedTeamworkBoqSnapshot, 'v'> = {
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

export interface BoqSessionLifecycleSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching org/user/server immediately wipes
 * the encrypted BOQ cache without relying solely on React component mount order.
 */
export function bindBoqCacheSessionWipe(
  sessionSource: BoqSessionLifecycleSource,
  cache: Pick<TeamworkBoqCache, 'clear'>,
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
