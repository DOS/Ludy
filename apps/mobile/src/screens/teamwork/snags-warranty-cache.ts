// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted Keychain-chunked offline read cache for Mobile Project Snags & Warranty (Wave 38B Slice 1, issue #12052).
// Strictly scoped by (serverUrl, orgId, userId), sanitized for read-only offline viewing
// (never persists reporterContact PII, raw portal capability tokens, or unbounded scope blobs),
// with generation/epoch isolation, bounded LRU per-project retention, and complete wipe on org switch or sign-out.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.snagsWarranty.meta.v1';
const STAGE_KEY = 'ludy.teamwork.snagsWarranty.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.snagsWarranty.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.snagsWarranty.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 48;
export const MAX_SNAGS_WARRANTY_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_SNAGS_WARRANTY_PROJECTS = 4;
export const MAX_CACHED_SNAGS = 60;
export const MAX_CACHED_WARRANTIES = 30;
const MAX_TEXT_LEN = 200;
const MAX_PREVIEW_LEN = 280;

export type CachedSnagWarrantyCurrency = 'VND' | 'USD' | 'EUR';
export type CachedSnagSeverity = 'critical' | 'major' | 'minor';
export type CachedSnagStatus = 'open' | 'in_progress' | 'fixed' | 'verified' | 'wont_fix';
export type CachedSnagOrigin = 'internal' | 'portal_defect';
export type CachedSnagCoverageVerdict =
  | 'unassessed'
  | 'covered'
  | 'out_of_scope'
  | 'billable_change';
export type CachedSnagPhotoMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf';
export type CachedWarrantyStatus = 'active' | 'expired' | 'closed' | 'voided';
export type CachedWarrantyRetentionStatus =
  | 'none'
  | 'held'
  | 'release_proposed'
  | 'released'
  | 'forfeited';
export type CachedWarrantyMaintenanceCadence =
  | 'none'
  | 'monthly'
  | 'quarterly'
  | 'semi_annual'
  | 'annual';

export interface CachedSnagItem {
  id: string;
  projectId: string;
  warrantyId: string | null;
  seqNo: number;
  code: string;
  title: string;
  description: string | null;
  location: string | null;
  severity: CachedSnagSeverity;
  status: CachedSnagStatus;
  origin: CachedSnagOrigin;
  tainted: boolean;
  coverageVerdict: CachedSnagCoverageVerdict;
  assigneeUserId: string | null;
  assigneeName: string | null;
  linkedTaskId: string | null;
  linkedWorkOrderId: string | null;
  dueOn: string | null;
  slaDueAt: string | null;
  slaBreached: boolean;
  hasPhoto: boolean;
  photoFilename: string | null;
  photoContentType: CachedSnagPhotoMime | null;
  photoSizeBytes: number | null;
  hasResolvedPhoto: boolean;
  resolutionNote: string | null;
  createdBy: string | null;
  updatedAt: string;
}

export interface CachedSnagSummary {
  total: number;
  open: number;
  inProgress: number;
  fixed: number;
  verified: number;
  wontFix: number;
  openCritical: number;
  portalDefectCount: number;
  slaBreachedCount: number;
}

export interface CachedWarrantyItem {
  id: string;
  projectId: string;
  seqNo: number;
  code: string;
  title: string;
  scopePreview: string | null;
  warrantyStartOn: string;
  warrantyEndOn: string;
  slaResponseHours: number;
  slaResolutionHours: number | null;
  retentionAmount: string | null;
  retentionCurrency: CachedSnagWarrantyCurrency | null;
  retentionReleaseDueOn: string | null;
  retentionStatus: CachedWarrantyRetentionStatus | null;
  retentionReleasedAt: string | null;
  retentionFinanceProposalId: string | null;
  maintenanceCadence: CachedWarrantyMaintenanceCadence;
  maintenanceNextDueOn: string | null;
  status: CachedWarrantyStatus;
  openSnagCount: number;
  updatedAt: string;
}

