// SPDX-License-Identifier: AGPL-3.0-only
// Offline-tolerant encrypted read cache and pure view helpers for @Vy Mobile Daily Brief (issue #10137).
// Strictly scoped by (serverUrl, orgId, userId), written atomically in Keychain-safe UTF-8 chunks
// with epoch/generation isolation, and completely wiped on sign-out or org switch.

import type { LudyClient } from '@ludy/client';
import type { KeyValue } from '../../auth/vault.ts';
import type { MessageKey } from '../../i18n.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import { classifyTeamworkError, type TeamworkActionOutcome, type TeamworkErrorKind } from './model.ts';

const META_KEY = 'ludy.teamwork.brief.meta.v1';
const STAGE_KEY = 'ludy.teamwork.brief.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.brief.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.brief.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 16;
const MAX_CHUNK_BYTES = 1600;
const MAX_BULLETS = 4;
const MAX_PRIORITIES = 3;
const MAX_RISKS = 6;
const MAX_TITLE_LEN = 160;
const MAX_BULLET_LEN = 280;

export type TeamworkDailyBriefApiResult = Awaited<ReturnType<LudyClient['projects']['mobile']['daily_brief']>>;

export type CachedBriefState =
  | 'used'
  | 'off'
  | 'paused'
  | 'forbidden'
  | 'budget'
  | 'busy'
  | 'unavailable'
  | 'empty';

export type CachedBriefSource = 'ai' | 'deterministic';
export type CachedBriefDueGroup = 'overdue' | 'today' | 'next7' | 'later' | 'none';
export type CachedBriefRiskKind =
  | 'overdue_work'
  | 'bottleneck'
  | 'waiting_stuck'
  | 'vacant_seat'
  | 'budget_alert'
  | 'cost_margin_alert'
  | 'retainer_alert'
  | 'milestone_billing'
  | 'okr_slip';
export type CachedBriefRiskSeverity = 'warn' | 'block';

export interface CachedBriefPriorityItem {
  id: string;
  kind: 'todo' | 'task';
  title: string;
  group: CachedBriefDueGroup;
  overdue: boolean;
  dueOn: string | null;
  projectName: string | null;
}

export interface CachedBriefRiskBadge {
  kind: CachedBriefRiskKind;
  severity: CachedBriefRiskSeverity;
  count: number;
}

export interface CachedBriefCounts {
  overdueCount: number;
  todayCount: number;
  next7Count: number;
  openTodoCount: number;
  openTaskCount: number;
  riskAlertCount: number;
  blockingAlertCount: number;
}

export interface CachedTeamworkDailyBriefSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  asOfDate: string;
  timeZone: string;
  language: 'vi' | 'en';
  aiState: CachedBriefState;
  source: CachedBriefSource;
  tainted: boolean;
  title: string;
  bullets: string[];
  counts: CachedBriefCounts;
  topPriorities: CachedBriefPriorityItem[];
  riskBadges: CachedBriefRiskBadge[];
  notesAvailable: boolean;
  truncated: boolean;
}

export interface TeamworkBriefCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkBriefCache {
  epoch(): number;
  load(scope: TeamworkBriefCacheScope): Promise<CachedTeamworkDailyBriefSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedTeamworkDailyBriefSnapshot | null>;
  save(
    snapshot: Omit<CachedTeamworkDailyBriefSnapshot, 'v'>,
    options?: { expectedEpoch?: number },
  ): Promise<boolean>;
  clearScope(scope: TeamworkBriefCacheScope): Promise<void>;
  clear(): Promise<void>;
}

const VALID_STATES = new Set<string>([
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'unavailable',
  'empty',
]);
const VALID_GROUPS = new Set<string>(['overdue', 'today', 'next7', 'later', 'none']);
const VALID_RISKS = new Set<string>([
  'overdue_work',
  'bottleneck',
  'waiting_stuck',
  'vacant_seat',
  'budget_alert',
  'cost_margin_alert',
  'retainer_alert',
  'milestone_billing',
  'okr_slip',
]);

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

