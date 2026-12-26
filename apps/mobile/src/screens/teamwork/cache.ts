// SPDX-License-Identifier: AGPL-3.0-only
// Offline-tolerant encrypted read cache for mobile Teamwork My Work (issue #10091)
// and Project Alerts (issue #10128).
// Strictly scoped by (serverUrl, orgId, userId), written atomically in Keychain-safe UTF-8 chunks
// with epoch/generation isolation, and completely wiped on sign-out or org switch.

import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.cache.meta.v1';
const STAGE_KEY = 'ludy.teamwork.cache.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.cache.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.cache.v1.';

const ALERTS_META_KEY = 'ludy.teamwork.alerts.meta.v1';
const ALERTS_STAGE_KEY = 'ludy.teamwork.alerts.stage.v1';
const ALERTS_VERIFIED_ORG_KEY = 'ludy.teamwork.alerts.org.v1';
const ALERTS_GEN_CHUNK_PREFIX = 'ludy.teamwork.alerts.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 32;
const MAX_CHUNK_BYTES = 1600;
const MAX_CACHED_TODOS = 80;
const MAX_CACHED_TASKS = 80;
const MAX_CACHED_TODAY_ALERTS = 30;
const MAX_CACHED_DELIVERABLE_ALERTS = 20;
const MAX_CACHED_RETAINER_ALERTS = 20;
const MAX_CACHED_OVERLOAD_ALERTS = 10;
const MAX_CACHED_ONBOARDING_PACKS = 20;
const MAX_CACHED_ONBOARDING_ITEMS_PER_PACK = 50;
const MAX_CACHED_ONBOARDING_ALERTS = 25;
const MAX_TITLE_LEN = 300;
const MAX_TAG_LEN = 40;
const MAX_TAGS = 10;
const DECIMAL_STRING_RE = /^-?\d+(?:\.\d+)?$/;

export const MANAGER_ONLY_PROJECT_TODAY_KEYS: ReadonlySet<string> = new Set([
  'projects.budgetWarning',
  'projects.budgetExceeded',
  'projects.costBudgetWarning',
  'projects.costBudgetExceeded',
  'projects.marginNegative',
  'projects.marginThin',
  'projects.okrSlippingProjects',
  'projects.milestonePendingAcceptance',
  'projects.milestoneBillingOverdue',
  'projects.retainerHoursCapOver',
  'projects.retainerHoursCapWarning',
  'projects.retainerRenewalDue',
  'projects.expensesMissingVoucher',
  'projects.expensesUnbilledPassthrough',
  'projects.timesheetPendingApproval',
  'projects.timeUnbilledStale',
  'projects.changeOrdersPendingClient',
  'projects.esignUnsignedOverdue',
  'projects.portalCsatRecoveryNeeded',
  'projects.retentionReleaseDueSoon',
  'projects.warrantyExpiringSoon',
  'projects.warrantyDefectSlaBreach',
]);

export function isManagerOnlyProjectTodayKey(key: string): boolean {
  return MANAGER_ONLY_PROJECT_TODAY_KEYS.has(key);
}

export type CachedTodoDueGroup = 'overdue' | 'today' | 'next7' | 'later' | 'none';
export type CachedTodoPriority = 1 | 2 | 3 | 4;

export interface CachedMyWorkTodo {
  id: string;
  title: string;
  priority: CachedTodoPriority;
  tags: string[];
  dueOn: string | null;
  dueTime: string | null;
  timeZone: string;
  group: CachedTodoDueGroup | null;
  overdue: boolean;
  stepsDone: number;
  stepsTotal: number;
  hasRecurrence: boolean;
  tainted: boolean;
  revision: number;
}

export interface CachedMyWorkTask {
  id: string;
  title: string;
  status: string;
  due: string | null;
  group: CachedTodoDueGroup;
  overdue: boolean;
  tainted: boolean;
  stepsDone: number;
  stepsTotal: number;
  projectId: string | null;
  projectName: string | null;
}

export type CachedOnboardingSopItemStatus = 'acknowledged' | 'outdated' | 'pending';

export interface CachedOnboardingSopItem {
  noteId: string;
  title: string;
  position: number;
  required: boolean;
  currentRevision: number;
  acknowledgedRevision: number | null;
  status: CachedOnboardingSopItemStatus;
}

export interface CachedOnboardingSopPack {
  assignmentId: string;
  packId: string;
  title: string;
  roleLabel: string | null;
  dueOn: string | null;
  totalItems: number;
  requiredItems: number;
  acknowledgedCount: number;
  requiredAcknowledgedCount: number;
  outdatedCount: number;
  pendingCount: number;
  completed: boolean;
  items: CachedOnboardingSopItem[];
}

export interface CachedOnboardingSopAlert {
  id: string;
  packId: string;
  packTitle: string;
  roleLabel: string | null;
  noteId: string;
  noteTitle: string;
  currentRevision: number;
  required: boolean;
  status: 'pending' | 'outdated';
  dueOn: string | null;
}

export interface CachedMyWorkSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  timeZone: string;
  savedAt: number;
  todos: CachedMyWorkTodo[];
  tasks: CachedMyWorkTask[];
  tasksTruncated: boolean;
  projectsAvailable: boolean;
  noSeatHint: boolean;
  onboardingPacks?: CachedOnboardingSopPack[];
}

export type CachedProjectAlertUrgency = 'urgent' | 'soon' | 'info';
export type CachedProjectTodayKind = 'proposal' | 'flag' | 'message' | 'deadline';
export type CachedRetainerBurnStatus = 'none' | 'healthy' | 'warning_80' | 'over_100';
export type CachedRetainerRenewalStatus = 'none' | 'upcoming_30' | 'urgent_7' | 'expired';
export type CachedRetainerCadence = 'monthly' | 'quarterly';

export interface CachedProjectTodayAlert {
  id: string;
  kind: CachedProjectTodayKind;
  urgency: CachedProjectAlertUrgency;
  titleKey: string;
  titleParams: Record<string, string | number>;
  count: number | null;
  amount: string | null;
  currency: string | null;
  dueAt: string | null;
  href: string | null;
  managerOnly: boolean;
}

export interface CachedProjectDeliverableAlert {
  id: string;
  projectId: string;
  projectName: string;
  portalLinkId: string;
  portalLabel: string;
  pendingCount: number;
  changesRequestedCount: number;
  openFeedbackCount: number;
  latestAuthorName: string | null;
  latestCreatedAt: string | null;
}

