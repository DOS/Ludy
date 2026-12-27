// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, validation, cross-project generation fencing, fatal error classification,
// authenticated header-only photo preview loader (zero query tokens), Before/After gallery pairing,
// single-flight action lock, scoped idempotency store, and strongly-typed LudyClient RPC wrappers
// for Mobile Daily Site Logs & Click-Only @{gm} Weekly Progress Advisor (Wave 40A Slice 1, issue #12379).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
  type LudyClient,
} from '@ludy/client';
import { normalizeServerUrl } from '../../config.ts';
import type { MessageKey } from '../../i18n.ts';
import {
  createIdempotencyKey,
  isValidOrgSlug,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import { normalizeReceiptMimeType, sniffReceiptBytes } from '../capture/validation.ts';
import { isValidUuid } from '../conversations/model.ts';
import type { TeamworkErrorKind } from './model.ts';
import type { CachedProjectStatus } from './projects-cache.ts';
import { encodeBytesToBase64Chunked } from './proofs-model.ts';
import {
  MAX_SITE_LOG_PHOTO_CAPTION_LEN,
  MAX_SITE_LOG_PHOTO_UPLOAD_BYTES,
  isAllowedSiteLogPhotoMime,
} from './site-log-photo-queue.ts';
import type {
  CachedProjectSiteLogsSnapshot,
  CachedSiteLogDetailSnapshot,
  CachedSiteLogItem,
  CachedSiteLogPhotoAllowedMime,
  CachedSiteLogPhotoItem,
  CachedSiteLogPhotoKind,
  CachedSiteLogStatus,
  CachedSiteLogWeather,
  TeamworkSiteLogsCache,
  TeamworkSiteLogsCacheScope,
} from './site-logs-cache.ts';

export const SITE_LOG_WEATHERS: readonly CachedSiteLogWeather[] = [
  'sunny',
  'cloudy',
  'rainy',
  'stormy',
  'other',
];

export const SITE_LOG_STATUS_FILTERS = ['all', 'draft', 'published'] as const;
export type SiteLogStatusFilter = (typeof SITE_LOG_STATUS_FILTERS)[number];

export const SITE_LOG_ADVISOR_WINDOWS = [7, 14, 30] as const;
export type SiteLogAdvisorWindowDays = (typeof SITE_LOG_ADVISOR_WINDOWS)[number];

export const MAX_SITE_LOG_TITLE_LEN = 200;
export const MAX_SITE_LOG_SUMMARY_LEN = 4000;
export const MAX_SITE_LOG_WORK_COMPLETED_LEN = 8000;
export const MAX_SITE_LOG_BLOCKERS_LEN = 4000;
export const MAX_SITE_LOG_SAFETY_NOTES_LEN = 4000;
export const MAX_SITE_LOG_CREW_COUNT = 10_000;
export const SITE_LOG_LIST_LIMIT = 50;

const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type SiteLogListApiResult = Awaited<ReturnType<LudyClient['projects']['siteLogs']['list']>>;
export type SiteLogDetailApiResult = Awaited<ReturnType<LudyClient['projects']['siteLogs']['get']>>;
export type SiteLogMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['siteLogs']['create']>
>;
export type SiteLogDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['siteLogs']['delete']>
>;
export type SiteLogPhotoMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['siteLogs']['photoUpdate']>
>;
export type SiteLogPhotoDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['siteLogs']['photoDelete']>
>;
export type SiteLogAdvisorApiResult = Awaited<
  ReturnType<LudyClient['projects']['siteLogs']['advisor']>
>;
export type SiteLogAdvisorTaskProposal = SiteLogAdvisorApiResult['taskProposals'][number];
export type SiteLogAdvisorFlagCode = SiteLogAdvisorApiResult['verifiedFlagCodes'][number];
export type SiteLogAdvisorFallbackReason = NonNullable<SiteLogAdvisorApiResult['fallbackReason']>;
export type SiteLogApplyProposalApiResult = Awaited<
  ReturnType<LudyClient['projects']['siteLogs']['applyProposal']>
>;

export interface SiteLogsClient {
  projects: {
    siteLogs: Pick<
      LudyClient['projects']['siteLogs'],
      | 'list'
      | 'get'
      | 'create'
      | 'update'
      | 'publish'
      | 'delete'
      | 'photoUpdate'
      | 'photoDelete'
      | 'advisor'
      | 'applyProposal'
    >;
  };
}

export type SiteLogsErrorKind = TeamworkErrorKind | 'validation' | 'unknown';

export type SiteLogsActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: SiteLogsErrorKind;
      code: string | null;
      message: string | null;
      module?: string | null;
    };

export type SiteLogBadgeTone = 'info' | 'warn' | 'danger' | 'success';

// ============================================================================
// Validation & diff helpers
// ============================================================================

function hasDisallowedControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateSiteLogDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!LOCAL_DATE_RE.test(trimmed)) return null;
  const parts = trimmed.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

export function validateSiteLogCrewCount(raw: string | number): number | null {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > MAX_SITE_LOG_CREW_COUNT) return null;
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_SITE_LOG_CREW_COUNT) return null;
  return parsed;
}

export function validateSiteLogText(
  raw: string,
  maxLen: number,
  required: boolean,
): { ok: true; value: string } | { ok: false; reason: 'empty' | 'too_long' | 'control_chars' } {
  if (hasDisallowedControlChars(raw)) return { ok: false, reason: 'control_chars' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return required ? { ok: false, reason: 'empty' } : { ok: true, value: '' };
  }
  if (trimmed.length > maxLen) return { ok: false, reason: 'too_long' };
  return { ok: true, value: trimmed };
}

export interface SiteLogFormDraft {
  logDate: string;
  title: string;
  weather: CachedSiteLogWeather;
  crewCount: number;
  summary: string;
  workCompleted: string;
  blockers: string;
  safetyNotes: string;
  portalVisible: boolean;
}

export function buildSiteLogUpdatePatch(
  baseline: Pick<
    CachedSiteLogItem,
    | 'logDate'
    | 'title'
    | 'weather'
    | 'crewCount'
    | 'summary'
    | 'workCompleted'
    | 'blockers'
    | 'safetyNotes'
    | 'portalVisible'
    | 'status'
  >,
  draft: SiteLogFormDraft,
  canManage: boolean,
): {
  patch: {
    logDate?: string;
    title?: string;
    weather?: CachedSiteLogWeather;
    crewCount?: number;
    summary?: string;
    workCompleted?: string;
    blockers?: string;
    safetyNotes?: string;
    portalVisible?: boolean;
  };
  hasChanges: boolean;
} {
  const patch: {
    logDate?: string;
    title?: string;
    weather?: CachedSiteLogWeather;
    crewCount?: number;
    summary?: string;
    workCompleted?: string;
    blockers?: string;
    safetyNotes?: string;
    portalVisible?: boolean;
  } = {};

  const normDate = draft.logDate.trim();
  const normTitle = draft.title.trim();
  const normSummary = draft.summary.trim();
  const normWork = draft.workCompleted.trim();
  const normBlockers = draft.blockers.trim();
  const normSafety = draft.safetyNotes.trim();

  if (normDate !== baseline.logDate) patch.logDate = normDate;
  if (normTitle !== baseline.title) patch.title = normTitle;
  if (draft.weather !== baseline.weather) patch.weather = draft.weather;
  if (draft.crewCount !== baseline.crewCount) patch.crewCount = draft.crewCount;
  if (normSummary !== baseline.summary) patch.summary = normSummary;
  if (normWork !== baseline.workCompleted) patch.workCompleted = normWork;
  if (normBlockers !== baseline.blockers) patch.blockers = normBlockers;
  if (normSafety !== baseline.safetyNotes) patch.safetyNotes = normSafety;
  if (canManage && baseline.status === 'published' && draft.portalVisible !== baseline.portalVisible) {
    patch.portalVisible = draft.portalVisible;
  }

  return {
    patch,
    hasChanges: Object.keys(patch).length > 0,
  };
}