interface BriefMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface BriefStage {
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

function isBriefMeta(raw: unknown): raw is BriefMeta {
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

function isBriefStage(raw: unknown): raw is BriefStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === CACHE_VERSION &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    typeof s.chunks === 'number' &&
    Number.isInteger(s.chunks) &&
    s.chunks >= 1 &&
    s.chunks <= MAX_CHUNKS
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

function nonNegInt(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

function parsePriority(raw: unknown): CachedBriefPriorityItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    (item.kind !== 'todo' && item.kind !== 'task') ||
    !isNonEmptyString(item.title) ||
    typeof item.group !== 'string' ||
    !VALID_GROUPS.has(item.group) ||
    typeof item.overdue !== 'boolean'
  ) {
    return null;
  }
  return {
    id: item.id.trim().slice(0, 128),
    kind: item.kind,
    title: truncateText(item.title, MAX_TITLE_LEN),
    group: item.group as CachedBriefDueGroup,
    overdue: item.overdue,
    dueOn: isNonEmptyString(item.dueOn) ? item.dueOn.trim().slice(0, 16) : null,
    projectName: isNonEmptyString(item.projectName) ? truncateText(item.projectName, MAX_TITLE_LEN) : null,
  };
}

function parseRiskBadge(raw: unknown): CachedBriefRiskBadge | null {
  if (!raw || typeof raw !== 'object') return null;
  const badge = raw as Record<string, unknown>;
  if (
    typeof badge.kind !== 'string' ||
    !VALID_RISKS.has(badge.kind) ||
    (badge.severity !== 'warn' && badge.severity !== 'block') ||
    typeof badge.count !== 'number' ||
    !Number.isInteger(badge.count) ||
    badge.count <= 0
  ) {
    return null;
  }
  return {
    kind: badge.kind as CachedBriefRiskKind,
    severity: badge.severity,
    count: badge.count,
  };
}

function sanitizeSnapshot(
  snapshot: Omit<CachedTeamworkDailyBriefSnapshot, 'v'>,
): CachedTeamworkDailyBriefSnapshot {
  return {
    v: CACHE_VERSION,
    serverUrl: snapshot.serverUrl.trim(),
    orgId: snapshot.orgId.trim(),
    orgSlug: snapshot.orgSlug.trim(),
    userId: snapshot.userId.trim(),
    savedAt: Number.isFinite(snapshot.savedAt) ? snapshot.savedAt : Date.now(),
    asOfDate: snapshot.asOfDate.trim().slice(0, 16),
    timeZone: snapshot.timeZone.trim().slice(0, 80),
    language: snapshot.language === 'en' ? 'en' : 'vi',
    aiState: VALID_STATES.has(snapshot.aiState) ? snapshot.aiState : 'off',
    source: snapshot.source === 'ai' ? 'ai' : 'deterministic',
    tainted: snapshot.source === 'ai' && snapshot.tainted === true,
    title: truncateText(snapshot.title, MAX_TITLE_LEN),
    bullets: snapshot.bullets
      .filter((line) => isNonEmptyString(line))
      .slice(0, MAX_BULLETS)
      .map((line) => truncateText(line, MAX_BULLET_LEN)),
    counts: {
      overdueCount: nonNegInt(snapshot.counts.overdueCount),
      todayCount: nonNegInt(snapshot.counts.todayCount),
      next7Count: nonNegInt(snapshot.counts.next7Count),
      openTodoCount: nonNegInt(snapshot.counts.openTodoCount),
      openTaskCount: nonNegInt(snapshot.counts.openTaskCount),
      riskAlertCount: nonNegInt(snapshot.counts.riskAlertCount),
      blockingAlertCount: nonNegInt(snapshot.counts.blockingAlertCount),
    },
    topPriorities: snapshot.topPriorities
      .slice(0, MAX_PRIORITIES)
      .map((p) => parsePriority(p))
      .filter((p): p is CachedBriefPriorityItem => p !== null),
    riskBadges: snapshot.riskBadges
      .slice(0, MAX_RISKS)
      .map((b) => parseRiskBadge(b))
      .filter((b): b is CachedBriefRiskBadge => b !== null),
    notesAvailable: snapshot.notesAvailable === true,
    truncated: snapshot.truncated === true,
  };
}

function parseSnapshotBody(raw: unknown): CachedTeamworkDailyBriefSnapshot | null {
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
    !isNonEmptyString(s.asOfDate) ||
    !isNonEmptyString(s.timeZone) ||
    (s.language !== 'vi' && s.language !== 'en') ||
    typeof s.aiState !== 'string' ||
    !VALID_STATES.has(s.aiState) ||
    (s.source !== 'ai' && s.source !== 'deterministic') ||
    !isNonEmptyString(s.title) ||
    !Array.isArray(s.bullets) ||
    !s.counts ||
    typeof s.counts !== 'object'
  ) {
    return null;
  }
  const c = s.counts as Record<string, unknown>;
  return sanitizeSnapshot({
    serverUrl: s.serverUrl,
    orgId: s.orgId,
    orgSlug: s.orgSlug,
    userId: s.userId,
    savedAt: s.savedAt,
    asOfDate: s.asOfDate,
    timeZone: s.timeZone,
    language: s.language,
    aiState: s.aiState as CachedBriefState,
    source: s.source,
    tainted: s.tainted === true,
    title: s.title,
    bullets: s.bullets.filter((x): x is string => isNonEmptyString(x)),
    counts: {
      overdueCount: nonNegInt(c.overdueCount),
      todayCount: nonNegInt(c.todayCount),
      next7Count: nonNegInt(c.next7Count),
      openTodoCount: nonNegInt(c.openTodoCount),
      openTaskCount: nonNegInt(c.openTaskCount),
      riskAlertCount: nonNegInt(c.riskAlertCount),
      blockingAlertCount: nonNegInt(c.blockingAlertCount),
    },
    topPriorities: Array.isArray(s.topPriorities)
      ? s.topPriorities.map(parsePriority).filter((p): p is CachedBriefPriorityItem => p !== null)
      : [],
    riskBadges: Array.isArray(s.riskBadges)
      ? s.riskBadges.map(parseRiskBadge).filter((b): b is CachedBriefRiskBadge => b !== null)
      : [],
    notesAvailable: s.notesAvailable === true,
    truncated: s.truncated === true,
  });
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

export function createTeamworkBriefCache(store: KeyValue): TeamworkBriefCache {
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

  async function readMeta(): Promise<BriefMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isBriefMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<BriefStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isBriefStage(parsed) ? parsed : null;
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

  async function removeChunks(gen: number, count: number): Promise<void> {
    const bounded = Math.min(Math.max(0, count), MAX_CHUNKS);
    const removals: Promise<void>[] = [];
    for (let i = 0; i < bounded; i += 1) {
      removals.push(store.remove(chunkKey(gen, i)));
    }
    await Promise.allSettled(removals);
  }

  async function clearUnlocked(): Promise<void> {
    const meta = await readMeta();
    const stage = await readStage();
    const gens = new Map<number, number>();
    if (meta) gens.set(meta.gen, Math.max(gens.get(meta.gen) ?? 0, meta.chunks));
    if (stage) gens.set(stage.gen, Math.max(gens.get(stage.gen) ?? 0, stage.chunks));
    await Promise.allSettled([
      store.remove(META_KEY),
      store.remove(STAGE_KEY),
      store.remove(VERIFIED_ORG_KEY),
      ...[...gens.entries()].map(([gen, count]) => removeChunks(gen, count)),
    ]);
  }

  async function loadUnlocked(scope: TeamworkBriefCacheScope): Promise<CachedTeamworkDailyBriefSnapshot | null> {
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
      if (snapshot.serverUrl !== serverUrl || snapshot.orgId !== orgId || snapshot.userId !== userId) {
        return null;
      }
      return snapshot;
    } catch {
      return null;
    }
  }