export interface CachedProjectRetainerAlert {
  id: string;
  projectId: string;
  projectName: string;
  periodKey: string;
  cadence: CachedRetainerCadence;
  burnStatus: CachedRetainerBurnStatus;
  burnPct: string | null;
  usedBillableHours: string;
  effectiveCapHours: string | null;
  overageHours: string;
  renewalStatus: CachedRetainerRenewalStatus;
  renewalOn: string | null;
  daysUntilRenewal: number | null;
  feeAmount: string | null;
  feeCurrency: string | null;
}

export interface CachedTeamOverloadAlert {
  userId: string;
  displayName: string;
  activeTaskCount: number;
  overdueTaskCount: number;
  projectCount: number;
}

export interface CachedProjectAlertsSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  cachedRole?: string | null;
  savedAt: number;
  isManagerScoped: boolean;
  alertsAvailable: boolean;
  truncated: boolean;
  todayAlerts: CachedProjectTodayAlert[];
  deliverableAlerts: CachedProjectDeliverableAlert[];
  retainerAlerts: CachedProjectRetainerAlert[];
  overloadAlerts: CachedTeamOverloadAlert[];
  onboardingSopAlerts?: CachedOnboardingSopAlert[];
}

export interface TeamworkCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkCache {
  epoch(): number;
  alertsEpoch(): number;
  load(scope: TeamworkCacheScope): Promise<CachedMyWorkSnapshot | null>;
  loadByVerifiedSlug(serverUrl: string, orgSlug: string, userId: string | null): Promise<CachedMyWorkSnapshot | null>;
  resolveVerifiedOrgId(serverUrl: string, orgSlug: string, userId: string | null): Promise<string | null>;
  save(
    snapshot: Omit<CachedMyWorkSnapshot, 'v'>,
    options?: { expectedEpoch?: number },
  ): Promise<boolean>;
  loadAlerts(scope: TeamworkCacheScope): Promise<CachedProjectAlertsSnapshot | null>;
  loadAlertsByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedProjectAlertsSnapshot | null>;
  saveAlerts(
    snapshot: Omit<CachedProjectAlertsSnapshot, 'v'>,
    options?: { expectedEpoch?: number },
  ): Promise<boolean>;
  clearAlertsScope(scope: TeamworkCacheScope): Promise<void>;
  clearScope(scope: TeamworkCacheScope): Promise<void>;
  clear(): Promise<void>;
}

const encoder = new TextEncoder();