/**
 * Computes a minimal photo-update patch comparing the user's draft against the live baseline photo
 * captured when the edit form opened. Omitting unchanged fields prevents kind-only edits from
 * overwriting captions (which may exceed the 300-char cache preview clip) or stale portal flags.
 */
export function buildSiteLogPhotoUpdatePatch(
  baseline: Pick<CachedSiteLogPhotoItem, 'photoKind' | 'caption' | 'portalVisible'>,
  draft: {
    photoKind: CachedSiteLogPhotoKind;
    caption: string;
    portalVisible: boolean;
  },
  canManage: boolean,
): {
  patch: {
    photoKind?: CachedSiteLogPhotoKind;
    caption?: string;
    portalVisible?: boolean;
  };
  hasChanges: boolean;
} {
  const patch: {
    photoKind?: CachedSiteLogPhotoKind;
    caption?: string;
    portalVisible?: boolean;
  } = {};

  if (draft.photoKind !== baseline.photoKind) {
    patch.photoKind = draft.photoKind;
  }
  const normCaption = draft.caption.trim();
  if (normCaption !== baseline.caption) {
    patch.caption = normCaption;
  }
  if (canManage && draft.portalVisible !== baseline.portalVisible) {
    patch.portalVisible = draft.portalVisible;
  }

  return {
    patch,
    hasChanges: Object.keys(patch).length > 0,
  };
}

// ============================================================================
// Role & archived gating helpers
// ============================================================================

export function isProjectArchivedStatus(status: CachedProjectStatus | null | undefined): boolean {
  return status === 'archived';
}

export function canWriteSiteLogs(
  canWrite: boolean,
  projectStatus: CachedProjectStatus | null | undefined,
): boolean {
  return canWrite && !isProjectArchivedStatus(projectStatus);
}

export function canManageSiteLogs(
  canManage: boolean,
  projectStatus: CachedProjectStatus | null | undefined,
): boolean {
  return canManage && !isProjectArchivedStatus(projectStatus);
}

export function canEditSiteLogItem(
  siteLog: Pick<CachedSiteLogItem, 'status'> | null,
  canEdit: boolean,
  canManage: boolean,
  projectStatus: CachedProjectStatus | null | undefined,
): boolean {
  if (!siteLog || isProjectArchivedStatus(projectStatus)) return false;
  if (siteLog.status === 'published') return canManage && canEdit;
  return canEdit;
}

/**
 * Click-only @{gm} Weekly Progress Advisor is strictly hidden for viewer role (canWrite === false).
 */
export function canShowSiteLogAdvisor(canWrite: boolean, canManage: boolean): boolean {
  return canWrite || canManage;
}

/**
 * Applying escalation task proposals requires writer/manager role AND non-archived project.
 */
export function canApplySiteLogProposal(
  canWrite: boolean,
  canManage: boolean,
  projectStatus: CachedProjectStatus | null | undefined,
): boolean {
  return (canWrite || canManage) && !isProjectArchivedStatus(projectStatus);
}

// ============================================================================
// Error classification, fatal-error binding, generation & advisor fences
// ============================================================================

function readModuleName(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const mod = (data as { module?: unknown }).module;
  return typeof mod === 'string' && mod.trim().length > 0 ? mod.trim() : null;
}

export function classifySiteLogsError(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): Extract<SiteLogsActionOutcome<never>, { ok: false }> {
  onKernelError?.(error);
  const { code, status, message } = readErrorCodeAndStatus(error);
  const mod = readModuleName(error);

  if (isMfaRequired(error) || isStepUpRequired(error)) {
    return { ok: false, kind: 'mfa', code: code ?? 'MFA_REQUIRED', message };
  }
  if (isUnauthenticated(error) || isOrgAccessRevoked(error) || status === 401) {
    return { ok: false, kind: 'auth', code: code ?? 'UNAUTHORIZED', message };
  }
  if (code === 'MODULE_OFF' || code === 'MODULE_DISABLED') {
    return { ok: false, kind: 'module-disabled', code, message, module: mod };
  }
  if (status === 403 || code === 'FORBIDDEN') {
    return { ok: false, kind: 'forbidden', code: code ?? 'FORBIDDEN', message };
  }
  if (status === 404 || code === 'NOT_FOUND') {
    return { ok: false, kind: 'not-found', code: code ?? 'NOT_FOUND', message };
  }
  if (
    status === 413 ||
    status === 415 ||
    status === 422 ||
    code === 'VALIDATION' ||
    code === 'UNSUPPORTED_FILE_TYPE' ||
    code === 'TOO_LARGE'
  ) {
    return { ok: false, kind: 'validation', code, message };
  }
  if (
    status === 409 ||
    code === 'CONFLICT' ||
    code === 'PROJECT_ARCHIVED' ||
    code === 'PROJECT_SITE_LOG_DATE_EXISTS' ||
    code === 'PROJECT_SITE_LOG_PHOTO_LIMIT'
  ) {
    return { ok: false, kind: 'conflict', code: code ?? 'CONFLICT', message };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, kind: 'offline', code, message };
  }
  return { ok: false, kind: 'unknown', code, message };
}

export function isEntityLevelSiteLogNotFoundCode(code: string | null | undefined): boolean {
  return code === 'PROJECT_SITE_LOG_NOT_FOUND' || code === 'PROJECT_SITE_LOG_PHOTO_NOT_FOUND';
}

export type SiteLogFatalErrorSource = 'list' | 'detail' | 'preview' | 'mutation' | 'advisor';

export type SiteLogFatalAction =
  | 'none'
  | 'preview-only'
  | 'refresh-permissions'
  | 'mfa'
  | 'drop-log'
  | 'drop-photo'
  | 'clear-all';

/**
 * Classifies how UI and cache must react to a non-OK server outcome without cross-project leaks:
 * - Preview 404 keeps log detail & cache intact, surfacing only a photo preview error.
 * - Mutation/advisor 403 keeps read access intact, refreshing permissions cleanly.
 * - Read/session auth, module-disabled, or project-level 403/404 clears in-memory state and cache.
 * - Entity-level 404 drops only the deleted log or photo, preserving sibling logs.
 */
export function classifySiteLogFatalAction(
  outcome: { kind: SiteLogsErrorKind; code: string | null },
  source: SiteLogFatalErrorSource,
): SiteLogFatalAction {
  if (outcome.kind === 'mfa') return 'mfa';
  if (source === 'preview' && outcome.kind === 'not-found') return 'preview-only';
  if ((source === 'mutation' || source === 'advisor') && outcome.kind === 'forbidden') {
    return 'refresh-permissions';
  }
  if (
    outcome.kind === 'auth' ||
    outcome.kind === 'module-disabled' ||
    (source !== 'mutation' && source !== 'advisor' && outcome.kind === 'forbidden')
  ) {
    return 'clear-all';
  }
  if (outcome.kind === 'not-found') {
    if (source === 'list' || !isEntityLevelSiteLogNotFoundCode(outcome.code)) {
      return 'clear-all';
    }
    if (outcome.code === 'PROJECT_SITE_LOG_NOT_FOUND') return 'drop-log';
    return 'drop-photo';
  }
  return 'none';
}

export function shouldPurgeSiteLogsCacheForError(kind: SiteLogsErrorKind): boolean {
  return kind === 'auth' || kind === 'mfa' || kind === 'module-disabled' || kind === 'forbidden';
}

