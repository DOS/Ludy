// SPDX-License-Identifier: AGPL-3.0-only
// Offline-tolerant encrypted read cache for mobile Active Projects Pulse & Project Boards (issue #10618).
// Strictly scoped by (serverUrl, orgId, userId), stored in Keychain-safe UTF-8 chunks with
// epoch/generation isolation, bounded LRU board retention, and complete wipe on sign-out or org switch.

import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.projects.meta.v1';
const STAGE_KEY = 'ludy.teamwork.projects.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.projects.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.projects.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 48;
export const MAX_PROJECTS_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_PROJECTS = 40;
export const MAX_CACHED_BOARDS = 5;
export const MAX_CACHED_BOARD_TASKS = 60;
const MAX_TEXT_LEN = 200;

export type CachedProjectStatus = 'active' | 'on_hold' | 'done' | 'archived';
export type CachedProjectHealthStatus = 'on_track' | 'at_risk' | 'off_track';
export type CachedProjectCostAlertTier = 'none' | 'warning_80' | 'over_100';
export type CachedTaskStatus = 'todo' | 'in_progress' | 'waiting' | 'in_review' | 'done' | 'cancelled';

export interface CachedProjectPulseItem {
  id: string;
  name: string;
  status: CachedProjectStatus;
  healthStatus: CachedProjectHealthStatus | null;
  openTaskCount: number;
  doneTaskCount: number;
  targetOn: string | null;
  ownerName: string | null;
  canManage: boolean;
  costAlertTier: CachedProjectCostAlertTier;
  updatedAt: string;
}

export interface CachedProjectBoardTask {
  id: string;
  projectTaskId?: string | null;
  taskKey: string | null;
  title: string;
  status: CachedTaskStatus;
  due: string | null;
  assigneeName: string | null;
  commentCount: number;
  stepsDone: number;
  stepsTotal: number;
  tainted: boolean;
}

export interface CachedProjectBoardSnapshot {
  projectId: string;
  projectName: string;
  status: CachedProjectStatus;
  healthStatus: CachedProjectHealthStatus | null;
  targetOn: string | null;
  ownerName: string | null;
  canManage: boolean;
  canWrite: boolean;
  costAlertTier: CachedProjectCostAlertTier;
  savedAt: number;
  tasks: CachedProjectBoardTask[];
  totalVisible: number;
  truncated: boolean;
}

export interface CachedTeamworkProjectsSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  canWrite: boolean;
  truncated: boolean;
  projects: CachedProjectPulseItem[];
  boards: CachedProjectBoardSnapshot[];
}