function truncateText(value: string | null | undefined, max = MAX_TITLE_LEN): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}...`;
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

function isValidDueGroup(value: unknown): value is CachedTodoDueGroup {
  return value === 'overdue' || value === 'today' || value === 'next7' || value === 'later' || value === 'none';
}

function isValidPriority(value: unknown): value is CachedTodoPriority {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

interface CacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  timeZone: string;
  savedAt: number;
  chunks: number;
}

interface CacheStage {
  v: number;
  gen: number;
  chunks: number;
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
  const c = raw as Record<string, unknown>;
  return (
    c.v === CACHE_VERSION &&
    typeof c.gen === 'number' &&
    Number.isInteger(c.gen) &&
    c.gen >= 1 &&
    isNonEmptyString(c.serverUrl) &&
    isNonEmptyString(c.orgId) &&
    isNonEmptyString(c.orgSlug) &&
    isNonEmptyString(c.userId) &&
    isNonEmptyString(c.timeZone) &&
    typeof c.savedAt === 'number' &&
    Number.isFinite(c.savedAt) &&
    typeof c.chunks === 'number' &&
    Number.isInteger(c.chunks) &&
    c.chunks >= 1 &&
    c.chunks <= MAX_CHUNKS
  );
}

function isCacheStage(raw: unknown): raw is CacheStage {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    c.v === CACHE_VERSION &&
    typeof c.gen === 'number' &&
    Number.isInteger(c.gen) &&
    c.gen >= 1 &&
    typeof c.chunks === 'number' &&
    Number.isInteger(c.chunks) &&
    c.chunks >= 1 &&
    c.chunks <= MAX_CHUNKS
  );
}

function isVerifiedOrgRecord(raw: unknown): raw is VerifiedOrgRecord {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    c.v === CACHE_VERSION &&
    isNonEmptyString(c.serverUrl) &&
    isNonEmptyString(c.orgSlug) &&
    isNonEmptyString(c.userId) &&
    isNonEmptyString(c.orgId)
  );
}

function parseCachedTodo(raw: unknown): CachedMyWorkTodo | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(t.id) ||
    !isNonEmptyString(t.title) ||
    !isValidPriority(t.priority) ||
    !isNonEmptyString(t.timeZone) ||
    typeof t.overdue !== 'boolean' ||
    typeof t.revision !== 'number' ||
    !Number.isInteger(t.revision) ||
    t.revision < 1
  ) {
    return null;
  }
  const tags = Array.isArray(t.tags)
    ? t.tags
        .filter((x): x is string => isNonEmptyString(x))
        .slice(0, MAX_TAGS)
        .map((x) => truncateText(x, MAX_TAG_LEN))
    : [];
  const group = t.group === null ? null : isValidDueGroup(t.group) ? t.group : null;
  return {
    id: t.id.trim().slice(0, 128),
    title: truncateText(t.title, MAX_TITLE_LEN),
    priority: t.priority,
    tags,
    dueOn: isNonEmptyString(t.dueOn) ? t.dueOn.trim().slice(0, 16) : null,
    dueTime: isNonEmptyString(t.dueTime) ? t.dueTime.trim().slice(0, 16) : null,
    timeZone: t.timeZone.trim().slice(0, 80),
    group,
    overdue: t.overdue,
    stepsDone: typeof t.stepsDone === 'number' && Number.isInteger(t.stepsDone) && t.stepsDone >= 0 ? t.stepsDone : 0,
    stepsTotal: typeof t.stepsTotal === 'number' && Number.isInteger(t.stepsTotal) && t.stepsTotal >= 0 ? t.stepsTotal : 0,
    hasRecurrence: t.hasRecurrence === true,
    tainted: t.tainted === true,
    revision: t.revision,
  };
}

function parseCachedTask(raw: unknown): CachedMyWorkTask | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(t.id) ||
    !isNonEmptyString(t.title) ||
    !isNonEmptyString(t.status) ||
    !isValidDueGroup(t.group) ||
    typeof t.overdue !== 'boolean'
  ) {
    return null;
  }
  return {
    id: t.id.trim().slice(0, 128),
    title: truncateText(t.title, MAX_TITLE_LEN),
    status: t.status.trim().slice(0, 40),
    due: isNonEmptyString(t.due) ? t.due.trim().slice(0, 64) : null,
    group: t.group,
    overdue: t.overdue,
    tainted: t.tainted === true,
    stepsDone: typeof t.stepsDone === 'number' && Number.isInteger(t.stepsDone) && t.stepsDone >= 0 ? t.stepsDone : 0,
    stepsTotal: typeof t.stepsTotal === 'number' && Number.isInteger(t.stepsTotal) && t.stepsTotal >= 0 ? t.stepsTotal : 0,
    projectId: isNonEmptyString(t.projectId) ? t.projectId.trim().slice(0, 128) : null,
    projectName: isNonEmptyString(t.projectName) ? truncateText(t.projectName, 160) : null,
  };
}

function isValidOnboardingStatus(value: unknown): value is CachedOnboardingSopItemStatus {
  return value === 'acknowledged' || value === 'outdated' || value === 'pending';
}

function parseCachedOnboardingSopItem(raw: unknown): CachedOnboardingSopItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.noteId) ||
    !isNonEmptyString(item.title) ||
    typeof item.currentRevision !== 'number' ||
    !Number.isInteger(item.currentRevision) ||
    item.currentRevision < 1 ||
    !isValidOnboardingStatus(item.status)
  ) {
    return null;
  }
  const acknowledgedRevision =
    typeof item.acknowledgedRevision === 'number' &&
    Number.isInteger(item.acknowledgedRevision) &&
    item.acknowledgedRevision >= 1
      ? item.acknowledgedRevision
      : null;
  return {
    noteId: item.noteId.trim().slice(0, 128),
    title: truncateText(item.title, MAX_TITLE_LEN),
    position:
      typeof item.position === 'number' && Number.isInteger(item.position) && item.position >= 0
        ? item.position
        : 0,
    required: item.required !== false,
    currentRevision: item.currentRevision,
    acknowledgedRevision,
    status: item.status,
  };
}

function parseCachedOnboardingSopPack(raw: unknown): CachedOnboardingSopPack | null {
  if (!raw || typeof raw !== 'object') return null;
  const pack = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(pack.assignmentId) ||
    !isNonEmptyString(pack.packId) ||
    !isNonEmptyString(pack.title)
  ) {
    return null;
  }
  const parsedAll = Array.isArray(pack.items)
    ? pack.items
        .slice(0, MAX_CACHED_ONBOARDING_ITEMS_PER_PACK * 2)
        .map(parseCachedOnboardingSopItem)
        .filter((item): item is CachedOnboardingSopItem => item !== null)
    : [];
  const items =
    parsedAll.length <= MAX_CACHED_ONBOARDING_ITEMS_PER_PACK
      ? parsedAll
      : [
          ...parsedAll.filter((item) => item.status !== 'acknowledged'),
          ...parsedAll.filter((item) => item.status === 'acknowledged'),
        ]
          .slice(0, MAX_CACHED_ONBOARDING_ITEMS_PER_PACK)
          .sort((a, b) => a.position - b.position);
  const totalItems = parsedAll.length;
  const requiredItems = parsedAll.filter((i) => i.required).length;
  const acknowledgedCount = parsedAll.filter((i) => i.status === 'acknowledged').length;
  const requiredAcknowledgedCount = parsedAll.filter(
    (i) => i.required && i.status === 'acknowledged',
  ).length;
  const outdatedCount = parsedAll.filter((i) => i.status === 'outdated').length;
  const pendingCount = parsedAll.filter((i) => i.status === 'pending').length;
  const wasInputTruncated = Array.isArray(pack.items) && pack.items.length > parsedAll.length;
  const completed =
    !wasInputTruncated &&
    (pack.completed !== false) &&
    parsedAll.every((i) => !i.required || i.status === 'acknowledged');
  return {
    assignmentId: pack.assignmentId.trim().slice(0, 128),
    packId: pack.packId.trim().slice(0, 128),
    title: truncateText(pack.title, 160),
    roleLabel: isNonEmptyString(pack.roleLabel) ? truncateText(pack.roleLabel, 80) : null,
    dueOn: isNonEmptyString(pack.dueOn) ? pack.dueOn.trim().slice(0, 16) : null,
    totalItems,
    requiredItems,
    acknowledgedCount,
    requiredAcknowledgedCount,
    outdatedCount,
    pendingCount,
    completed,
    items,
  };
}

function parseCachedOnboardingSopAlert(raw: unknown): CachedOnboardingSopAlert | null {
  if (!raw || typeof raw !== 'object') return null;
  const alert = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(alert.id) ||
    !isNonEmptyString(alert.packId) ||
    !isNonEmptyString(alert.packTitle) ||
    !isNonEmptyString(alert.noteId) ||
    !isNonEmptyString(alert.noteTitle) ||
    typeof alert.currentRevision !== 'number' ||
    !Number.isInteger(alert.currentRevision) ||
    alert.currentRevision < 1 ||
    (alert.status !== 'pending' && alert.status !== 'outdated')
  ) {
    return null;
  }
  return {
    id: alert.id.trim().slice(0, 160),
    packId: alert.packId.trim().slice(0, 128),
    packTitle: truncateText(alert.packTitle, 160),
    roleLabel: isNonEmptyString(alert.roleLabel) ? truncateText(alert.roleLabel, 80) : null,
    noteId: alert.noteId.trim().slice(0, 128),
    noteTitle: truncateText(alert.noteTitle, MAX_TITLE_LEN),
    currentRevision: alert.currentRevision,
    required: alert.required !== false,
    status: alert.status,
    dueOn: isNonEmptyString(alert.dueOn) ? alert.dueOn.trim().slice(0, 16) : null,
  };
}

function sanitizeSnapshot(input: Omit<CachedMyWorkSnapshot, 'v'>): CachedMyWorkSnapshot {
  const todos = input.todos
    .slice(0, MAX_CACHED_TODOS)
    .map(parseCachedTodo)
    .filter((item): item is CachedMyWorkTodo => item !== null);
  const tasks = input.tasks
    .slice(0, MAX_CACHED_TASKS)
    .map(parseCachedTask)
    .filter((item): item is CachedMyWorkTask => item !== null);
  const onboardingPacks = Array.isArray(input.onboardingPacks)
    ? input.onboardingPacks
        .slice(0, MAX_CACHED_ONBOARDING_PACKS)
        .map(parseCachedOnboardingSopPack)
        .filter((item): item is CachedOnboardingSopPack => item !== null)
    : undefined;
  return {
    v: CACHE_VERSION,
    serverUrl: input.serverUrl.trim(),
    orgId: input.orgId.trim(),
    orgSlug: input.orgSlug.trim(),
    userId: input.userId.trim(),
    timeZone: input.timeZone.trim() || 'Asia/Ho_Chi_Minh',
    savedAt: input.savedAt,
    todos,
    tasks,
    tasksTruncated: input.tasksTruncated === true,
    projectsAvailable: input.projectsAvailable === true,
    noSeatHint: input.noSeatHint === true,
    ...(onboardingPacks !== undefined ? { onboardingPacks } : {}),
  };
}

function fitSnapshotChunks(snapshot: CachedMyWorkSnapshot): string[] {
  let todoLimit = snapshot.todos.length;
  let taskLimit = snapshot.tasks.length;
  const allPacks = snapshot.onboardingPacks ?? [];
  let packLimit = allPacks.length;
  while (true) {
    const json = JSON.stringify({
      todos: snapshot.todos.slice(0, todoLimit),
      tasks: snapshot.tasks.slice(0, taskLimit),
      tasksTruncated: snapshot.tasksTruncated || taskLimit < snapshot.tasks.length,
      projectsAvailable: snapshot.projectsAvailable,
      noSeatHint: snapshot.noSeatHint,
      ...(snapshot.onboardingPacks !== undefined
        ? { onboardingPacks: allPacks.slice(0, packLimit) }
        : {}),
    });
    const chunks = splitUtf8Chunks(json, MAX_CHUNK_BYTES);
    if (chunks.length <= MAX_CHUNKS) return chunks;
    if (packLimit > 0) {
      packLimit = Math.floor(packLimit / 2);
      continue;
    }
    if (taskLimit > 0) {
      taskLimit = Math.floor(taskLimit / 2);
      continue;
    }
    if (todoLimit > 0) {
      todoLimit = Math.floor(todoLimit / 2);
      continue;
    }
    return splitUtf8Chunks(
      JSON.stringify({
        todos: [],
        tasks: [],
        tasksTruncated: snapshot.tasksTruncated,
        projectsAvailable: snapshot.projectsAvailable,
        noSeatHint: snapshot.noSeatHint,
        ...(snapshot.onboardingPacks !== undefined ? { onboardingPacks: [] } : {}),
      }),
      MAX_CHUNK_BYTES,
    );
  }
}

interface AlertsCacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  cachedRole: string | null;
  savedAt: number;
  isManagerScoped: boolean;
  chunks: number;
}

function isAlertsCacheMeta(raw: unknown): raw is AlertsCacheMeta {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    c.v === CACHE_VERSION &&
    typeof c.gen === 'number' &&
    Number.isInteger(c.gen) &&
    c.gen >= 1 &&
    isNonEmptyString(c.serverUrl) &&
    isNonEmptyString(c.orgId) &&
    isNonEmptyString(c.orgSlug) &&
    isNonEmptyString(c.userId) &&
    (c.cachedRole === null || c.cachedRole === undefined || isNonEmptyString(c.cachedRole)) &&
    typeof c.savedAt === 'number' &&
    Number.isFinite(c.savedAt) &&
    typeof c.isManagerScoped === 'boolean' &&
    typeof c.chunks === 'number' &&
    Number.isInteger(c.chunks) &&
    c.chunks >= 1 &&
    c.chunks <= MAX_CHUNKS
  );
}

function isValidAlertUrgency(value: unknown): value is CachedProjectAlertUrgency {
  return value === 'urgent' || value === 'soon' || value === 'info';
}

function isValidTodayKind(value: unknown): value is CachedProjectTodayKind {
  return value === 'proposal' || value === 'flag' || value === 'message' || value === 'deadline';
}

function isValidRetainerBurnStatus(value: unknown): value is CachedRetainerBurnStatus {
  return value === 'none' || value === 'healthy' || value === 'warning_80' || value === 'over_100';
}

function isValidRetainerRenewalStatus(value: unknown): value is CachedRetainerRenewalStatus {
  return value === 'none' || value === 'upcoming_30' || value === 'urgent_7' || value === 'expired';
}

function isValidRetainerCadence(value: unknown): value is CachedRetainerCadence {
  return value === 'monthly' || value === 'quarterly';
}

function sanitizeDecimalString(value: unknown): string | null {
  if (!isNonEmptyString(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length > 32 || !DECIMAL_STRING_RE.test(trimmed)) return null;
  return trimmed;
}

function parseCachedTodayAlert(raw: unknown): CachedProjectTodayAlert | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(a.id) ||
    !isValidTodayKind(a.kind) ||
    !isValidAlertUrgency(a.urgency) ||
    !isNonEmptyString(a.titleKey)
  ) {
    return null;
  }
  const titleKey = a.titleKey.trim().slice(0, 120);
  const titleParams: Record<string, string | number> = {};
  if (a.titleParams && typeof a.titleParams === 'object' && !Array.isArray(a.titleParams)) {
    for (const [k, v] of Object.entries(a.titleParams as Record<string, unknown>).slice(0, 8)) {
      if (!isNonEmptyString(k)) continue;
      if (typeof v === 'number' && Number.isFinite(v)) {
        titleParams[k.slice(0, 40)] = v;
      } else if (typeof v === 'string') {
        titleParams[k.slice(0, 40)] = truncateText(v, 120);
      }
    }
  }
  const managerOnly = a.managerOnly === true || isManagerOnlyProjectTodayKey(titleKey);
  const amount = sanitizeDecimalString(a.amount);
  const currency = amount
    ? isNonEmptyString(a.currency)
      ? a.currency.trim().toUpperCase().slice(0, 8)
      : 'VND'
    : null;
  const count =
    typeof a.count === 'number' && Number.isInteger(a.count) && a.count > 0 ? a.count : null;
  return {
    id: a.id.trim().slice(0, 160),
    kind: a.kind,
    urgency: a.urgency,
    titleKey,
    titleParams,
    count,
    amount,
    currency,
    dueAt: isNonEmptyString(a.dueAt) ? a.dueAt.trim().slice(0, 64) : null,
    href: isNonEmptyString(a.href) && a.href.startsWith('/') ? a.href.trim().slice(0, 300) : null,
    managerOnly,
  };
}

function parseCachedDeliverableAlert(raw: unknown): CachedProjectDeliverableAlert | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(a.id) ||
    !isNonEmptyString(a.projectId) ||
    !isNonEmptyString(a.projectName) ||
    !isNonEmptyString(a.portalLinkId) ||
    !isNonEmptyString(a.portalLabel)
  ) {
    return null;
  }
  const pendingCount =
    typeof a.pendingCount === 'number' && Number.isInteger(a.pendingCount) && a.pendingCount >= 0
      ? a.pendingCount
      : 0;
  const changesRequestedCount =
    typeof a.changesRequestedCount === 'number' &&
    Number.isInteger(a.changesRequestedCount) &&
    a.changesRequestedCount >= 0
      ? a.changesRequestedCount
      : 0;
  const openFeedbackCount =
    typeof a.openFeedbackCount === 'number' &&
    Number.isInteger(a.openFeedbackCount) &&
    a.openFeedbackCount >= 0
      ? a.openFeedbackCount
      : 0;
  if (pendingCount === 0 && changesRequestedCount === 0 && openFeedbackCount === 0) {
    return null;
  }
  return {
    id: a.id.trim().slice(0, 160),
    projectId: a.projectId.trim().slice(0, 128),
    projectName: truncateText(a.projectName, 160),
    portalLinkId: a.portalLinkId.trim().slice(0, 128),
    portalLabel: truncateText(a.portalLabel, 160),
    pendingCount,
    changesRequestedCount,
    openFeedbackCount,
    latestAuthorName: isNonEmptyString(a.latestAuthorName) ? truncateText(a.latestAuthorName, 120) : null,
    latestCreatedAt: isNonEmptyString(a.latestCreatedAt) ? a.latestCreatedAt.trim().slice(0, 64) : null,
  };
}

function parseCachedRetainerAlert(raw: unknown): CachedProjectRetainerAlert | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(a.id) ||
    !isNonEmptyString(a.projectId) ||
    !isNonEmptyString(a.projectName) ||
    !isNonEmptyString(a.periodKey) ||
    !isValidRetainerCadence(a.cadence) ||
    !isValidRetainerBurnStatus(a.burnStatus) ||
    !isValidRetainerRenewalStatus(a.renewalStatus)
  ) {
    return null;
  }
  const usedBillableHours = sanitizeDecimalString(a.usedBillableHours);
  const overageHours = sanitizeDecimalString(a.overageHours);
  if (!usedBillableHours || !overageHours) {
    return null;
  }
  const effectiveCapHours = sanitizeDecimalString(a.effectiveCapHours);
  const burnPct = sanitizeDecimalString(a.burnPct);
  const rawFeeAmount = sanitizeDecimalString(a.feeAmount);
  const rawFeeCurrency = isNonEmptyString(a.feeCurrency) ? a.feeCurrency.trim().toUpperCase().slice(0, 8) : null;
  const feeAmount = rawFeeAmount && rawFeeCurrency ? rawFeeAmount : null;
  const feeCurrency = feeAmount ? rawFeeCurrency : null;
  return {
    id: a.id.trim().slice(0, 160),
    projectId: a.projectId.trim().slice(0, 128),
    projectName: truncateText(a.projectName, 160),
    periodKey: a.periodKey.trim().slice(0, 32),
    cadence: a.cadence,
    burnStatus: a.burnStatus,
    burnPct,
    usedBillableHours,
    effectiveCapHours,
    overageHours,
    renewalStatus: a.renewalStatus,
    renewalOn: isNonEmptyString(a.renewalOn) ? a.renewalOn.trim().slice(0, 16) : null,
    daysUntilRenewal:
      typeof a.daysUntilRenewal === 'number' && Number.isInteger(a.daysUntilRenewal)
        ? a.daysUntilRenewal
        : null,
    feeAmount,
    feeCurrency,
  };
}

function parseCachedOverloadAlert(raw: unknown): CachedTeamOverloadAlert | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (!isNonEmptyString(a.userId) || !isNonEmptyString(a.displayName)) {
    return null;
  }
  const activeTaskCount =
    typeof a.activeTaskCount === 'number' && Number.isInteger(a.activeTaskCount) && a.activeTaskCount >= 0
      ? a.activeTaskCount
      : 0;
  const overdueTaskCount =
    typeof a.overdueTaskCount === 'number' && Number.isInteger(a.overdueTaskCount) && a.overdueTaskCount >= 0
      ? a.overdueTaskCount
      : 0;
  const projectCount =
    typeof a.projectCount === 'number' && Number.isInteger(a.projectCount) && a.projectCount >= 0
      ? a.projectCount
      : 0;
  return {
    userId: a.userId.trim().slice(0, 128),
    displayName: truncateText(a.displayName, 120),
    activeTaskCount,
    overdueTaskCount,
    projectCount,
  };
}

export function sanitizeProjectAlertsSnapshot(
  input: Omit<CachedProjectAlertsSnapshot, 'v'>,
): CachedProjectAlertsSnapshot {
  const isManagerScoped = input.isManagerScoped === true;
  const todayAlerts = input.todayAlerts
    .slice(0, MAX_CACHED_TODAY_ALERTS)
    .map(parseCachedTodayAlert)
    .filter((item): item is CachedProjectTodayAlert => {
      if (!item) return false;
      if (!isManagerScoped && (item.managerOnly || isManagerOnlyProjectTodayKey(item.titleKey))) {
        return false;
      }
      return true;
    })
    .map((item) =>
      isManagerScoped
        ? item
        : {
            ...item,
            amount: null,
            currency: null,
          },
    );
  const deliverableAlerts = isManagerScoped
    ? input.deliverableAlerts
        .slice(0, MAX_CACHED_DELIVERABLE_ALERTS)
        .map(parseCachedDeliverableAlert)
        .filter((item): item is CachedProjectDeliverableAlert => item !== null)
    : [];
  const retainerAlerts = isManagerScoped
    ? input.retainerAlerts
        .slice(0, MAX_CACHED_RETAINER_ALERTS)
        .map(parseCachedRetainerAlert)
        .filter((item): item is CachedProjectRetainerAlert => item !== null)
    : [];
  const overloadAlerts = isManagerScoped
    ? input.overloadAlerts
        .slice(0, MAX_CACHED_OVERLOAD_ALERTS)
        .map(parseCachedOverloadAlert)
        .filter((item): item is CachedTeamOverloadAlert => item !== null)
    : [];
  const onboardingSopAlerts = Array.isArray(input.onboardingSopAlerts)
    ? input.onboardingSopAlerts
        .slice(0, MAX_CACHED_ONBOARDING_ALERTS)
        .map(parseCachedOnboardingSopAlert)
        .filter((item): item is CachedOnboardingSopAlert => item !== null)
    : undefined;
  return {
    v: CACHE_VERSION,
    serverUrl: input.serverUrl.trim(),
    orgId: input.orgId.trim(),
    orgSlug: input.orgSlug.trim(),
    userId: input.userId.trim(),
    cachedRole: isNonEmptyString(input.cachedRole) ? input.cachedRole.trim().slice(0, 40) : null,
    savedAt: input.savedAt,
    isManagerScoped,
    alertsAvailable: input.alertsAvailable === true,
    truncated: input.truncated === true,
    todayAlerts,
    deliverableAlerts,
    retainerAlerts,
    overloadAlerts,
    ...(onboardingSopAlerts !== undefined ? { onboardingSopAlerts } : {}),
  };
}

function fitAlertsSnapshotChunks(snapshot: CachedProjectAlertsSnapshot): string[] {
  let todayLimit = snapshot.todayAlerts.length;
  let deliverableLimit = snapshot.deliverableAlerts.length;
  let retainerLimit = snapshot.retainerAlerts.length;
  let overloadLimit = snapshot.overloadAlerts.length;
  const allOnboarding = snapshot.onboardingSopAlerts ?? [];
  let onboardingLimit = allOnboarding.length;
  while (true) {
    const json = JSON.stringify({
      alertsAvailable: snapshot.alertsAvailable,
      truncated:
        snapshot.truncated ||
        todayLimit < snapshot.todayAlerts.length ||
        deliverableLimit < snapshot.deliverableAlerts.length ||
        retainerLimit < snapshot.retainerAlerts.length ||
        overloadLimit < snapshot.overloadAlerts.length ||
        onboardingLimit < allOnboarding.length,
      todayAlerts: snapshot.todayAlerts.slice(0, todayLimit),
      deliverableAlerts: snapshot.deliverableAlerts.slice(0, deliverableLimit),
      retainerAlerts: snapshot.retainerAlerts.slice(0, retainerLimit),
      overloadAlerts: snapshot.overloadAlerts.slice(0, overloadLimit),
      ...(snapshot.onboardingSopAlerts !== undefined
        ? { onboardingSopAlerts: allOnboarding.slice(0, onboardingLimit) }
        : {}),
    });
    const chunks = splitUtf8Chunks(json, MAX_CHUNK_BYTES);
    if (chunks.length <= MAX_CHUNKS) return chunks;
    if (overloadLimit > 0) {
      overloadLimit = Math.floor(overloadLimit / 2);
      continue;
    }
    if (onboardingLimit > 0) {
      onboardingLimit = Math.floor(onboardingLimit / 2);
      continue;
    }
    if (todayLimit > 0) {
      todayLimit = Math.floor(todayLimit / 2);
      continue;
    }
    if (retainerLimit > 0) {
      retainerLimit = Math.floor(retainerLimit / 2);
      continue;
    }
    if (deliverableLimit > 0) {
      deliverableLimit = Math.floor(deliverableLimit / 2);
      continue;
    }
    return splitUtf8Chunks(
      JSON.stringify({
        alertsAvailable: snapshot.alertsAvailable,
        truncated: true,
        todayAlerts: [],
        deliverableAlerts: [],
        retainerAlerts: [],
        overloadAlerts: [],
        ...(snapshot.onboardingSopAlerts !== undefined ? { onboardingSopAlerts: [] } : {}),
      }),
      MAX_CHUNK_BYTES,
    );
  }
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function alertsChunkKey(gen: number, index: number): string {
  return `${ALERTS_GEN_CHUNK_PREFIX}${gen}.${index}`;
}

export function createTeamworkCache(store: KeyValue): TeamworkCache {
  let clearEpoch = 0;
  let alertsClearEpoch = 0;
  let highestGen = 0;
  let highestAlertsGen = 0;
  let lock = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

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

  async function readAlertsVerifiedOrg(): Promise<VerifiedOrgRecord | null> {
    const raw = await store.get(ALERTS_VERIFIED_ORG_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isVerifiedOrgRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readAlertsMeta(): Promise<AlertsCacheMeta | null> {
    const raw = await store.get(ALERTS_META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isAlertsCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readAlertsStage(): Promise<CacheStage | null> {
    const raw = await store.get(ALERTS_STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCacheStage(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function removeChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await store.remove(chunkKey(gen, i));
    }
  }

  async function removeAlertsChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await store.remove(alertsChunkKey(gen, i));
    }
  }

  async function loadUnlocked(scope: TeamworkCacheScope): Promise<CachedMyWorkSnapshot | null> {
    if (!isNonEmptyString(scope.serverUrl) || !isNonEmptyString(scope.orgId) || !isNonEmptyString(scope.userId)) {
      return null;
    }
    const meta = await readMeta();
    if (
      !meta ||
      meta.serverUrl !== scope.serverUrl.trim() ||
      meta.orgId !== scope.orgId.trim() ||
      meta.userId !== scope.userId.trim()
    ) {
      return null;
    }

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) return null;
      parts.push(part);
    }

    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!parsed || typeof parsed !== 'object') return null;
      const body = parsed as Record<string, unknown>;
      if (!Array.isArray(body.todos) || !Array.isArray(body.tasks)) return null;
      const todos = body.todos
        .map(parseCachedTodo)
        .filter((item): item is CachedMyWorkTodo => item !== null);
      const tasks = body.tasks
        .map(parseCachedTask)
        .filter((item): item is CachedMyWorkTask => item !== null);
      const onboardingPacks = Array.isArray(body.onboardingPacks)
        ? body.onboardingPacks
            .slice(0, MAX_CACHED_ONBOARDING_PACKS)
            .map(parseCachedOnboardingSopPack)
            .filter((item): item is CachedOnboardingSopPack => item !== null)
        : undefined;
      return {
        v: CACHE_VERSION,
        serverUrl: meta.serverUrl,
        orgId: meta.orgId,
        orgSlug: meta.orgSlug,
        userId: meta.userId,
        timeZone: meta.timeZone,
        savedAt: meta.savedAt,
        todos,
        tasks,
        tasksTruncated: body.tasksTruncated === true,
        projectsAvailable: body.projectsAvailable === true,
        noSeatHint: body.noSeatHint === true,
        ...(onboardingPacks !== undefined ? { onboardingPacks } : {}),
      };
    } catch {
      return null;
    }
  }

  async function loadAlertsUnlocked(scope: TeamworkCacheScope): Promise<CachedProjectAlertsSnapshot | null> {
    if (!isNonEmptyString(scope.serverUrl) || !isNonEmptyString(scope.orgId) || !isNonEmptyString(scope.userId)) {
      return null;
    }
    const meta = await readAlertsMeta();
    if (
      !meta ||
      meta.serverUrl !== scope.serverUrl.trim() ||
      meta.orgId !== scope.orgId.trim() ||
      meta.userId !== scope.userId.trim()
    ) {
      return null;
    }

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(alertsChunkKey(meta.gen, i));
      if (part === null) return null;
      parts.push(part);
    }

    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!parsed || typeof parsed !== 'object') return null;
      const body = parsed as Record<string, unknown>;
      if (
        !Array.isArray(body.todayAlerts) ||
        !Array.isArray(body.deliverableAlerts) ||
        !Array.isArray(body.retainerAlerts) ||
        !Array.isArray(body.overloadAlerts)
      ) {
        return null;
      }
      return sanitizeProjectAlertsSnapshot({
        serverUrl: meta.serverUrl,
        orgId: meta.orgId,
        orgSlug: meta.orgSlug,
        userId: meta.userId,
        cachedRole: meta.cachedRole ?? null,
        savedAt: meta.savedAt,
        isManagerScoped: meta.isManagerScoped,
        alertsAvailable: body.alertsAvailable === true,
        truncated: body.truncated === true,
        todayAlerts: body.todayAlerts as CachedProjectTodayAlert[],
        deliverableAlerts: body.deliverableAlerts as CachedProjectDeliverableAlert[],
        retainerAlerts: body.retainerAlerts as CachedProjectRetainerAlert[],
        overloadAlerts: body.overloadAlerts as CachedTeamOverloadAlert[],
        ...(Array.isArray(body.onboardingSopAlerts)
          ? { onboardingSopAlerts: body.onboardingSopAlerts as CachedOnboardingSopAlert[] }
          : {}),
      });
    } catch {
      return null;
    }
  }

  async function clearAlertsOnlyUnlocked(): Promise<void> {
    const alertsMeta = await readAlertsMeta();
    const alertsStaged = await readAlertsStage();
    await store.remove(ALERTS_META_KEY);
    await store.remove(ALERTS_VERIFIED_ORG_KEY);
    if (alertsMeta) {
      highestAlertsGen = Math.max(highestAlertsGen, alertsMeta.gen);
      await removeAlertsChunks(alertsMeta.gen, alertsMeta.chunks);
    }
    if (alertsStaged) {
      highestAlertsGen = Math.max(highestAlertsGen, alertsStaged.gen);
      if (!alertsMeta || alertsStaged.gen !== alertsMeta.gen) {
        await removeAlertsChunks(alertsStaged.gen, alertsStaged.chunks);
      }
    }
    await store.remove(ALERTS_STAGE_KEY);
  }

  async function clearMyWorkOnlyUnlocked(): Promise<void> {
    const meta = await readMeta();
    const staged = await readStage();
    await store.remove(META_KEY);
    if (meta) {
      highestGen = Math.max(highestGen, meta.gen);
      await removeChunks(meta.gen, meta.chunks);
    }
    if (staged) {
      highestGen = Math.max(highestGen, staged.gen);
      if (!meta || staged.gen !== meta.gen) {
        await removeChunks(staged.gen, staged.chunks);
      }
    }
    await store.remove(STAGE_KEY);
  }

  async function clearUnlocked(): Promise<void> {
    await clearMyWorkOnlyUnlocked();
    await store.remove(VERIFIED_ORG_KEY);
    await clearAlertsOnlyUnlocked();
  }

  return {
    epoch() {
      return clearEpoch;
    },

    alertsEpoch() {
      return alertsClearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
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

    resolveVerifiedOrgId(serverUrl, orgSlug, userId) {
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
        return verified.orgId;
      });
    },

    save(snapshot, options) {
      const expectedEpoch = options?.expectedEpoch;
      if (
        !isNonEmptyString(snapshot.serverUrl) ||
        !isNonEmptyString(snapshot.orgId) ||
        !isNonEmptyString(snapshot.orgSlug) ||
        !isNonEmptyString(snapshot.userId)
      ) {
        return Promise.resolve(false);
      }
      if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
        return Promise.resolve(false);
      }
      return serialize(async () => {
        if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return false;

        const previous = await readMeta();
        const staged = await readStage();
        const nextGen = (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0) % 1_000_000) + 1;
        highestGen = nextGen;

        const sanitized = sanitizeSnapshot(snapshot);
        const chunks = fitSnapshotChunks(sanitized);

        if (staged && staged.gen !== previous?.gen) {
          await removeChunks(staged.gen, staged.chunks);
        }

        const nextStage: CacheStage = { v: CACHE_VERSION, gen: nextGen, chunks: chunks.length };
        await store.set(STAGE_KEY, JSON.stringify(nextStage));

        for (let i = 0; i < chunks.length; i += 1) {
          await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
        }

        if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
          await removeChunks(nextGen, chunks.length);
          await store.remove(STAGE_KEY);
          return false;
        }

        const meta: CacheMeta = {
          v: CACHE_VERSION,
          gen: nextGen,
          serverUrl: sanitized.serverUrl,
          orgId: sanitized.orgId,
          orgSlug: sanitized.orgSlug,
          userId: sanitized.userId,
          timeZone: sanitized.timeZone,
          savedAt: sanitized.savedAt,
          chunks: chunks.length,
        };
        const verified: VerifiedOrgRecord = {
          v: CACHE_VERSION,
          serverUrl: sanitized.serverUrl,
          orgSlug: sanitized.orgSlug,
          userId: sanitized.userId,
          orgId: sanitized.orgId,
        };
        await store.set(META_KEY, JSON.stringify(meta));
        await store.set(VERIFIED_ORG_KEY, JSON.stringify(verified));
        await store.remove(STAGE_KEY);

        if (previous && previous.gen !== nextGen) {
          await removeChunks(previous.gen, previous.chunks);
        }
        return true;
      });
    },

    loadAlerts(scope) {
      return serialize(() => loadAlertsUnlocked(scope));
    },

    loadAlertsByVerifiedSlug(serverUrl, orgSlug, userId) {
      if (!isNonEmptyString(serverUrl) || !isNonEmptyString(orgSlug) || !isNonEmptyString(userId)) {
        return Promise.resolve(null);
      }
      return serialize(async () => {
        const verified = await readAlertsVerifiedOrg();
        if (
          !verified ||
          verified.serverUrl !== serverUrl.trim() ||
          verified.orgSlug !== orgSlug.trim() ||
          verified.userId !== userId.trim()
        ) {
          return null;
        }
        return loadAlertsUnlocked({
          serverUrl: verified.serverUrl,
          orgId: verified.orgId,
          userId: verified.userId,
        });
      });
    },

    saveAlerts(snapshot, options) {
      const expectedEpoch = options?.expectedEpoch;
      if (
        !isNonEmptyString(snapshot.serverUrl) ||
        !isNonEmptyString(snapshot.orgId) ||
        !isNonEmptyString(snapshot.orgSlug) ||
        !isNonEmptyString(snapshot.userId)
      ) {
        return Promise.resolve(false);
      }
      if (expectedEpoch !== undefined && expectedEpoch !== alertsClearEpoch) {
        return Promise.resolve(false);
      }
      return serialize(async () => {
        if (expectedEpoch !== undefined && expectedEpoch !== alertsClearEpoch) return false;

        const previous = await readAlertsMeta();
        const staged = await readAlertsStage();
        const nextGen = (Math.max(highestAlertsGen, previous?.gen ?? 0, staged?.gen ?? 0) % 1_000_000) + 1;
        highestAlertsGen = nextGen;

        const sanitized = sanitizeProjectAlertsSnapshot(snapshot);
        const chunks = fitAlertsSnapshotChunks(sanitized);

        if (staged && staged.gen !== previous?.gen) {
          await removeAlertsChunks(staged.gen, staged.chunks);
        }

        const nextStage: CacheStage = { v: CACHE_VERSION, gen: nextGen, chunks: chunks.length };
        await store.set(ALERTS_STAGE_KEY, JSON.stringify(nextStage));

        for (let i = 0; i < chunks.length; i += 1) {
          await store.set(alertsChunkKey(nextGen, i), chunks[i] ?? '');
        }

        if (expectedEpoch !== undefined && expectedEpoch !== alertsClearEpoch) {
          await removeAlertsChunks(nextGen, chunks.length);
          await store.remove(ALERTS_STAGE_KEY);
          return false;
        }

        const meta: AlertsCacheMeta = {
          v: CACHE_VERSION,
          gen: nextGen,
          serverUrl: sanitized.serverUrl,
          orgId: sanitized.orgId,
          orgSlug: sanitized.orgSlug,
          userId: sanitized.userId,
          cachedRole: sanitized.cachedRole ?? null,
          savedAt: sanitized.savedAt,
          isManagerScoped: sanitized.isManagerScoped,
          chunks: chunks.length,
        };
        const verified: VerifiedOrgRecord = {
          v: CACHE_VERSION,
          serverUrl: sanitized.serverUrl,
          orgSlug: sanitized.orgSlug,
          userId: sanitized.userId,
          orgId: sanitized.orgId,
        };
        await store.set(ALERTS_META_KEY, JSON.stringify(meta));
        await store.set(ALERTS_VERIFIED_ORG_KEY, JSON.stringify(verified));
        await store.remove(ALERTS_STAGE_KEY);

        if (previous && previous.gen !== nextGen) {
          await removeAlertsChunks(previous.gen, previous.chunks);
        }
        return true;
      });
    },

    clearAlertsScope(scope) {
      return serialize(async () => {
        const serverUrl = scope.serverUrl.trim();
        const orgId = scope.orgId.trim();
        const userId = scope.userId.trim();
        const alertsMeta = await readAlertsMeta();
        const alertsVerified = await readAlertsVerifiedOrg();
        const alertsMetaMatches =
          alertsMeta !== null &&
          alertsMeta.serverUrl === serverUrl &&
          alertsMeta.orgId === orgId &&
          alertsMeta.userId === userId;
        const alertsVerifiedMatches =
          alertsVerified !== null &&
          alertsVerified.serverUrl === serverUrl &&
          alertsVerified.orgId === orgId &&
          alertsVerified.userId === userId;
        if (alertsMetaMatches || alertsVerifiedMatches) {
          alertsClearEpoch += 1;
          if (alertsMetaMatches) {
            await clearAlertsOnlyUnlocked();
          } else if (alertsVerifiedMatches) {
            await store.remove(ALERTS_VERIFIED_ORG_KEY);
          }
        }
      });
    },

    clearScope(scope) {
      return serialize(async () => {
        const serverUrl = scope.serverUrl.trim();
        const orgId = scope.orgId.trim();
        const userId = scope.userId.trim();
        const meta = await readMeta();
        const alertsMeta = await readAlertsMeta();
        const verified = await readVerifiedOrg();
        const alertsVerified = await readAlertsVerifiedOrg();
        const metaMatches =
          meta !== null &&
          meta.serverUrl === serverUrl &&
          meta.orgId === orgId &&
          meta.userId === userId;
        const alertsMetaMatches =
          alertsMeta !== null &&
          alertsMeta.serverUrl === serverUrl &&
          alertsMeta.orgId === orgId &&
          alertsMeta.userId === userId;
        const verifiedMatches =
          verified !== null &&
          verified.serverUrl === serverUrl &&
          verified.orgId === orgId &&
          verified.userId === userId;
        const alertsVerifiedMatches =
          alertsVerified !== null &&
          alertsVerified.serverUrl === serverUrl &&
          alertsVerified.orgId === orgId &&
          alertsVerified.userId === userId;
        const myWorkShouldClear = metaMatches || (meta === null && verifiedMatches);
        const alertsShouldClear = alertsMetaMatches || (alertsMeta === null && alertsVerifiedMatches);
        if (myWorkShouldClear) {
          clearEpoch += 1;
          if (metaMatches) {
            await clearMyWorkOnlyUnlocked();
          }
        }
        if (alertsShouldClear) {
          alertsClearEpoch += 1;
          if (alertsMetaMatches) {
            await clearAlertsOnlyUnlocked();
          }
        }
        if (verifiedMatches) {
          await store.remove(VERIFIED_ORG_KEY);
        }
        if (alertsVerifiedMatches) {
          await store.remove(ALERTS_VERIFIED_ORG_KEY);
        }
      });
    },

    clear() {
      clearEpoch += 1;
      alertsClearEpoch += 1;
      return serialize(() => clearUnlocked());
    },
  };
}
