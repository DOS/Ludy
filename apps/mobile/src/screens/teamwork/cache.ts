// SPDX-License-Identifier: AGPL-3.0-only
// Offline-tolerant encrypted read cache for mobile Teamwork My Work (issue #10091).
// Strictly scoped by (serverUrl, orgId, userId), written atomically in Keychain-safe UTF-8 chunks
// with epoch/generation isolation, and completely wiped on sign-out or org switch.

import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.cache.meta.v1';
const STAGE_KEY = 'ludy.teamwork.cache.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.cache.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.cache.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 32;
const MAX_CHUNK_BYTES = 1600;
const MAX_CACHED_TODOS = 80;
const MAX_CACHED_TASKS = 80;
const MAX_TITLE_LEN = 300;
const MAX_TAG_LEN = 40;
const MAX_TAGS = 10;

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
}

export interface TeamworkCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkCache {
  epoch(): number;
  load(scope: TeamworkCacheScope): Promise<CachedMyWorkSnapshot | null>;
  loadByVerifiedSlug(serverUrl: string, orgSlug: string, userId: string | null): Promise<CachedMyWorkSnapshot | null>;
  resolveVerifiedOrgId(serverUrl: string, orgSlug: string, userId: string | null): Promise<string | null>;
  save(
    snapshot: Omit<CachedMyWorkSnapshot, 'v'>,
    options?: { expectedEpoch?: number },
  ): Promise<boolean>;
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

function sanitizeSnapshot(input: Omit<CachedMyWorkSnapshot, 'v'>): CachedMyWorkSnapshot {
  const todos = input.todos
    .slice(0, MAX_CACHED_TODOS)
    .map(parseCachedTodo)
    .filter((item): item is CachedMyWorkTodo => item !== null);
  const tasks = input.tasks
    .slice(0, MAX_CACHED_TASKS)
    .map(parseCachedTask)
    .filter((item): item is CachedMyWorkTask => item !== null);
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
  };
}

function fitSnapshotChunks(snapshot: CachedMyWorkSnapshot): string[] {
  let todoLimit = snapshot.todos.length;
  let taskLimit = snapshot.tasks.length;
  while (true) {
    const json = JSON.stringify({
      todos: snapshot.todos.slice(0, todoLimit),
      tasks: snapshot.tasks.slice(0, taskLimit),
      tasksTruncated: snapshot.tasksTruncated || taskLimit < snapshot.tasks.length,
      projectsAvailable: snapshot.projectsAvailable,
      noSeatHint: snapshot.noSeatHint,
    });
    const chunks = splitUtf8Chunks(json, MAX_CHUNK_BYTES);
    if (chunks.length <= MAX_CHUNKS) return chunks;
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
      }),
      MAX_CHUNK_BYTES,
    );
  }
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

export function createTeamworkCache(store: KeyValue): TeamworkCache {
  let clearEpoch = 0;
  let highestGen = 0;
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

  async function removeChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await store.remove(chunkKey(gen, i));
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
      };
    } catch {
      return null;
    }
  }

  async function clearUnlocked(): Promise<void> {
    const meta = await readMeta();
    const staged = await readStage();
    await store.remove(META_KEY);
    await store.remove(VERIFIED_ORG_KEY);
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