export interface TeamworkProjectsCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkProjectsCache {
  epoch(): number;
  load(scope: TeamworkProjectsCacheScope): Promise<CachedTeamworkProjectsSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedTeamworkProjectsSnapshot | null>;
  save(
    snapshot: Omit<CachedTeamworkProjectsSnapshot, 'v'>,
    options?: { expectedEpoch?: number },
  ): Promise<boolean>;
  saveProjectsList(
    snapshot: Omit<CachedTeamworkProjectsSnapshot, 'v' | 'boards'>,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkProjectsSnapshot | null>;
  saveBoard(
    scope: TeamworkProjectsCacheScope & { orgSlug: string },
    board: CachedProjectBoardSnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<CachedTeamworkProjectsSnapshot | null>;
  removeBoard(scope: TeamworkProjectsCacheScope, projectId: string): Promise<void>;
  clearScope(scope: TeamworkProjectsCacheScope): Promise<void>;
  clear(): Promise<void>;
}

const VALID_PROJECT_STATUSES = new Set<string>(['active', 'on_hold', 'done', 'archived']);
const VALID_HEALTH_STATUSES = new Set<string>(['on_track', 'at_risk', 'off_track']);
const VALID_COST_ALERT_TIERS = new Set<string>(['none', 'warning_80', 'over_100']);
const VALID_TASK_STATUSES = new Set<string>(['todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled']);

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

interface ProjectsCacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  chunks: number;
}

interface ProjectsCacheStage {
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

function isProjectsCacheMeta(raw: unknown): raw is ProjectsCacheMeta {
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

function isProjectsCacheStage(raw: unknown): raw is ProjectsCacheStage {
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

function sanitizeProjectItem(raw: unknown): CachedProjectPulseItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.name) ||
    typeof item.status !== 'string' ||
    !VALID_PROJECT_STATUSES.has(item.status)
  ) {
    return null;
  }
  const canManage = item.canManage === true;
  const rawHealth = typeof item.healthStatus === 'string' && VALID_HEALTH_STATUSES.has(item.healthStatus)
    ? (item.healthStatus as CachedProjectHealthStatus)
    : null;
  const rawCostTier =
    canManage && typeof item.costAlertTier === 'string' && VALID_COST_ALERT_TIERS.has(item.costAlertTier)
      ? (item.costAlertTier as CachedProjectCostAlertTier)
      : 'none';
  return {
    id: item.id.trim().slice(0, 128),
    name: truncateText(item.name, MAX_TEXT_LEN),
    status: item.status as CachedProjectStatus,
    healthStatus: rawHealth,
    openTaskCount: nonNegInt(item.openTaskCount),
    doneTaskCount: nonNegInt(item.doneTaskCount),
    targetOn: isNonEmptyString(item.targetOn) ? item.targetOn.trim().slice(0, 16) : null,
    ownerName: isNonEmptyString(item.ownerName) ? truncateText(item.ownerName, MAX_TEXT_LEN) : null,
    canManage,
    costAlertTier: rawCostTier,
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim().slice(0, 40) : '',
  };
}

function sanitizeBoardTask(raw: unknown): CachedProjectBoardTask | null {
  if (!raw || typeof raw !== 'object') return null;
  const task = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(task.id) ||
    !isNonEmptyString(task.title) ||
    typeof task.status !== 'string' ||
    !VALID_TASK_STATUSES.has(task.status)
  ) {
    return null;
  }
  const stepsTotal = nonNegInt(task.stepsTotal);
  const stepsDone = Math.min(nonNegInt(task.stepsDone), stepsTotal);
  return {
    id: task.id.trim().slice(0, 128),
    projectTaskId: isNonEmptyString(task.projectTaskId) ? task.projectTaskId.trim().slice(0, 128) : null,
    taskKey: isNonEmptyString(task.taskKey) ? task.taskKey.trim().slice(0, 32) : null,
    title: truncateText(task.title, MAX_TEXT_LEN),
    status: task.status as CachedTaskStatus,
    due: isNonEmptyString(task.due) ? task.due.trim().slice(0, 40) : null,
    assigneeName: isNonEmptyString(task.assigneeName) ? truncateText(task.assigneeName, MAX_TEXT_LEN) : null,
    commentCount: nonNegInt(task.commentCount),
    stepsDone,
    stepsTotal,
    tainted: task.tainted === true,
  };
}

export function sanitizeBoardSnapshot(raw: unknown): CachedProjectBoardSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const board = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(board.projectId) ||
    !isNonEmptyString(board.projectName) ||
    typeof board.status !== 'string' ||
    !VALID_PROJECT_STATUSES.has(board.status)
  ) {
    return null;
  }
  const canManage = board.canManage === true;
  const rawHealth = typeof board.healthStatus === 'string' && VALID_HEALTH_STATUSES.has(board.healthStatus)
    ? (board.healthStatus as CachedProjectHealthStatus)
    : null;
  const rawCostTier =
    canManage && typeof board.costAlertTier === 'string' && VALID_COST_ALERT_TIERS.has(board.costAlertTier)
      ? (board.costAlertTier as CachedProjectCostAlertTier)
      : 'none';
  const rawTasks = Array.isArray(board.tasks) ? board.tasks : [];
  const tasks = rawTasks
    .slice(0, MAX_CACHED_BOARD_TASKS)
    .map((t) => sanitizeBoardTask(t))
    .filter((t): t is CachedProjectBoardTask => t !== null);
  const clipped = rawTasks.length > MAX_CACHED_BOARD_TASKS;
  return {
    projectId: board.projectId.trim().slice(0, 128),
    projectName: truncateText(board.projectName, MAX_TEXT_LEN),
    status: board.status as CachedProjectStatus,
    healthStatus: rawHealth,
    targetOn: isNonEmptyString(board.targetOn) ? board.targetOn.trim().slice(0, 16) : null,
    ownerName: isNonEmptyString(board.ownerName) ? truncateText(board.ownerName, MAX_TEXT_LEN) : null,
    canManage,
    canWrite: board.canWrite === true,
    costAlertTier: rawCostTier,
    savedAt: typeof board.savedAt === 'number' && Number.isFinite(board.savedAt) ? board.savedAt : Date.now(),
    tasks,
    totalVisible: Math.max(tasks.length, nonNegInt(board.totalVisible)),
    truncated: board.truncated === true || clipped,
  };
}