export interface CachedWarrantySummary {
  totalCount: number;
  activeCount: number;
  expiringSoonCount: number;
  expiredCount: number;
  retentionHeldByCurrency: Record<string, string>;
  retentionProposedByCurrency: Record<string, string>;
  retentionReleasedByCurrency: Record<string, string>;
  openSnagCount: number;
  openCriticalSnagCount: number;
  slaBreachedSnagCount: number;
  nextRetentionDueOn: string | null;
  nextMaintenanceDueOn: string | null;
}

export interface CachedProjectSnagsWarrantySnapshot {
  projectId: string;
  projectName: string;
  projectStatus: 'active' | 'on_hold' | 'done' | 'archived';
  projectCurrency: CachedSnagWarrantyCurrency;
  savedAt: number;
  canManage: boolean;
  canWrite: boolean;
  liveWarrantyPortalLinkCount: number;
  snags: CachedSnagItem[];
  snagsTotal: number;
  snagsSummary: CachedSnagSummary;
  snagsTruncated: boolean;
  warranties: CachedWarrantyItem[];
  warrantiesTruncated: boolean;
  warrantySummary: CachedWarrantySummary;
}

export interface CachedTeamworkSnagsWarrantySnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  projects: CachedProjectSnagsWarrantySnapshot[];
}

export interface TeamworkSnagsWarrantyCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkSnagsWarrantyCache {
  epoch(): number;
  load(scope: TeamworkSnagsWarrantyCacheScope): Promise<CachedTeamworkSnagsWarrantySnapshot | null>;
  loadProject(
    scope: TeamworkSnagsWarrantyCacheScope,
    projectId: string,
  ): Promise<CachedProjectSnagsWarrantySnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedTeamworkSnagsWarrantySnapshot | null>;
  saveProject(
    scope: TeamworkSnagsWarrantyCacheScope & { orgSlug: string },
    project: CachedProjectSnagsWarrantySnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkSnagsWarrantySnapshot | null>;
  removeProject(scope: TeamworkSnagsWarrantyCacheScope, projectId: string): Promise<void>;
  clearScope(scope: TeamworkSnagsWarrantyCacheScope): Promise<void>;
  clear(): Promise<void>;
}

const VALID_CURRENCIES = new Set<string>(['VND', 'USD', 'EUR']);
const VALID_PROJECT_STATUSES = new Set<string>(['active', 'on_hold', 'done', 'archived']);
const VALID_SNAG_SEVERITIES = new Set<string>(['critical', 'major', 'minor']);
const VALID_SNAG_STATUSES = new Set<string>(['open', 'in_progress', 'fixed', 'verified', 'wont_fix']);
const VALID_SNAG_ORIGINS = new Set<string>(['internal', 'portal_defect']);
const VALID_SNAG_VERDICTS = new Set<string>(['unassessed', 'covered', 'out_of_scope', 'billable_change']);
const VALID_PHOTO_MIMES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
]);
const VALID_WARRANTY_STATUSES = new Set<string>(['active', 'expired', 'closed', 'voided']);
const VALID_RETENTION_STATUSES = new Set<string>([
  'none',
  'held',
  'release_proposed',
  'released',
  'forfeited',
]);
const VALID_MAINTENANCE_CADENCES = new Set<string>([
  'none',
  'monthly',
  'quarterly',
  'semi_annual',
  'annual',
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
  return `${trimmed.slice(0, max - 3).trimEnd()}...`;
}

function truncateNullableText(value: unknown, max: number): string | null {
  if (!isNonEmptyString(value)) return null;
  return truncateText(value, max);
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function posIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function sanitizeNullableDecimal(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return DECIMAL_STRING_RE.test(trimmed) ? trimmed : null;
}

function sanitizeCurrency(value: unknown): CachedSnagWarrantyCurrency {
  return typeof value === 'string' && VALID_CURRENCIES.has(value)
    ? (value as CachedSnagWarrantyCurrency)
    : 'VND';
}

function sanitizeNullableCurrency(value: unknown): CachedSnagWarrantyCurrency | null {
  return typeof value === 'string' && VALID_CURRENCIES.has(value)
    ? (value as CachedSnagWarrantyCurrency)
    : null;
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

interface CacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface CacheStage {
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

function isCacheMeta(raw: unknown): raw is CacheMeta {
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

function isCacheStage(raw: unknown): raw is CacheStage {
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

function sanitizeSnagItem(raw: unknown): CachedSnagItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.code) ||
    !isNonEmptyString(item.title) ||
    typeof item.severity !== 'string' ||
    !VALID_SNAG_SEVERITIES.has(item.severity) ||
    typeof item.status !== 'string' ||
    !VALID_SNAG_STATUSES.has(item.status)
  ) {
    return null;
  }
  const origin: CachedSnagOrigin =
    typeof item.origin === 'string' && VALID_SNAG_ORIGINS.has(item.origin)
      ? (item.origin as CachedSnagOrigin)
      : 'internal';
  const coverageVerdict: CachedSnagCoverageVerdict =
    typeof item.coverageVerdict === 'string' && VALID_SNAG_VERDICTS.has(item.coverageVerdict)
      ? (item.coverageVerdict as CachedSnagCoverageVerdict)
      : 'unassessed';
  const photoContentType: CachedSnagPhotoMime | null =
    typeof item.photoContentType === 'string' && VALID_PHOTO_MIMES.has(item.photoContentType)
      ? (item.photoContentType as CachedSnagPhotoMime)
      : null;

  return {
    id: item.id.trim().slice(0, 128),
    projectId: item.projectId.trim().slice(0, 128),
    warrantyId: isNonEmptyString(item.warrantyId) ? item.warrantyId.trim().slice(0, 128) : null,
    seqNo: Math.max(1, nonNegInt(item.seqNo)),
    code: item.code.trim().slice(0, 32),
    title: truncateText(item.title, MAX_TEXT_LEN),
    description: truncateNullableText(item.description, MAX_PREVIEW_LEN),
    location: truncateNullableText(item.location, 160),
    severity: item.severity as CachedSnagSeverity,
    status: item.status as CachedSnagStatus,
    origin,
    tainted: item.tainted === true || origin === 'portal_defect',
    coverageVerdict,
    assigneeUserId: isNonEmptyString(item.assigneeUserId)
      ? item.assigneeUserId.trim().slice(0, 128)
      : null,
    assigneeName: truncateNullableText(item.assigneeName, 120),
    linkedTaskId: isNonEmptyString(item.linkedTaskId)
      ? item.linkedTaskId.trim().slice(0, 128)
      : null,
    linkedWorkOrderId: isNonEmptyString(item.linkedWorkOrderId)
      ? item.linkedWorkOrderId.trim().slice(0, 128)
      : null,
    dueOn: isNonEmptyString(item.dueOn) ? item.dueOn.trim().slice(0, 16) : null,
    slaDueAt: isNonEmptyString(item.slaDueAt) ? item.slaDueAt.trim().slice(0, 40) : null,
    slaBreached: item.slaBreached === true,
    hasPhoto: item.hasPhoto === true,
    photoFilename: truncateNullableText(item.photoFilename, 180),
    photoContentType,
    photoSizeBytes: posIntOrNull(item.photoSizeBytes),
    hasResolvedPhoto: item.hasResolvedPhoto === true,
    resolutionNote: truncateNullableText(item.resolutionNote, MAX_PREVIEW_LEN),
    createdBy: isNonEmptyString(item.createdBy) ? item.createdBy.trim().slice(0, 128) : null,
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim().slice(0, 40) : '',
  };
}

function sanitizeSnagSummary(raw: unknown): CachedSnagSummary {
  if (!raw || typeof raw !== 'object') {
    return {
      total: 0,
      open: 0,
      inProgress: 0,
      fixed: 0,
      verified: 0,
      wontFix: 0,
      openCritical: 0,
      portalDefectCount: 0,
      slaBreachedCount: 0,
    };
  }
  const s = raw as Record<string, unknown>;
  return {
    total: nonNegInt(s.total),
    open: nonNegInt(s.open),
    inProgress: nonNegInt(s.inProgress),
    fixed: nonNegInt(s.fixed),
    verified: nonNegInt(s.verified),
    wontFix: nonNegInt(s.wontFix),
    openCritical: nonNegInt(s.openCritical),
    portalDefectCount: nonNegInt(s.portalDefectCount),
    slaBreachedCount: nonNegInt(s.slaBreachedCount),
  };
}

function sanitizeWarrantyItem(raw: unknown): CachedWarrantyItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.code) ||
    !isNonEmptyString(item.title) ||
    !isNonEmptyString(item.warrantyStartOn) ||
    !isNonEmptyString(item.warrantyEndOn) ||
    typeof item.status !== 'string' ||
    !VALID_WARRANTY_STATUSES.has(item.status)
  ) {
    return null;
  }
  const retentionStatus: CachedWarrantyRetentionStatus | null =
    typeof item.retentionStatus === 'string' && VALID_RETENTION_STATUSES.has(item.retentionStatus)
      ? (item.retentionStatus as CachedWarrantyRetentionStatus)
      : null;
  const maintenanceCadence: CachedWarrantyMaintenanceCadence =
    typeof item.maintenanceCadence === 'string' &&
    VALID_MAINTENANCE_CADENCES.has(item.maintenanceCadence)
      ? (item.maintenanceCadence as CachedWarrantyMaintenanceCadence)
      : 'none';

  return {
    id: item.id.trim().slice(0, 128),
    projectId: item.projectId.trim().slice(0, 128),
    seqNo: Math.max(1, nonNegInt(item.seqNo)),
    code: item.code.trim().slice(0, 32),
    title: truncateText(item.title, MAX_TEXT_LEN),
    scopePreview: truncateNullableText(item.scopePreview, MAX_PREVIEW_LEN),
    warrantyStartOn: item.warrantyStartOn.trim().slice(0, 16),
    warrantyEndOn: item.warrantyEndOn.trim().slice(0, 16),
    slaResponseHours: posIntOrNull(item.slaResponseHours) ?? 24,
    slaResolutionHours: posIntOrNull(item.slaResolutionHours),
    retentionAmount: sanitizeNullableDecimal(item.retentionAmount),
    retentionCurrency: sanitizeNullableCurrency(item.retentionCurrency),
    retentionReleaseDueOn: isNonEmptyString(item.retentionReleaseDueOn)
      ? item.retentionReleaseDueOn.trim().slice(0, 16)
      : null,
    retentionStatus,
    retentionReleasedAt: isNonEmptyString(item.retentionReleasedAt)
      ? item.retentionReleasedAt.trim().slice(0, 40)
      : null,
    retentionFinanceProposalId: isNonEmptyString(item.retentionFinanceProposalId)
      ? item.retentionFinanceProposalId.trim().slice(0, 128)
      : null,
    maintenanceCadence,
    maintenanceNextDueOn: isNonEmptyString(item.maintenanceNextDueOn)
      ? item.maintenanceNextDueOn.trim().slice(0, 16)
      : null,
    status: item.status as CachedWarrantyStatus,
    openSnagCount: nonNegInt(item.openSnagCount),
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim().slice(0, 40) : '',
  };
}