  return {
    epoch() {
      return clearEpoch;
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
        const chunks = splitUtf8Chunks(JSON.stringify(sanitized), MAX_CHUNK_BYTES);
        if (chunks.length > MAX_CHUNKS) return false;

        if (staged && staged.gen !== previous?.gen) {
          await removeChunks(staged.gen, staged.chunks);
        }

        const nextStage: BriefStage = { v: CACHE_VERSION, gen: nextGen, chunks: chunks.length };
        await store.set(STAGE_KEY, JSON.stringify(nextStage));

        for (let i = 0; i < chunks.length; i += 1) {
          await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
        }

        if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
          await removeChunks(nextGen, chunks.length);
          await store.remove(STAGE_KEY);
          return false;
        }

        const meta: BriefMeta = {
          v: CACHE_VERSION,
          gen: nextGen,
          serverUrl: sanitized.serverUrl,
          orgId: sanitized.orgId,
          orgSlug: sanitized.orgSlug,
          userId: sanitized.userId,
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

export function isVyBriefAvailableForRole(role: OrgRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

export function toCachedTeamworkDailyBriefSnapshot(
  scope: { serverUrl: string; orgId: string; orgSlug: string; userId: string },
  result: TeamworkDailyBriefApiResult,
  savedAt = Date.now(),
): Omit<CachedTeamworkDailyBriefSnapshot, 'v'> {
  return {
    serverUrl: scope.serverUrl,
    orgId: scope.orgId,
    orgSlug: scope.orgSlug,
    userId: scope.userId,
    savedAt,
    asOfDate: result.asOfDate,
    timeZone: result.timeZone,
    language: result.language,
    aiState: result.aiState,
    source: result.source,
    tainted: result.tainted,
    title: result.title,
    bullets: result.bullets,
    counts: result.counts,
    topPriorities: result.topPriorities,
    riskBadges: result.riskBadges,
    notesAvailable: result.notesAvailable,
    truncated: result.truncated,
  };
}

export function briefSourceBadgeKey(source: CachedBriefSource, tainted: boolean): MessageKey {
  return source === 'ai' && tainted ? 'teamwork.brief.badgeAi' : 'teamwork.brief.badgeDeterministic';
}

export function briefAiStateHintKey(aiState: CachedBriefState): MessageKey | null {
  switch (aiState) {
    case 'used':
      return 'teamwork.brief.taintedNotice';
    case 'off':
      return 'teamwork.brief.stateOff';
    case 'paused':
      return 'teamwork.brief.statePaused';
    case 'budget':
      return 'teamwork.brief.stateBudget';
    case 'busy':
      return 'teamwork.brief.stateBusy';
    case 'unavailable':
      return 'teamwork.brief.stateUnavailable';
    case 'forbidden':
      return 'teamwork.brief.stateForbidden';
    case 'empty':
      return null;
  }
}

export function briefRiskBadgeLabelKey(kind: CachedBriefRiskKind): MessageKey {
  switch (kind) {
    case 'overdue_work':
      return 'teamwork.brief.risk.overdueWork';
    case 'bottleneck':
      return 'teamwork.brief.risk.bottleneck';
    case 'waiting_stuck':
      return 'teamwork.brief.risk.waitingStuck';
    case 'vacant_seat':
      return 'teamwork.brief.risk.vacantSeat';
    case 'budget_alert':
      return 'teamwork.brief.risk.budgetAlert';
    case 'cost_margin_alert':
      return 'teamwork.brief.risk.costMarginAlert';
    case 'retainer_alert':
      return 'teamwork.brief.risk.retainerAlert';
    case 'milestone_billing':
      return 'teamwork.brief.risk.milestoneBilling';
    case 'okr_slip':
      return 'teamwork.brief.risk.okrSlip';
  }
}

export function briefRiskBadgeTone(severity: CachedBriefRiskSeverity): 'danger' | 'warn' {
  return severity === 'block' ? 'danger' : 'warn';
}

export function briefPriorityGroupLabelKey(group: CachedBriefDueGroup, overdue: boolean): MessageKey {
  if (overdue || group === 'overdue') return 'teamwork.summary.overdue';
  if (group === 'today') return 'teamwork.summary.today';
  if (group === 'next7') return 'teamwork.summary.next7';
  return 'teamwork.brief.priorityOpen';
}

export type BriefQuickActionKind = 'focus-today' | 'open-alerts' | 'open-approvals';

export function selectBriefQuickActions(options: {
  hasFocusToday: boolean;
  hasAlertsHandler: boolean;
  hasApprovalsHandler: boolean;
}): BriefQuickActionKind[] {
  const actions: BriefQuickActionKind[] = [];
  if (options.hasFocusToday) actions.push('focus-today');
  if (options.hasAlertsHandler) actions.push('open-alerts');
  if (options.hasApprovalsHandler) actions.push('open-approvals');
  return actions;
}

function readNestedErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string') {
    return (data as { code: string }).code;
  }
  return null;
}

export async function loadTeamworkDailyBriefFromServer(
  client: Pick<LudyClient, 'projects'>,
  params: { language: 'vi' | 'en'; timeZone: string; onKernelError?: (error: unknown) => void },
): Promise<TeamworkActionOutcome<TeamworkDailyBriefApiResult>> {
  try {
    const value = await client.projects.mobile.daily_brief({
      language: params.language,
      timeZone: params.timeZone,
    });
    return { ok: true, value };
  } catch (error) {
    const rawKind = classifyTeamworkError(error);
    const { code, status, message } = readErrorCodeAndStatus(error);
    const resolvedCode = code ?? readNestedErrorCode(error);
    const kind: TeamworkErrorKind =
      resolvedCode === 'MODULE_OFF' ||
      resolvedCode === 'MODULE_DISABLED' ||
      rawKind === 'not-found' ||
      status === 404
        ? 'module-disabled'
        : rawKind;
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    return {
      ok: false,
      kind,
      code: resolvedCode,
      message: message || null,
    };
  }
}