function sanitizeBoardsLru(rawBoards: readonly unknown[]): CachedProjectBoardSnapshot[] {
  const seen = new Set<string>();
  const sanitized: CachedProjectBoardSnapshot[] = [];
  for (const raw of rawBoards) {
    const board = sanitizeBoardSnapshot(raw);
    if (!board || seen.has(board.projectId)) continue;
    seen.add(board.projectId);
    sanitized.push(board);
  }
  sanitized.sort((a, b) => b.savedAt - a.savedAt);
  return sanitized.slice(0, MAX_CACHED_BOARDS);
}

function sanitizeSnapshot(
  snapshot: Omit<CachedTeamworkProjectsSnapshot, 'v'>,
): CachedTeamworkProjectsSnapshot {
  const projects = snapshot.projects
    .slice(0, MAX_CACHED_PROJECTS)
    .map((p) => sanitizeProjectItem(p))
    .filter((p): p is CachedProjectPulseItem => p !== null);
  const clippedProjects = snapshot.projects.length > MAX_CACHED_PROJECTS;
  const boards = sanitizeBoardsLru(snapshot.boards);
  return {
    v: CACHE_VERSION,
    serverUrl: snapshot.serverUrl.trim(),
    orgId: snapshot.orgId.trim(),
    orgSlug: snapshot.orgSlug.trim(),
    userId: snapshot.userId.trim(),
    savedAt: Number.isFinite(snapshot.savedAt) ? snapshot.savedAt : Date.now(),
    canWrite: snapshot.canWrite === true,
    truncated: snapshot.truncated === true || clippedProjects,
    projects,
    boards,
  };
}

function parseSnapshotBody(raw: unknown): CachedTeamworkProjectsSnapshot | null {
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
    canWrite: s.canWrite === true,
    truncated: s.truncated === true,
    projects: s.projects as CachedProjectPulseItem[],
    boards: Array.isArray(s.boards) ? (s.boards as CachedProjectBoardSnapshot[]) : [],
  });
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function fitChunksBudget(snapshot: CachedTeamworkProjectsSnapshot): {
  fitted: CachedTeamworkProjectsSnapshot;
  chunks: string[];
} | null {
  let candidate: CachedTeamworkProjectsSnapshot = snapshot;
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_PROJECTS_CACHE_CHUNK_BYTES);
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  // Evict oldest cached boards (LRU) first so active projects list survives storage limits.
  while (candidate.boards.length > 0 && chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      boards: candidate.boards.slice(0, candidate.boards.length - 1),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_PROJECTS_CACHE_CHUNK_BYTES);
  }
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  // Trim tail of projects list if needed.
  while (candidate.projects.length > 1 && chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      truncated: true,
      projects: candidate.projects.slice(0, Math.floor(candidate.projects.length * 0.75)),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_PROJECTS_CACHE_CHUNK_BYTES);
  }
  return chunks.length <= MAX_CHUNKS ? { fitted: candidate, chunks } : null;
}