function sanitizeWarrantySummary(raw: unknown): CachedWarrantySummary {
  if (!raw || typeof raw !== 'object') {
    return {
      totalCount: 0,
      activeCount: 0,
      expiringSoonCount: 0,
      expiredCount: 0,
      retentionHeldByCurrency: {},
      retentionProposedByCurrency: {},
      retentionReleasedByCurrency: {},
      openSnagCount: 0,
      openCriticalSnagCount: 0,
      slaBreachedSnagCount: 0,
      nextRetentionDueOn: null,
      nextMaintenanceDueOn: null,
    };
  }
  const s = raw as Record<string, unknown>;
  return {
    totalCount: nonNegInt(s.totalCount),
    activeCount: nonNegInt(s.activeCount),
    expiringSoonCount: nonNegInt(s.expiringSoonCount),
    expiredCount: nonNegInt(s.expiredCount),
    retentionHeldByCurrency: sanitizeCurrencyMap(s.retentionHeldByCurrency),
    retentionProposedByCurrency: sanitizeCurrencyMap(s.retentionProposedByCurrency),
    retentionReleasedByCurrency: sanitizeCurrencyMap(s.retentionReleasedByCurrency),
    openSnagCount: nonNegInt(s.openSnagCount),
    openCriticalSnagCount: nonNegInt(s.openCriticalSnagCount),
    slaBreachedSnagCount: nonNegInt(s.slaBreachedSnagCount),
    nextRetentionDueOn: isNonEmptyString(s.nextRetentionDueOn)
      ? s.nextRetentionDueOn.trim().slice(0, 16)
      : null,
    nextMaintenanceDueOn: isNonEmptyString(s.nextMaintenanceDueOn)
      ? s.nextMaintenanceDueOn.trim().slice(0, 16)
      : null,
  };
}