export async function purgeSiteLogsCacheOnError(
  cache: Pick<TeamworkSiteLogsCache, 'clear' | 'clearScope' | 'removeProject' | 'removeSiteLog'>,
  scope: { serverUrl: string; orgId: string | null; orgSlug: string; userId: string | null },
  projectId: string,
  kind: SiteLogsErrorKind,
  options?: { code?: string | null; siteLogId?: string | null },
): Promise<void> {
  if (kind === 'not-found' && scope.orgId && scope.userId) {
    const cacheScope = {
      serverUrl: scope.serverUrl,
      orgId: scope.orgId,
      orgSlug: scope.orgSlug,
      userId: scope.userId,
    };
    if (options?.code === 'PROJECT_SITE_LOG_NOT_FOUND' && options.siteLogId) {
      await cache.removeSiteLog(cacheScope, projectId, options.siteLogId);
      return;
    }
    if (options?.code === 'PROJECT_SITE_LOG_PHOTO_NOT_FOUND') {
      return;
    }
    await cache.removeProject(cacheScope, projectId);
    return;
  }
  if (!shouldPurgeSiteLogsCacheForError(kind)) return;
  if (scope.orgId && scope.userId) {
    await cache.clearScope({
      serverUrl: scope.serverUrl,
      orgId: scope.orgId,
      orgSlug: scope.orgSlug,
      userId: scope.userId,
    });
  } else {
    await cache.clear();
  }
}

export function shouldRetainSiteLogIdempotencyKeyAfterError(kind: SiteLogsErrorKind): boolean {
  return kind === 'offline' || kind === 'unknown';
}

export interface SiteLogProjectGenerationToken {
  projectId: string;
  scopeKey: string;
  runGeneration: number;
}

export interface SiteLogProjectGenerationFence {
  bind(scopeKey: string, projectId: string): SiteLogProjectGenerationToken;
  current(): SiteLogProjectGenerationToken | null;
  isCurrent(token: SiteLogProjectGenerationToken): boolean;
  invalidate(): void;
}

/**
 * Binds async loads, photo uploads, fatal errors, and @{gm} advisor runs strictly to
 * (scopeKey, projectId, runGeneration) so switching projects or re-opening sheets never applies
 * stale responses or cross-project fatal errors (learning from #12332).
 */
export function createSiteLogProjectGenerationFence(): SiteLogProjectGenerationFence {
  let runGeneration = 0;
  let active: SiteLogProjectGenerationToken | null = null;
  return {
    bind(scopeKey, projectId) {
      runGeneration += 1;
      active = { scopeKey, projectId, runGeneration };
      return active;
    },
    current() {
      return active;
    },
    isCurrent(token) {
      return (
        active !== null &&
        active.runGeneration === token.runGeneration &&
        active.projectId === token.projectId &&
        active.scopeKey === token.scopeKey
      );
    },
    invalidate() {
      runGeneration += 1;
      active = null;
    },
  };
}

export interface SiteLogAdvisorFenceScope {
  orgId: string;
  projectId: string;
  windowDays: SiteLogAdvisorWindowDays;
}

export interface SiteLogAdvisorRequestFence {
  begin(scope: SiteLogAdvisorFenceScope): number;
  isCurrent(seq: number, scope: SiteLogAdvisorFenceScope): boolean;
  invalidate(): void;
}

export function createSiteLogAdvisorRequestFence(): SiteLogAdvisorRequestFence {
  let activeSeq = 0;
  let activeKey: string | null = null;
  const encodeKey = (s: SiteLogAdvisorFenceScope) => `${s.orgId}|${s.projectId}|${s.windowDays}`;
  return {
    begin(scope) {
      activeSeq += 1;
      activeKey = encodeKey(scope);
      return activeSeq;
    },
    isCurrent(seq, scope) {
      return seq === activeSeq && activeKey !== null && activeKey === encodeKey(scope);
    },
    invalidate() {
      activeSeq += 1;
      activeKey = null;
    },
  };
}

export interface SiteLogsActionLock {
  isBusy(): boolean;
  run<T>(fn: () => Promise<T>): Promise<T | null>;
}

export function createSiteLogsActionLock(): SiteLogsActionLock {
  let busy = false;
  return {
    isBusy: () => busy,
    async run<T>(fn: () => Promise<T>): Promise<T | null> {
      if (busy) return null;
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
      }
    },
  };
}

export interface ScopedSiteLogsIdempotencyStore {
  getOrCreate(scopeKey: string, actionKey: string, crypto: RandomBytesPort): string;
  clearKey(scopeKey: string, actionKey: string): void;
  clearScope(scopeKey: string): void;
  clearAll(): void;
}

export function createScopedSiteLogsIdempotencyStore(): ScopedSiteLogsIdempotencyStore {
  const byScope = new Map<string, Map<string, string>>();
  return {
    getOrCreate(scopeKey, actionKey, crypto) {
      let inner = byScope.get(scopeKey);
      if (!inner) {
        inner = new Map<string, string>();
        byScope.set(scopeKey, inner);
      }
      const existing = inner.get(actionKey);
      if (existing) return existing;
      const fresh = createIdempotencyKey(crypto);
      inner.set(actionKey, fresh);
      return fresh;
    },
    clearKey(scopeKey, actionKey) {
      const inner = byScope.get(scopeKey);
      if (!inner) return;
      inner.delete(actionKey);
      if (inner.size === 0) byScope.delete(scopeKey);
    },
    clearScope(scopeKey) {
      byScope.delete(scopeKey);
    },
    clearAll() {
      byScope.clear();
    },
  };
}

export const sharedSiteLogsIdempotencyStore: ScopedSiteLogsIdempotencyStore =
  createScopedSiteLogsIdempotencyStore();