export function createTeamworkProjectsCache(store: KeyValue): TeamworkProjectsCache {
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

  async function readMeta(): Promise<ProjectsCacheMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isProjectsCacheMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<ProjectsCacheStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isProjectsCacheStage(parsed) ? parsed : null;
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

  async function loadUnlocked(
    scope: TeamworkProjectsCacheScope,
  ): Promise<CachedTeamworkProjectsSnapshot | null> {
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

  async function saveUnlocked(
    snapshot: Omit<CachedTeamworkProjectsSnapshot, 'v'>,
    expectedEpoch?: number,
  ): Promise<CachedTeamworkProjectsSnapshot | null> {
    if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return null;

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen = (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0) % 1_000_000) + 1;
    highestGen = nextGen;

    const sanitized = sanitizeSnapshot(snapshot);
    const budgetResult = fitChunksBudget(sanitized);
    if (!budgetResult) return null;
    const { fitted, chunks } = budgetResult;

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(staged.gen, staged.chunks);
    }

    const nextStage: ProjectsCacheStage = { v: CACHE_VERSION, gen: nextGen, chunks: chunks.length };
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
      await removeChunks(nextGen, chunks.length);
      await store.remove(STAGE_KEY);
      return null;
    }

    const meta: ProjectsCacheMeta = {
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
    await store.remove(STAGE_KEY);

    if (previous && previous.gen !== nextGen) {
      await removeChunks(previous.gen, previous.chunks);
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
        const saved = await saveUnlocked(snapshot, expectedEpoch);
        return saved !== null;
      });
    },

    saveProjectsList(snapshot, options) {
      const expectedEpoch = options?.expectedEpoch;
      if (
        !isNonEmptyString(snapshot.serverUrl) ||
        !isNonEmptyString(snapshot.orgId) ||
        !isNonEmptyString(snapshot.orgSlug) ||
        !isNonEmptyString(snapshot.userId)
      ) {
        return Promise.resolve(null);
      }
      if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) {
        return Promise.resolve(null);
      }
      return serialize(async () => {
        if (expectedEpoch !== undefined && expectedEpoch !== clearEpoch) return null;
        const existing = await loadUnlocked({
          serverUrl: snapshot.serverUrl,
          orgId: snapshot.orgId,
          userId: snapshot.userId,
        });
        return saveUnlocked(
          {
            ...snapshot,
            boards: existing?.boards ?? [],
          },
          expectedEpoch,
        );
      });
    },

    saveBoard(scope, board, options) {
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
        const cleanBoard = sanitizeBoardSnapshot(board);
        if (!cleanBoard) return null;
        const existing = await loadUnlocked({
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          userId: scope.userId,
        });
        const mergedBoards = [
          cleanBoard,
          ...(existing?.boards ?? []).filter((b) => b.projectId !== cleanBoard.projectId),
        ].slice(0, MAX_CACHED_BOARDS);
        const nextSnapshot: Omit<CachedTeamworkProjectsSnapshot, 'v'> = existing
          ? {
              serverUrl: existing.serverUrl,
              orgId: existing.orgId,
              orgSlug: existing.orgSlug,
              userId: existing.userId,
              savedAt: Math.max(existing.savedAt, cleanBoard.savedAt),
              canWrite: existing.canWrite || cleanBoard.canWrite,
              truncated: existing.truncated,
              projects: existing.projects,
              boards: mergedBoards,
            }
          : {
              serverUrl: scope.serverUrl.trim(),
              orgId: scope.orgId.trim(),
              orgSlug: scope.orgSlug.trim(),
              userId: scope.userId.trim(),
              savedAt: cleanBoard.savedAt,
              canWrite: cleanBoard.canWrite,
              truncated: false,
              projects: [],
              boards: mergedBoards,
            };
        return saveUnlocked(nextSnapshot, expectedEpoch);
      });
    },

    removeBoard(scope, projectId) {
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
        const remainingBoards = existing.boards.filter((b) => b.projectId !== trimmedProjectId);
        if (remainingBoards.length === existing.boards.length) return;
        const { v: _version, ...withoutVersion } = existing;
        await saveUnlocked({
          ...withoutVersion,
          boards: remainingBoards,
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