export function sanitizeProjectSnagsWarrantySnapshot(
  raw: unknown,
): CachedProjectSnagsWarrantySnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (!isNonEmptyString(p.projectId) || !isNonEmptyString(p.projectName)) {
    return null;
  }
  const rawSnags = Array.isArray(p.snags) ? p.snags : [];
  const snags = rawSnags
    .slice(0, MAX_CACHED_SNAGS)
    .map((item) => sanitizeSnagItem(item))
    .filter((item): item is CachedSnagItem => item !== null);
  const clippedSnags = rawSnags.length > MAX_CACHED_SNAGS;

  const rawWarranties = Array.isArray(p.warranties) ? p.warranties : [];
  const warranties = rawWarranties
    .slice(0, MAX_CACHED_WARRANTIES)
    .map((item) => sanitizeWarrantyItem(item))
    .filter((item): item is CachedWarrantyItem => item !== null);
  const clippedWarranties = rawWarranties.length > MAX_CACHED_WARRANTIES;

  const projectStatus =
    typeof p.projectStatus === 'string' && VALID_PROJECT_STATUSES.has(p.projectStatus)
      ? (p.projectStatus as CachedProjectSnagsWarrantySnapshot['projectStatus'])
      : 'active';

  return {
    projectId: p.projectId.trim().slice(0, 128),
    projectName: truncateText(p.projectName, MAX_TEXT_LEN),
    projectStatus,
    projectCurrency: sanitizeCurrency(p.projectCurrency),
    savedAt: typeof p.savedAt === 'number' && Number.isFinite(p.savedAt) ? p.savedAt : Date.now(),
    canManage: p.canManage === true,
    canWrite: p.canWrite === true,
    liveWarrantyPortalLinkCount: nonNegInt(p.liveWarrantyPortalLinkCount),
    snags,
    snagsTotal: Math.max(snags.length, nonNegInt(p.snagsTotal)),
    snagsSummary: sanitizeSnagSummary(p.snagsSummary),
    snagsTruncated: p.snagsTruncated === true || clippedSnags,
    warranties,
    warrantiesTruncated: p.warrantiesTruncated === true || clippedWarranties,
    warrantySummary: sanitizeWarrantySummary(p.warrantySummary),
  };
}

function sanitizeProjectsLru(
  rawProjects: readonly unknown[],
): CachedProjectSnagsWarrantySnapshot[] {
  const seen = new Set<string>();
  const sanitized: CachedProjectSnagsWarrantySnapshot[] = [];
  for (const raw of rawProjects) {
    const proj = sanitizeProjectSnagsWarrantySnapshot(raw);
    if (!proj || seen.has(proj.projectId)) continue;
    seen.add(proj.projectId);
    sanitized.push(proj);
  }
  sanitized.sort((a, b) => b.savedAt - a.savedAt);
  return sanitized.slice(0, MAX_CACHED_SNAGS_WARRANTY_PROJECTS);
}

function sanitizeSnapshot(
  snapshot: Omit<CachedTeamworkSnagsWarrantySnapshot, 'v'>,
): CachedTeamworkSnagsWarrantySnapshot {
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

function parseSnapshotBody(raw: unknown): CachedTeamworkSnagsWarrantySnapshot | null {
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
    projects: s.projects as CachedProjectSnagsWarrantySnapshot[],
  });
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function trimProjectPayload(
  project: CachedProjectSnagsWarrantySnapshot,
): CachedProjectSnagsWarrantySnapshot {
  const nextSnags =
    project.snags.length > 5
      ? project.snags.slice(0, Math.floor(project.snags.length * 0.7))
      : project.snags;
  const nextWarranties =
    project.warranties.length > 5
      ? project.warranties.slice(0, Math.floor(project.warranties.length * 0.7))
      : project.warranties;
  return {
    ...project,
    snags: nextSnags,
    snagsTruncated: project.snagsTruncated || nextSnags.length < project.snags.length,
    warranties: nextWarranties,
    warrantiesTruncated:
      project.warrantiesTruncated || nextWarranties.length < project.warranties.length,
  };
}