export function buildSiteLogProposalSignature(
  proposal: Pick<SiteLogAdvisorTaskProposal, 'kind' | 'title' | 'description' | 'siteLogIds'>,
): string {
  const sortedIds = [...proposal.siteLogIds].sort().join(',');
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${sortedIds}:${normTitle}:${normDesc}`;
}

export function buildSiteLogProposalIdempotencyActionKey(
  projectId: string,
  proposal: Pick<SiteLogAdvisorTaskProposal, 'kind' | 'title' | 'description' | 'siteLogIds'>,
): string {
  return `site-log-proposal:${projectId}:${buildSiteLogProposalSignature(proposal)}`;
}

// ============================================================================
// Strongly-typed oRPC wrappers (all 10 projects.siteLogs endpoints)
// ============================================================================

export async function loadProjectSiteLogsFromServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    projectName: string;
    status?: CachedSiteLogStatus;
    portalVisible?: boolean;
    now?: () => number;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<CachedProjectSiteLogsSnapshot>> {
  if (!isValidUuid(input.projectId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_PROJECT_ID', message: null };
  }
  try {
    const res: SiteLogListApiResult = await client.projects.siteLogs.list({
      projectId: input.projectId,
      ...(input.status ? { status: input.status } : {}),
      ...(input.portalVisible !== undefined ? { portalVisible: input.portalVisible } : {}),
      limit: SITE_LOG_LIST_LIMIT,
    });
    return {
      ok: true,
      value: {
        projectId: res.projectId,
        projectName: input.projectName,
        savedAt: (input.now ?? Date.now)(),
        canManage: res.canManage,
        summary: res.summary,
        items: res.items,
        truncated: res.summary.totalLogs > res.items.length,
      },
    };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

export async function loadProjectSiteLogDetailFromServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    siteLogId: string;
    now?: () => number;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<CachedSiteLogDetailSnapshot>> {
  if (!isValidUuid(input.projectId) || !isValidUuid(input.siteLogId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res: SiteLogDetailApiResult = await client.projects.siteLogs.get({
      projectId: input.projectId,
      siteLogId: input.siteLogId,
    });
    return {
      ok: true,
      value: {
        siteLog: res.siteLog,
        canEdit: res.canEdit,
        canManage: res.canManage,
        savedAt: (input.now ?? Date.now)(),
      },
    };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

export async function createProjectSiteLogOnServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    logDate: string;
    title: string;
    summary?: string;
    weather: CachedSiteLogWeather;
    crewCount: number;
    workCompleted?: string;
    blockers?: string;
    safetyNotes?: string;
    status?: CachedSiteLogStatus;
    portalVisible?: boolean;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<SiteLogMutateApiResult>> {
  if (!isValidUuid(input.projectId) || !isValidUuid(input.idempotencyKey)) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  const validDate = validateSiteLogDate(input.logDate);
  if (!validDate) {
    return { ok: false, kind: 'validation', code: 'INVALID_LOG_DATE', message: null };
  }
  const titleCheck = validateSiteLogText(input.title, MAX_SITE_LOG_TITLE_LEN, true);
  if (!titleCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
  }
  const crew = validateSiteLogCrewCount(input.crewCount);
  if (crew === null) {
    return { ok: false, kind: 'validation', code: 'INVALID_CREW_COUNT', message: null };
  }
  const summaryCheck = validateSiteLogText(input.summary ?? '', MAX_SITE_LOG_SUMMARY_LEN, false);
  const workCheck = validateSiteLogText(
    input.workCompleted ?? '',
    MAX_SITE_LOG_WORK_COMPLETED_LEN,
    false,
  );
  const blockersCheck = validateSiteLogText(input.blockers ?? '', MAX_SITE_LOG_BLOCKERS_LEN, false);
  const safetyCheck = validateSiteLogText(
    input.safetyNotes ?? '',
    MAX_SITE_LOG_SAFETY_NOTES_LEN,
    false,
  );
  if (!summaryCheck.ok || !workCheck.ok || !blockersCheck.ok || !safetyCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_TEXT', message: null };
  }

  const nextStatus: CachedSiteLogStatus = input.status ?? 'draft';
  const nextPortalVisible = nextStatus === 'published' && input.portalVisible === true;

  try {
    const res = await client.projects.siteLogs.create({
      projectId: input.projectId,
      logDate: validDate,
      title: titleCheck.value,
      summary: summaryCheck.value,
      weather: input.weather,
      crewCount: crew,
      workCompleted: workCheck.value,
      blockers: blockersCheck.value,
      safetyNotes: safetyCheck.value,
      status: nextStatus,
      portalVisible: nextPortalVisible,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

export async function updateProjectSiteLogOnServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    siteLogId: string;
    logDate?: string;
    title?: string;
    summary?: string;
    weather?: CachedSiteLogWeather;
    crewCount?: number;
    workCompleted?: string;
    blockers?: string;
    safetyNotes?: string;
    portalVisible?: boolean;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<SiteLogMutateApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.siteLogId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }

  let validDate: string | undefined;
  if (input.logDate !== undefined) {
    const parsed = validateSiteLogDate(input.logDate);
    if (!parsed) return { ok: false, kind: 'validation', code: 'INVALID_LOG_DATE', message: null };
    validDate = parsed;
  }
  let validTitle: string | undefined;
  if (input.title !== undefined) {
    const check = validateSiteLogText(input.title, MAX_SITE_LOG_TITLE_LEN, true);
    if (!check.ok) return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
    validTitle = check.value;
  }
  let validCrew: number | undefined;
  if (input.crewCount !== undefined) {
    const parsed = validateSiteLogCrewCount(input.crewCount);
    if (parsed === null) {
      return { ok: false, kind: 'validation', code: 'INVALID_CREW_COUNT', message: null };
    }
    validCrew = parsed;
  }
  const validateOptText = (val: string | undefined, max: number): string | null | undefined => {
    if (val === undefined) return undefined;
    const check = validateSiteLogText(val, max, false);
    return check.ok ? check.value : null;
  };
  const validSummary = validateOptText(input.summary, MAX_SITE_LOG_SUMMARY_LEN);
  const validWork = validateOptText(input.workCompleted, MAX_SITE_LOG_WORK_COMPLETED_LEN);
  const validBlockers = validateOptText(input.blockers, MAX_SITE_LOG_BLOCKERS_LEN);
  const validSafety = validateOptText(input.safetyNotes, MAX_SITE_LOG_SAFETY_NOTES_LEN);
  if (
    validSummary === null ||
    validWork === null ||
    validBlockers === null ||
    validSafety === null
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_TEXT', message: null };
  }

  try {
    const res = await client.projects.siteLogs.update({
      projectId: input.projectId,
      siteLogId: input.siteLogId,
      ...(validDate !== undefined ? { logDate: validDate } : {}),
      ...(validTitle !== undefined ? { title: validTitle } : {}),
      ...(validSummary !== undefined ? { summary: validSummary } : {}),
      ...(input.weather !== undefined ? { weather: input.weather } : {}),
      ...(validCrew !== undefined ? { crewCount: validCrew } : {}),
      ...(validWork !== undefined ? { workCompleted: validWork } : {}),
      ...(validBlockers !== undefined ? { blockers: validBlockers } : {}),
      ...(validSafety !== undefined ? { safetyNotes: validSafety } : {}),
      ...(input.portalVisible !== undefined ? { portalVisible: input.portalVisible } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

/**
 * Optimistic-concurrency publish / unpublish using `expectedUpdatedAt`.
 * Unpublishing to 'draft' always clears `portalVisible` to false.
 */
export async function publishProjectSiteLogOnServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    siteLogId: string;
    status: CachedSiteLogStatus;
    portalVisible?: boolean;
    expectedUpdatedAt: string;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<SiteLogMutateApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.siteLogId) ||
    !isValidUuid(input.idempotencyKey) ||
    !input.expectedUpdatedAt.trim()
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  const safePortalVisible = input.status === 'draft' ? false : input.portalVisible;
  try {
    const res = await client.projects.siteLogs.publish({
      projectId: input.projectId,
      siteLogId: input.siteLogId,
      status: input.status,
      ...(safePortalVisible !== undefined ? { portalVisible: safePortalVisible } : {}),
      expectedUpdatedAt: input.expectedUpdatedAt.trim(),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

export async function deleteProjectSiteLogOnServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    siteLogId: string;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<SiteLogDeleteApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.siteLogId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.siteLogs.delete({
      projectId: input.projectId,
      siteLogId: input.siteLogId,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

export async function updateProjectSiteLogPhotoOnServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    siteLogId: string;
    photoId: string;
    photoKind?: CachedSiteLogPhotoKind;
    caption?: string;
    portalVisible?: boolean;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<SiteLogPhotoMutateApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.siteLogId) ||
    !isValidUuid(input.photoId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  let cleanCaption: string | undefined;
  if (input.caption !== undefined) {
    const check = validateSiteLogText(input.caption, MAX_SITE_LOG_PHOTO_CAPTION_LEN, false);
    if (!check.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_CAPTION', message: null };
    }
    cleanCaption = check.value;
  }
  try {
    const res = await client.projects.siteLogs.photoUpdate({
      projectId: input.projectId,
      siteLogId: input.siteLogId,
      photoId: input.photoId,
      ...(input.photoKind !== undefined ? { photoKind: input.photoKind } : {}),
      ...(cleanCaption !== undefined ? { caption: cleanCaption } : {}),
      ...(input.portalVisible !== undefined ? { portalVisible: input.portalVisible } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

export async function deleteProjectSiteLogPhotoOnServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    siteLogId: string;
    photoId: string;
    idempotencyKey: string;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<SiteLogPhotoDeleteApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.siteLogId) ||
    !isValidUuid(input.photoId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.siteLogs.photoDelete({
      projectId: input.projectId,
      siteLogId: input.siteLogId,
      photoId: input.photoId,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

/**
 * Click-only metered @{gm} Weekly Field Progress Report & Blocker Escalation Advisor.
 * Never auto-call on mount or project switch.
 */
export async function adviseProjectSiteLogsOnServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    windowDays: SiteLogAdvisorWindowDays;
    locale: Locale;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<SiteLogAdvisorApiResult>> {
  if (!isValidUuid(input.projectId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_PROJECT_ID', message: null };
  }
  try {
    const res = await client.projects.siteLogs.advisor({
      projectId: input.projectId,
      windowDays: input.windowDays,
      locale: input.locale,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

/**
 * Per-proposal one-tap human approval creating an escalation task (`projects.siteLogs.applyProposal`).
 * Enforces writer/manager permission, non-archived project, and scope staleness before hitting server.
 */
export async function applyProjectSiteLogProposalOnServer(
  client: SiteLogsClient,
  input: {
    projectId: string;
    proposal: SiteLogAdvisorTaskProposal;
    canApply: boolean;
    isArchived: boolean;
    idempotencyKey: string;
    isScopeCurrent?: () => boolean;
  },
  onKernelError?: (error: unknown) => void,
): Promise<SiteLogsActionOutcome<SiteLogApplyProposalApiResult>> {
  if (input.isArchived) {
    return { ok: false, kind: 'conflict', code: 'PROJECT_ARCHIVED', message: null };
  }
  if (!input.canApply) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  if (input.isScopeCurrent && !input.isScopeCurrent()) {
    return { ok: false, kind: 'conflict', code: 'STALE_ADVISOR_SCOPE', message: null };
  }
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.idempotencyKey) ||
    input.proposal.siteLogIds.length === 0 ||
    !input.proposal.siteLogIds.every(isValidUuid)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_PROPOSAL', message: null };
  }
  try {
    const res = await client.projects.siteLogs.applyProposal({
      projectId: input.projectId,
      title: input.proposal.title,
      description: input.proposal.description,
      kind: input.proposal.kind,
      priority: input.proposal.priority,
      siteLogIds: input.proposal.siteLogIds,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifySiteLogsError(error, onKernelError);
  }
}

// ============================================================================
// Authenticated Header-Only Site Log Photo Preview Fetch (Zero Query Tokens)
// ============================================================================

export interface SiteLogPhotoPreviewData {
  photoId: string;
  mimeType: CachedSiteLogPhotoAllowedMime;
  dataUri: string;
  sizeBytes: number;
}

async function parseHttpProblem(
  response: Response,
): Promise<{ code: string | null; message: string | null }> {
  try {
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { code: null, message: null };
    const o = raw as Record<string, unknown>;
    const code = typeof o['code'] === 'string' && o['code'].trim() ? o['code'].trim() : null;
    const message =
      typeof o['detail'] === 'string' && o['detail'].trim()
        ? o['detail'].trim()
        : typeof o['message'] === 'string' && o['message'].trim()
          ? o['message'].trim()
          : typeof o['title'] === 'string' && o['title'].trim()
            ? o['title'].trim()
            : null;
    return { code, message };
  } catch {
    return { code: null, message: null };
  }
}

function classifyPreviewHttpStatus(
  status: number,
  problem: { code: string | null; message: string | null },
  onKernelError?: (error: unknown) => void,
): Extract<SiteLogsActionOutcome<never>, { ok: false }> {
  const synthetic = { status, code: problem.code, message: problem.message };
  if (status === 401 || status === 403 || problem.code === 'MFA_REQUIRED') {
    onKernelError?.(synthetic);
  }
  if (problem.code === 'MFA_REQUIRED' || problem.code === 'STEP_UP_REQUIRED') {
    return { ok: false, kind: 'mfa', code: problem.code, message: problem.message };
  }
  if (status === 401) {
    return { ok: false, kind: 'auth', code: problem.code ?? 'UNAUTHORIZED', message: problem.message };
  }
  if (problem.code === 'MODULE_OFF' || problem.code === 'MODULE_DISABLED') {
    return { ok: false, kind: 'module-disabled', code: problem.code, message: problem.message };
  }
  if (status === 403) {
    return { ok: false, kind: 'forbidden', code: problem.code ?? 'FORBIDDEN', message: problem.message };
  }
  if (status === 404) {
    return {
      ok: false,
      kind: 'not-found',
      code: problem.code ?? 'PROJECT_SITE_LOG_PHOTO_NOT_FOUND',
      message: problem.message,
    };
  }
  if (status === 413 || status === 415 || status === 422) {
    return { ok: false, kind: 'validation', code: problem.code, message: problem.message };
  }
  return { ok: false, kind: 'unknown', code: problem.code, message: problem.message };
}

/**
 * Fetches a site log photo strictly with Bearer + org headers (zero URL query tokens) from
 * `GET /api/projects/site-logs/photos/:id`, validates PNG/JPEG/WebP MIME & magic bytes,
 * and returns an in-memory data URI for safe thumbnail/full-screen rendering.
 */
export async function fetchProjectSiteLogPhotoPreviewOnServer(
  input: {
    serverUrl: string;
    orgSlug: string;
    photoId: string;
    signal?: AbortSignal;
  },
  deps: {
    fetchFn?: typeof fetch;
    getAccessToken: () => Promise<string | null>;
    onKernelError?: (error: unknown) => void;
  },
): Promise<SiteLogsActionOutcome<SiteLogPhotoPreviewData>> {
  const origin = normalizeServerUrl(input.serverUrl);
  if (!origin || !isValidOrgSlug(input.orgSlug) || !isValidUuid(input.photoId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_TARGET', message: null };
  }

  const accessToken = await deps.getAccessToken();
  if (!accessToken) {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }

  const url = `${origin}/api/projects/site-logs/photos/${encodeURIComponent(input.photoId)}`;
  const headers = requestHeaders(accessToken, input.orgSlug);
  const fetchFn = deps.fetchFn ?? fetch;

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) {
      const problem = await parseHttpProblem(response);
      return classifyPreviewHttpStatus(response.status, problem, deps.onKernelError);
    }

    const declaredMime = normalizeReceiptMimeType(response.headers.get('content-type'));
    if (!declaredMime || !isAllowedSiteLogPhotoMime(declaredMime)) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    const rawLength = response.headers.get('content-length');
    if (rawLength) {
      const parsedLen = Number(rawLength.trim());
      if (Number.isFinite(parsedLen) && parsedLen > MAX_SITE_LOG_PHOTO_UPLOAD_BYTES) {
        return { ok: false, kind: 'validation', code: 'INVALID_PREVIEW_SIZE', message: null };
      }
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_SITE_LOG_PHOTO_UPLOAD_BYTES) {
      return { ok: false, kind: 'validation', code: 'INVALID_PREVIEW_SIZE', message: null };
    }

    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed || !isAllowedSiteLogPhotoMime(sniffed) || sniffed !== declaredMime) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    const base64 = encodeBytesToBase64Chunked(bytes);
    return {
      ok: true,
      value: {
        photoId: input.photoId,
        mimeType: sniffed,
        dataUri: `data:${sniffed};base64,${base64}`,
        sizeBytes: bytes.byteLength,
      },
    };
  } catch (error) {
    return classifySiteLogsError(error, deps.onKernelError);
  }
}

// ============================================================================
// Pure UI filters, Before/After pairing, and label/tone helpers
// ============================================================================

export function filterProjectSiteLogs(
  items: readonly CachedSiteLogItem[],
  statusFilter: SiteLogStatusFilter,
  weatherFilter: CachedSiteLogWeather | 'all' = 'all',
): CachedSiteLogItem[] {
  return items.filter((item) => {
    if (statusFilter !== 'all' && item.status !== statusFilter) return false;
    if (weatherFilter !== 'all' && item.weather !== weatherFilter) return false;
    return true;
  });
}

export interface BeforeAfterPhotoPair {
  index: number;
  before: CachedSiteLogPhotoItem | null;
  after: CachedSiteLogPhotoItem | null;
}

export function pairBeforeAfterPhotos(
  photos: readonly CachedSiteLogPhotoItem[],
): BeforeAfterPhotoPair[] {
  const byOrder = (a: CachedSiteLogPhotoItem, b: CachedSiteLogPhotoItem) =>
    a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt);
  const befores = photos.filter((p) => p.photoKind === 'before').sort(byOrder);
  const afters = photos.filter((p) => p.photoKind === 'after').sort(byOrder);
  const count = Math.max(befores.length, afters.length);
  const pairs: BeforeAfterPhotoPair[] = [];
  for (let i = 0; i < count; i += 1) {
    pairs.push({
      index: i + 1,
      before: befores[i] ?? null,
      after: afters[i] ?? null,
    });
  }
  return pairs;
}

export function siteLogStatusLabelKey(status: CachedSiteLogStatus): MessageKey {
  return status === 'published'
    ? 'teamwork.siteLogs.status.published'
    : 'teamwork.siteLogs.status.draft';
}

export function siteLogStatusTone(status: CachedSiteLogStatus): SiteLogBadgeTone {
  return status === 'published' ? 'success' : 'info';
}

export function siteLogWeatherLabelKey(weather: CachedSiteLogWeather): MessageKey {
  switch (weather) {
    case 'sunny':
      return 'teamwork.siteLogs.weather.sunny';
    case 'cloudy':
      return 'teamwork.siteLogs.weather.cloudy';
    case 'rainy':
      return 'teamwork.siteLogs.weather.rainy';
    case 'stormy':
      return 'teamwork.siteLogs.weather.stormy';
    case 'other':
      return 'teamwork.siteLogs.weather.other';
  }
}

export function siteLogWeatherTone(weather: CachedSiteLogWeather): SiteLogBadgeTone {
  switch (weather) {
    case 'stormy':
      return 'danger';
    case 'rainy':
    case 'sunny':
      return 'warn';
    case 'cloudy':
    case 'other':
      return 'info';
  }
}

export function siteLogPhotoKindLabelKey(kind: CachedSiteLogPhotoKind): MessageKey {
  switch (kind) {
    case 'before':
      return 'teamwork.siteLogs.photos.kind.before';
    case 'after':
      return 'teamwork.siteLogs.photos.kind.after';
    case 'progress':
      return 'teamwork.siteLogs.photos.kind.progress';
    case 'issue':
      return 'teamwork.siteLogs.photos.kind.issue';
  }
}

export function siteLogPhotoKindTone(kind: CachedSiteLogPhotoKind): SiteLogBadgeTone {
  switch (kind) {
    case 'after':
      return 'success';
    case 'issue':
      return 'danger';
    case 'before':
    case 'progress':
      return 'info';
  }
}

export function siteLogQueueErrorLabelKey(code: string | null | undefined): MessageKey {
  switch (code) {
    case 'UNSUPPORTED_FILE_TYPE':
    case 'HTTP_415':
      return 'teamwork.siteLogs.queue.errorUnsupported';
    case 'TOO_LARGE':
    case 'HTTP_413':
      return 'teamwork.siteLogs.queue.errorTooLarge';
    case 'EMPTY_FILE':
      return 'teamwork.siteLogs.queue.errorEmpty';
    case 'LOCAL_FILE_MISSING':
    case 'LOCAL_FILE_UNREADABLE':
      return 'teamwork.siteLogs.queue.errorInvalidSource';
    case 'LOCAL_FILE_INTEGRITY_MISMATCH':
      return 'teamwork.siteLogs.queue.errorIntegrityMismatch';
    case 'PROJECT_SITE_LOG_PHOTO_LIMIT':
      return 'teamwork.siteLogs.queue.errorPhotoLimit';
    case 'FORBIDDEN':
    case 'HTTP_403':
      return 'teamwork.siteLogs.queue.errorForbidden';
    case 'PROJECT_SITE_LOG_NOT_FOUND':
    case 'NOT_FOUND':
    case 'HTTP_404':
      return 'teamwork.siteLogs.queue.errorNotFound';
    case 'PROJECT_ARCHIVED':
    case 'HTTP_409':
      return 'teamwork.siteLogs.queue.errorArchived';
    default:
      return 'teamwork.siteLogs.queue.errorTransient';
  }
}

export function siteLogAdvisorFallbackLabelKey(
  reason: SiteLogAdvisorFallbackReason,
): MessageKey {
  switch (reason) {
    case 'off':
      return 'teamwork.siteLogs.advisor.fallback.off';
    case 'paused':
      return 'teamwork.siteLogs.advisor.fallback.paused';
    case 'forbidden':
      return 'teamwork.siteLogs.advisor.fallback.forbidden';
    case 'budget':
      return 'teamwork.siteLogs.advisor.fallback.budget';
    case 'busy':
      return 'teamwork.siteLogs.advisor.fallback.busy';
    case 'refused':
      return 'teamwork.siteLogs.advisor.fallback.refused';
    case 'unavailable':
      return 'teamwork.siteLogs.advisor.fallback.unavailable';
  }
}

export function siteLogAdvisorProposalKindLabelKey(
  kind: SiteLogAdvisorTaskProposal['kind'],
): MessageKey {
  switch (kind) {
    case 'blocker':
      return 'teamwork.siteLogs.advisor.kind.blocker';
    case 'safety':
      return 'teamwork.siteLogs.advisor.kind.safety';
    case 'weather_delay':
      return 'teamwork.siteLogs.advisor.kind.weather_delay';
    case 'follow_up':
      return 'teamwork.siteLogs.advisor.kind.follow_up';
  }
}

export function siteLogAdvisorPriorityLabelKey(
  priority: SiteLogAdvisorTaskProposal['priority'],
): MessageKey {
  switch (priority) {
    case 'high':
      return 'teamwork.siteLogs.advisor.priority.high';
    case 'medium':
      return 'teamwork.siteLogs.advisor.priority.medium';
    case 'low':
      return 'teamwork.siteLogs.advisor.priority.low';
  }
}

export function siteLogAdvisorPriorityTone(
  priority: SiteLogAdvisorTaskProposal['priority'],
): SiteLogBadgeTone {
  switch (priority) {
    case 'high':
      return 'danger';
    case 'medium':
      return 'warn';
    case 'low':
      return 'info';
  }
}

export function siteLogAdvisorFlagLabelKey(code: SiteLogAdvisorFlagCode): MessageKey {
  switch (code) {
    case 'NO_LOGS_IN_WINDOW':
      return 'teamwork.siteLogs.advisor.flag.NO_LOGS_IN_WINDOW';
    case 'BLOCKERS_REPORTED':
      return 'teamwork.siteLogs.advisor.flag.BLOCKERS_REPORTED';
    case 'SAFETY_NOTES_REPORTED':
      return 'teamwork.siteLogs.advisor.flag.SAFETY_NOTES_REPORTED';
    case 'SEVERE_WEATHER_IMPACT':
      return 'teamwork.siteLogs.advisor.flag.SEVERE_WEATHER_IMPACT';
    case 'UNPUBLISHED_DRAFTS':
      return 'teamwork.siteLogs.advisor.flag.UNPUBLISHED_DRAFTS';
    case 'NO_PORTAL_VISIBLE_LOGS':
      return 'teamwork.siteLogs.advisor.flag.NO_PORTAL_VISIBLE_LOGS';
    case 'MISSING_PHOTO_EVIDENCE':
      return 'teamwork.siteLogs.advisor.flag.MISSING_PHOTO_EVIDENCE';
  }
}

function stableSerializeValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerializeValue(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      if (record[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableSerializeValue(record[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Deterministic 64-bit (dual 32-bit FNV-1a) payload digest for idempotency action keys.
 * Ensures modifying any form field before retrying after an ambiguous failure generates a fresh
 * idempotency key instead of hitting server-side 422 IDEMPOTENCY_MISMATCH.
 */
export function hashSiteLogActionPayload(payload: unknown): string {
  const canonical = stableSerializeValue(payload);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < canonical.length; i += 1) {
    const ch = canonical.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ ((i & 0xff) + 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

// ============================================================================
// Sheet Session Controller (extracted for direct behavioral testing)
// ============================================================================

export type SiteLogFatalResolution =
  | { handled: false; action: 'none' | 'preview-only' }
  | { handled: true; action: 'stale' }
  | { handled: true; action: 'mfa' }
  | { handled: true; action: 'refresh-permissions' }
  | { handled: true; action: 'drop-log'; siteLogId: string | null }
  | { handled: true; action: 'drop-photo'; siteLogId: string | null; photoId: string | null }
  | {
      handled: true;
      action: 'clear-all';
      kind: 'auth' | 'forbidden' | 'not-found' | 'module-disabled';
    };

export interface SiteLogsSheetSessionController {
  bindScope(scopeKey: string, projectId: string): SiteLogProjectGenerationToken;
  invalidate(): void;
  supersedeLoads(): void;
  getActiveToken(): SiteLogProjectGenerationToken | null;
  isContextValid(token: SiteLogProjectGenerationToken | null): boolean;
  resolveFatalError(input: {
    outcome: Extract<SiteLogsActionOutcome<never>, { ok: false }>;
    source: SiteLogFatalErrorSource;
    token: SiteLogProjectGenerationToken | null;
    cache: TeamworkSiteLogsCache;
    scope: { serverUrl: string; orgId: string | null; orgSlug: string; userId: string | null };
    projectId: string;
    siteLogId?: string | null;
    photoId?: string | null;
  }): Promise<SiteLogFatalResolution>;
  loadList(input: {
    token: SiteLogProjectGenerationToken | null;
    silent?: boolean;
    isOfflineOrReadOnly: boolean;
    client: SiteLogsClient;
    cache: TeamworkSiteLogsCache;
    cacheScope: TeamworkSiteLogsCacheScope | null;
    projectId: string;
    projectName: string;
    onKernelError?: (error: unknown) => void;
    onStart(silent: boolean): void;
    onCachedSnapshot(snapshot: CachedProjectSiteLogsSnapshot): void;
    onLiveSnapshot(snapshot: CachedProjectSiteLogsSnapshot): void;
    onFatal(outcome: Extract<SiteLogsActionOutcome<never>, { ok: false }>): Promise<boolean>;
    onError(): void;
    onFinish(): void;
  }): Promise<void>;
  loadDetail(input: {
    token: SiteLogProjectGenerationToken | null;
    siteLogId: string;
    silent?: boolean;
    isOfflineOrReadOnly: boolean;
    client: SiteLogsClient;
    cache: TeamworkSiteLogsCache;
    cacheScope: TeamworkSiteLogsCacheScope | null;
    projectId: string;
    getSelectedLogId(): string | null;
    getCachedItem(siteLogId: string): {
      item: CachedSiteLogItem;
      savedAt: number;
      canEdit: boolean;
      canManage: boolean;
    } | null;
    onKernelError?: (error: unknown) => void;
    onStart(silent: boolean): void;
    onCachedDetail(detail: CachedSiteLogDetailSnapshot): void;
    onLiveDetail(detail: CachedSiteLogDetailSnapshot): void;
    onFatal(
      outcome: Extract<SiteLogsActionOutcome<never>, { ok: false }>,
      siteLogId: string,
    ): Promise<boolean>;
    onError(): void;
    onOfflineFinish(): void;
    onFinish(): void;
  }): Promise<void>;
  applyAdvisorProposal(input: {
    token: SiteLogProjectGenerationToken | null;
    client: SiteLogsClient;
    idempotencyStore: ScopedSiteLogsIdempotencyStore;
    scopeKey: string;
    crypto: RandomBytesPort;
    projectId: string;
    proposal: SiteLogAdvisorTaskProposal;
    canApply: boolean;
    isArchived: boolean;
    onKernelError?: (error: unknown) => void;
    onFatal(outcome: Extract<SiteLogsActionOutcome<never>, { ok: false }>): Promise<boolean>;
  }): Promise<
    | { status: 'stale-context' }
    | { status: 'stale-advisor'; clearAdvisorResult: boolean; reloadList: boolean }
    | { status: 'fatal' }
    | { status: 'error'; code: string | null }
    | { status: 'applied'; taskId: string }
  >;
}

/**
 * Coordinates the sheet's generation token, list/detail loads, fatal error routing, and
 * click-only advisor proposal application. `bindScope()` must only be called from the scope
 * effect (never during render) so re-renders never invalidate in-flight async loads.
 */
export function createSiteLogsSheetSessionController(deps?: {
  isScopeStillActive?: () => boolean;
}): SiteLogsSheetSessionController {
  const fence = createSiteLogProjectGenerationFence();
  let activeToken: SiteLogProjectGenerationToken | null = null;
  let listLoadSeq = 0;
  let detailLoadSeq = 0;

  const isContextValid = (token: SiteLogProjectGenerationToken | null): boolean => {
    if (!token) return false;
    if (!fence.isCurrent(token)) return false;
    if (deps?.isScopeStillActive && !deps.isScopeStillActive()) return false;
    return true;
  };

  return {
    bindScope(scopeKey, projectId) {
      activeToken = fence.bind(scopeKey, projectId);
      listLoadSeq += 1;
      detailLoadSeq += 1;
      return activeToken;
    },
    invalidate() {
      fence.invalidate();
      activeToken = null;
      listLoadSeq += 1;
      detailLoadSeq += 1;
    },
    supersedeLoads() {
      listLoadSeq += 1;
      detailLoadSeq += 1;
    },
    getActiveToken() {
      return activeToken;
    },
    isContextValid,
    async resolveFatalError(input) {
      if (!isContextValid(input.token)) {
        return { handled: true, action: 'stale' };
      }

      const action = classifySiteLogFatalAction(input.outcome, input.source);
      if (action === 'none' || action === 'preview-only') {
        return { handled: false, action };
      }
      if (action === 'mfa') {
        await purgeSiteLogsCacheOnError(input.cache, input.scope, input.projectId, 'mfa');
        return { handled: true, action: 'mfa' };
      }
      if (action === 'refresh-permissions') {
        return { handled: true, action: 'refresh-permissions' };
      }
      if (action === 'drop-log') {
        const siteLogId = input.siteLogId ?? null;
        if (siteLogId) {
          await purgeSiteLogsCacheOnError(input.cache, input.scope, input.projectId, 'not-found', {
            code: input.outcome.code,
            siteLogId,
          });
        }
        return { handled: true, action: 'drop-log', siteLogId };
      }
      if (action === 'drop-photo') {
        return {
          handled: true,
          action: 'drop-photo',
          siteLogId: input.siteLogId ?? null,
          photoId: input.photoId ?? null,
        };
      }

      // action === 'clear-all'
      const clearKind =
        input.outcome.kind === 'module-disabled' ||
        input.outcome.kind === 'forbidden' ||
        input.outcome.kind === 'not-found' ||
        input.outcome.kind === 'auth'
          ? input.outcome.kind
          : 'forbidden';
      await purgeSiteLogsCacheOnError(input.cache, input.scope, input.projectId, clearKind, {
        code: input.outcome.code,
        siteLogId: input.siteLogId,
      });
      return { handled: true, action: 'clear-all', kind: clearKind };
    },
    async loadList(input) {
      const token = input.token;
      if (!isContextValid(token)) return;
      const seq = listLoadSeq + 1;
      listLoadSeq = seq;
      const startEpoch = input.cache.epoch();

      input.onStart(Boolean(input.silent));

      if (input.cacheScope) {
        const cached = await input.cache.loadProject(input.cacheScope, input.projectId);
        if (isContextValid(token) && seq === listLoadSeq && cached) {
          input.onCachedSnapshot(cached);
        }
      }

      if (input.isOfflineOrReadOnly) {
        if (isContextValid(token) && seq === listLoadSeq) {
          input.onFinish();
        }
        return;
      }

      const res = await loadProjectSiteLogsFromServer(
        input.client,
        { projectId: input.projectId, projectName: input.projectName },
        input.onKernelError,
      );
      if (!isContextValid(token) || seq !== listLoadSeq) return;

      if (!res.ok) {
        const fatal = await input.onFatal(res);
        if (!fatal && isContextValid(token) && seq === listLoadSeq) {
          input.onError();
        }
        if (isContextValid(token) && seq === listLoadSeq) {
          input.onFinish();
        }
        return;
      }

      input.onLiveSnapshot(res.value);
      input.onFinish();

      if (input.cacheScope) {
        await input.cache.saveProject(input.cacheScope, res.value, { expectedEpoch: startEpoch });
      }
    },
    async loadDetail(input) {
      const token = input.token;
      if (!isContextValid(token) || input.getSelectedLogId() !== input.siteLogId) return;
      const seq = detailLoadSeq + 1;
      detailLoadSeq = seq;
      const startEpoch = input.cache.epoch();

      input.onStart(Boolean(input.silent));

      const cached = input.getCachedItem(input.siteLogId);
      if (cached && isContextValid(token) && seq === detailLoadSeq) {
        input.onCachedDetail({
          siteLog: cached.item,
          canEdit: cached.canEdit,
          canManage: cached.canManage,
          savedAt: cached.savedAt,
        });
      }

      if (input.isOfflineOrReadOnly) {
        if (isContextValid(token) && seq === detailLoadSeq) {
          input.onOfflineFinish();
        }
        return;
      }

      const res = await loadProjectSiteLogDetailFromServer(
        input.client,
        { projectId: input.projectId, siteLogId: input.siteLogId },
        input.onKernelError,
      );
      if (
        !isContextValid(token) ||
        seq !== detailLoadSeq ||
        input.getSelectedLogId() !== input.siteLogId
      ) {
        return;
      }

      if (!res.ok) {
        const fatal = await input.onFatal(res, input.siteLogId);
        if (!fatal && isContextValid(token) && seq === detailLoadSeq) {
          input.onError();
        }
        if (isContextValid(token) && seq === detailLoadSeq) {
          input.onFinish();
        }
        return;
      }

      input.onLiveDetail(res.value);
      input.onFinish();

      if (input.cacheScope) {
        await input.cache.saveSiteLogDetail(input.cacheScope, input.projectId, res.value, {
          expectedEpoch: startEpoch,
        });
      }
    },
    async applyAdvisorProposal(input) {
      const token = input.token;
      if (!isContextValid(token)) return { status: 'stale-context' };

      const actionKey = buildSiteLogProposalIdempotencyActionKey(input.projectId, input.proposal);
      const idempotencyKey = input.idempotencyStore.getOrCreate(
        input.scopeKey,
        actionKey,
        input.crypto,
      );

      const res = await applyProjectSiteLogProposalOnServer(
        input.client,
        {
          projectId: input.projectId,
          proposal: input.proposal,
          canApply: input.canApply,
          isArchived: input.isArchived,
          idempotencyKey,
          isScopeCurrent: () => isContextValid(token),
        },
        input.onKernelError,
      );

      if (!isContextValid(token)) return { status: 'stale-context' };

      if (!res.ok) {
        if (!shouldRetainSiteLogIdempotencyKeyAfterError(res.kind)) {
          input.idempotencyStore.clearKey(input.scopeKey, actionKey);
        }
        if (res.code === 'STALE_ADVISOR_SCOPE') {
          return { status: 'stale-advisor', clearAdvisorResult: false, reloadList: false };
        }
        // A cited log was deleted after the advisor ran: clear the stale advisor output and
        // refresh the log list without wiping access or the project's offline cache.
        if (res.code === 'PROJECT_SITE_LOG_NOT_FOUND') {
          return { status: 'stale-advisor', clearAdvisorResult: true, reloadList: true };
        }
        const fatal = await input.onFatal(res);
        if (fatal) return { status: 'fatal' };
        return { status: 'error', code: res.code };
      }

      input.idempotencyStore.clearKey(input.scopeKey, actionKey);
      return { status: 'applied', taskId: res.value.taskId };
    },
  };
}

export const MAX_SITE_LOG_PREVIEW_CACHE_BYTES = 16 * 1024 * 1024;
export const MAX_SITE_LOG_AUTO_PREVIEW_COUNT = 6;

export interface SiteLogPreviewCacheEntry {
  loading: boolean;
  error: boolean;
  data: SiteLogPhotoPreviewData | null;
}

/**
 * Computes which photo IDs should be queued for authenticated preview fetching:
 * - Auto-previews up to 6 photos whose combined size stays within the 16 MiB budget
 *   (always allowing at least 1 photo so a single <= 10 MiB photo still loads).
 * - Adds explicitly requested photo IDs.
 * - Excludes photos that are already loaded, currently loading, or were previously evicted
 *   by the memory budget (until the user explicitly taps "Load preview" again, which removes
 *   them from `evictedIds`).
 * - Prioritizes `pinnedFullscreenId` and `pinnedTappedId` first so tapped or fullscreen
 *   photos never wait behind background thumbnails.
 */
export function selectPendingSiteLogPreviewIds(input: {
  photos: readonly Pick<CachedSiteLogPhotoItem, 'id' | 'sizeBytes'>[];
  currentMap: Readonly<Record<string, SiteLogPreviewCacheEntry>>;
  requestedIds: readonly string[];
  evictedIds: ReadonlySet<string>;
  pinnedTappedId?: string | null;
  pinnedFullscreenId?: string | null;
  budgetBytes?: number;
  maxAutoCount?: number;
}): string[] {
  const budgetBytes = input.budgetBytes ?? MAX_SITE_LOG_PREVIEW_CACHE_BYTES;
  const maxAutoCount = input.maxAutoCount ?? MAX_SITE_LOG_AUTO_PREVIEW_COUNT;
  const knownIds = new Set(input.photos.map((p) => p.id));

  const candidateIds: string[] = [];
  const pushUnique = (id: string | null | undefined) => {
    if (!id || !knownIds.has(id)) return;
    if (candidateIds.includes(id)) return;
    candidateIds.push(id);
  };

  pushUnique(input.pinnedFullscreenId);
  pushUnique(input.pinnedTappedId);

  let autoCount = 0;
  let autoBytes = 0;
  for (const photo of input.photos) {
    const sz = Math.max(0, photo.sizeBytes);
    if (autoCount >= maxAutoCount || (autoCount > 0 && autoBytes + sz > budgetBytes)) {
      break;
    }
    autoCount += 1;
    autoBytes += sz;
    if (!input.evictedIds.has(photo.id)) {
      pushUnique(photo.id);
    }
  }

  for (const reqId of input.requestedIds) {
    if (!input.evictedIds.has(reqId)) {
      pushUnique(reqId);
    }
  }

  return candidateIds.filter((id) => {
    if (input.evictedIds.has(id)) return false;
    const cur = input.currentMap[id];
    return !cur || (!cur.data && !cur.loading);
  });
}

/**
 * Inserts a newly loaded preview at the newest end of the cache map and evicts oldest loaded
 * entries until total loaded bytes <= `budgetBytes`, never evicting `justLoadedId`,
 * `pinnedTappedId`, or `pinnedFullscreenId`. Returns both the updated map and the evicted IDs
 * so the caller can mark them evicted and prevent the effect from auto-refetching them.
 */
export function evictSiteLogPreviewsOverBudget(input: {
  currentMap: Readonly<Record<string, SiteLogPreviewCacheEntry>>;
  justLoadedId: string;
  loadedData: SiteLogPhotoPreviewData;
  pinnedTappedId?: string | null;
  pinnedFullscreenId?: string | null;
  budgetBytes?: number;
}): {
  next: Record<string, SiteLogPreviewCacheEntry>;
  evictedIds: string[];
} {
  const budgetBytes = input.budgetBytes ?? MAX_SITE_LOG_PREVIEW_CACHE_BYTES;
  const next: Record<string, SiteLogPreviewCacheEntry> = { ...input.currentMap };
  delete next[input.justLoadedId];
  next[input.justLoadedId] = { loading: false, error: false, data: input.loadedData };

  const protectedIds = new Set<string>([input.justLoadedId]);
  if (input.pinnedTappedId) protectedIds.add(input.pinnedTappedId);
  if (input.pinnedFullscreenId) protectedIds.add(input.pinnedFullscreenId);

  let totalBytes = 0;
  const loadedKeys: string[] = [];
  for (const [key, entry] of Object.entries(next)) {
    if (entry.data) {
      loadedKeys.push(key);
      totalBytes += Math.max(0, entry.data.sizeBytes);
    }
  }

  const evictedIds: string[] = [];
  for (const key of loadedKeys) {
    if (totalBytes <= budgetBytes) break;
    if (protectedIds.has(key)) continue;
    const entry = next[key];
    if (entry?.data) {
      totalBytes -= Math.max(0, entry.data.sizeBytes);
      delete next[key];
      evictedIds.push(key);
    }
  }

  return { next, evictedIds };
}