function fitChunksBudget(snapshot: CachedTeamworkSnagsWarrantySnapshot): {
  fitted: CachedTeamworkSnagsWarrantySnapshot;
  chunks: string[];
} | null {
  let candidate: CachedTeamworkSnagsWarrantySnapshot = snapshot;
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SNAGS_WARRANTY_CACHE_CHUNK_BYTES);
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  while (candidate.projects.length > 1 && chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      projects: candidate.projects.slice(0, candidate.projects.length - 1),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SNAGS_WARRANTY_CACHE_CHUNK_BYTES);
  }
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  let trimAttempts = 0;
  while (candidate.projects.length === 1 && chunks.length > MAX_CHUNKS && trimAttempts < 6) {
    const active = candidate.projects[0];
    if (!active) break;
    const trimmed = trimProjectPayload(active);
    if (
      trimmed.snags.length === active.snags.length &&
      trimmed.warranties.length === active.warranties.length
    ) {
      break;
    }
    candidate = { ...candidate, projects: [trimmed] };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_SNAGS_WARRANTY_CACHE_CHUNK_BYTES);
    trimAttempts += 1;
  }

  return chunks.length <= MAX_CHUNKS ? { fitted: candidate, chunks } : null;
}

export function createTeamworkSnagsWarrantyCache(store: KeyValue): TeamworkSnagsWarrantyCache {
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

  async function readMeta(): Promise<CacheMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<CacheStage | null> {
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

  async function deleteChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await store.remove(chunkKey(gen, i));
    }
  }

  async function cleanupStaged(): Promise<void> {
    const stage = await readStage();
    if (!stage) return;
    const meta = await readMeta();
    if (!meta || meta.gen !== stage.gen) {
      await deleteChunks(stage.gen, stage.chunks);
    }
    if (
      stage.prevGen !== undefined &&
      stage.prevChunks !== undefined &&
      (!meta || meta.gen !== stage.prevGen)
    ) {
      await deleteChunks(stage.prevGen, stage.prevChunks);
    }
    await store.remove(STAGE_KEY);
  }

  async function clearUnlocked(): Promise<void> {
    const [meta, stage] = await Promise.all([readMeta(), readStage()]);
    if (meta) {
      highestGen = Math.max(highestGen, meta.gen);
      await deleteChunks(meta.gen, meta.chunks);
    }
    if (stage) {
      highestGen = Math.max(highestGen, stage.gen);
      if (!meta || stage.gen !== meta.gen) {
        await deleteChunks(stage.gen, stage.chunks);
      }
      if (
        stage.prevGen !== undefined &&
        stage.prevChunks !== undefined &&
        (!meta || stage.prevGen !== meta.gen)
      ) {
        highestGen = Math.max(highestGen, stage.prevGen);
        await deleteChunks(stage.prevGen, stage.prevChunks);
      }
    }
    await store.remove(META_KEY);
    await store.remove(STAGE_KEY);
    await store.remove(VERIFIED_ORG_KEY);
  }

  async function loadUnlocked(
    scope: TeamworkSnagsWarrantyCacheScope,
  ): Promise<CachedTeamworkSnagsWarrantySnapshot | null> {
    await cleanupStaged();
    const meta = await readMeta();
    if (!meta) return null;
    highestGen = Math.max(highestGen, meta.gen);
    if (
      meta.serverUrl !== scope.serverUrl.trim() ||
      meta.orgId !== scope.orgId.trim() ||
      meta.userId !== scope.userId.trim()
    ) {
      return null;
    }
    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) {
        await clearUnlocked();
        return null;
      }
      parts.push(part);
    }
    try {
      const parsed = parseSnapshotBody(JSON.parse(parts.join('')));
      if (
        !parsed ||
        parsed.serverUrl !== scope.serverUrl.trim() ||
        parsed.orgId !== scope.orgId.trim() ||
        parsed.userId !== scope.userId.trim()
      ) {
        await clearUnlocked();
        return null;
      }
      return parsed;
    } catch {
      await clearUnlocked();
      return null;
    }
  }

  async function writeSnapshotUnlocked(
    snapshot: Omit<CachedTeamworkSnagsWarrantySnapshot, 'v'>,
  ): Promise<CachedTeamworkSnagsWarrantySnapshot | null> {
    await cleanupStaged();
    const sanitized = sanitizeSnapshot(snapshot);
    const budget = fitChunksBudget(sanitized);
    if (!budget) return null;

    const prevMeta = await readMeta();
    const prevGen = prevMeta?.gen;
    const prevChunks = prevMeta?.chunks;
    const nextGen = Math.max(highestGen, prevGen ?? 0) + 1;
    highestGen = nextGen;

    const stage: CacheStage = {
      v: CACHE_VERSION,
      gen: nextGen,
      chunks: budget.chunks.length,
      ...(prevGen !== undefined && prevChunks !== undefined ? { prevGen, prevChunks } : {}),
    };
    await store.set(STAGE_KEY, JSON.stringify(stage));

    for (let i = 0; i < budget.chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), budget.chunks[i] ?? '');
    }

    const meta: CacheMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      serverUrl: budget.fitted.serverUrl,
      orgId: budget.fitted.orgId,
      orgSlug: budget.fitted.orgSlug,
      userId: budget.fitted.userId,
      savedAt: budget.fitted.savedAt,
      chunks: budget.chunks.length,
    };
    await store.set(META_KEY, JSON.stringify(meta));

    const verified: VerifiedOrgRecord = {
      v: CACHE_VERSION,
      serverUrl: budget.fitted.serverUrl,
      orgSlug: budget.fitted.orgSlug,
      userId: budget.fitted.userId,
      orgId: budget.fitted.orgId,
    };
    await store.set(VERIFIED_ORG_KEY, JSON.stringify(verified));

    if (prevGen !== undefined && prevChunks !== undefined && prevGen !== nextGen) {
      await deleteChunks(prevGen, prevChunks);
    }
    await store.remove(STAGE_KEY);
    return budget.fitted;
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
    },

    loadProject(scope, projectId) {
      return serialize(async () => {
        const snap = await loadUnlocked(scope);
        if (!snap) return null;
        return snap.projects.find((p) => p.projectId === projectId.trim()) ?? null;
      });
    },

    loadByVerifiedSlug(serverUrl, orgSlug, userId) {
      return serialize(async () => {
        if (!isNonEmptyString(userId)) return null;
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
      return serialize(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) {
          return null;
        }
        const sanitizedProject = sanitizeProjectSnagsWarrantySnapshot(project);
        if (!sanitizedProject) return null;
        const existing = await loadUnlocked(scope);
        const others = (existing?.projects ?? []).filter(
          (p) => p.projectId !== sanitizedProject.projectId,
        );
        return writeSnapshotUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          orgSlug: scope.orgSlug,
          userId: scope.userId,
          savedAt: sanitizedProject.savedAt,
          projects: [sanitizedProject, ...others],
        });
      });
    },

    removeProject(scope, projectId) {
      return serialize(async () => {
        const existing = await loadUnlocked(scope);
        if (!existing) return;
        const remaining = existing.projects.filter((p) => p.projectId !== projectId.trim());
        if (remaining.length === existing.projects.length) return;
        if (remaining.length === 0) {
          clearEpoch += 1;
          await clearUnlocked();
          return;
        }
        const { v: _v, ...withoutVersion } = existing;
        await writeSnapshotUnlocked({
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

export interface SnagsWarrantySessionSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching org/user/server immediately wipes
 * the encrypted Snags & Warranty cache without relying solely on React component mount order.
 */
export function bindSnagsWarrantyCacheSessionWipe(
  sessionSource: SnagsWarrantySessionSource,
  cache: Pick<TeamworkSnagsWarrantyCache, 'clear'>,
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
