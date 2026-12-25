// SPDX-License-Identifier: AGPL-3.0-only
// Tenant-scoped persisted offline cache for Mobile Today Meetings & Post-Meeting Action Checklist
// (Initiative 4J-3, issue #12888). Scoped by (serverUrl, orgSlug, userId), generation/epoch-fenced,
// 7-day TTL, bounded to max 20 today events and max 50 open action items, cleared on sign-out,
// org switch, user change, or scope revocation.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { vietnamDayOfMs } from './daily-ritual-model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import type {
  MeetingBriefFacts,
  MeetingsTodayFacts,
  MeetingsTodayItem,
  OpenActionItemRow,
  SeriesOpenItem,
  UpcomingAgendaEvent,
} from './model.ts';

const META_KEY = 'ludy.meetings.todayChecklist.meta.v1';
const STAGE_KEY = 'ludy.meetings.todayChecklist.stage.v1';
const GEN_CHUNK_PREFIX = 'ludy.meetings.todayChecklist.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 32;
const MAX_CHUNK_BYTES = 1600;

export const TODAY_CHECKLIST_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TODAY_CHECKLIST_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const TODAY_CHECKLIST_MAX_EVENTS = 20;
export const TODAY_CHECKLIST_MAX_ACTIONS = 50;

function isTimestampExpired(savedAt: number, nowMs: number): boolean {
  if (!Number.isFinite(savedAt) || !Number.isFinite(nowMs)) return true;
  if (savedAt > nowMs + TODAY_CHECKLIST_MAX_FUTURE_SKEW_MS) return true;
  return nowMs - savedAt >= TODAY_CHECKLIST_CACHE_TTL_MS;
}

const MAX_TEXT_LEN = 200;
const MAX_BRIEF_DECISIONS = 10;
const MAX_BRIEF_ITEMS = 12;
const MAX_ROW_LINKS = 10;
const MAX_ROW_POSITIONS = 8;

const VALID_TASK_STATUSES = new Set<string>(['todo', 'in_progress', 'waiting', 'in_review']);
const VALID_ITEM_FLAGS = new Set<string>(['contact_in_title', 'asked_aloud']);
const VALID_LINK_KINDS = new Set<string>(['party', 'deal', 'project']);

export interface CachedTodayChecklistSnapshot {
  v: 1;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  todaySavedAt: number | null;
  openActionsSavedAt: number | null;
  today: MeetingsTodayFacts | null;
  openActions: OpenActionItemRow[];
  totalOpen: number;
  overdueCount: number;
}

export interface TodayChecklistWriteOptions {
  expectedEpoch?: number;
  signal?: AbortSignal;
  isSessionStillActive?: () => boolean;
}

export interface TodayChecklistCache {
  epoch(): number;
  load(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
    options?: { now?: number },
  ): Promise<CachedTodayChecklistSnapshot | null>;
  upsertToday(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      today: MeetingsTodayFacts;
    } & TodayChecklistWriteOptions,
  ): Promise<CachedTodayChecklistSnapshot | null>;
  upsertOpenActions(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      savedAt: number;
      rows: readonly OpenActionItemRow[];
      totalOpen: number;
      overdueCount: number;
    } & TodayChecklistWriteOptions,
  ): Promise<CachedTodayChecklistSnapshot | null>;
  removeOpenAction(
    params: {
      serverUrl: string;
      orgSlug: string;
      userId: string | null;
      itemId: string;
      savedAt: number;
    } & TodayChecklistWriteOptions,
  ): Promise<CachedTodayChecklistSnapshot | null>;
  clearScope(params: { serverUrl: string; orgSlug: string; userId?: string | null }): Promise<void>;
  clear(): Promise<void>;
}

interface CacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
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

const encoder = new TextEncoder();

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function isNonEmptyString(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.trim().length > 0;
}

function clampNonNegInt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Math.floor(raw), Number.MAX_SAFE_INTEGER);
}

function truncateSafe(raw: unknown, maxLen: number): string {
  const clean = sanitizeHermesDisplayLine(raw);
  if (clean.length <= maxLen) return clean;
  let end = maxLen <= 3 ? maxLen : maxLen - 3;
  while (end > 0) {
    const code = clean.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end -= 1;
  }
  return maxLen <= 3 ? clean.slice(0, end) : `${clean.slice(0, end)}...`;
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

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function isCacheMeta(raw: unknown): raw is CacheMeta {
  if (!isPlainObject(raw)) return false;
  return (
    raw.v === CACHE_VERSION &&
    typeof raw.gen === 'number' &&
    Number.isInteger(raw.gen) &&
    raw.gen >= 1 &&
    isNonEmptyString(raw.serverUrl) &&
    isNonEmptyString(raw.orgSlug) &&
    isNonEmptyString(raw.userId) &&
    typeof raw.savedAt === 'number' &&
    Number.isFinite(raw.savedAt) &&
    typeof raw.chunks === 'number' &&
    Number.isInteger(raw.chunks) &&
    raw.chunks >= 1 &&
    raw.chunks <= MAX_CHUNKS
  );
}

function isCacheStage(raw: unknown): raw is CacheStage {
  if (!isPlainObject(raw)) return false;
  const prevValid =
    raw.prevGen === undefined ||
    (typeof raw.prevGen === 'number' &&
      Number.isInteger(raw.prevGen) &&
      raw.prevGen >= 1 &&
      typeof raw.prevChunks === 'number' &&
      Number.isInteger(raw.prevChunks) &&
      raw.prevChunks >= 1 &&
      raw.prevChunks <= MAX_CHUNKS);
  return (
    raw.v === CACHE_VERSION &&
    typeof raw.gen === 'number' &&
    Number.isInteger(raw.gen) &&
    raw.gen >= 1 &&
    typeof raw.chunks === 'number' &&
    Number.isInteger(raw.chunks) &&
    raw.chunks >= 1 &&
    raw.chunks <= MAX_CHUNKS &&
    prevValid
  );
}

function sanitizeAgendaEvent(raw: unknown): UpcomingAgendaEvent | null {
  if (!isPlainObject(raw)) return null;
  const id = truncateSafe(raw.id, 128);
  const startsAt = truncateSafe(raw.startsAt, 48);
  const endsAt = truncateSafe(raw.endsAt, 48);
  if (!id || !startsAt || !endsAt) return null;
  const title = truncateSafe(raw.title, MAX_TEXT_LEN);
  const timeZone = isNonEmptyString(raw.timeZone) ? truncateSafe(raw.timeZone, 64) : 'Asia/Ho_Chi_Minh';
  const meetingId = isNonEmptyString(raw.meetingId) ? truncateSafe(raw.meetingId, 128) : null;
  const joinUrl = isNonEmptyString(raw.joinUrl) ? truncateSafe(raw.joinUrl, 512) : null;
  const invitees = clampNonNegInt(raw.invitees);
  return {
    id,
    title,
    startsAt,
    endsAt,
    timeZone,
    joinUrl,
    meetingId,
    invitees,
  };
}

function sanitizeSeriesOpenItem(raw: unknown): SeriesOpenItem | null {
  if (!isPlainObject(raw)) return null;
  const id = truncateSafe(raw.id, 128);
  const title = truncateSafe(raw.title, MAX_TEXT_LEN);
  if (!id || !title) return null;
  const taskStatus =
    typeof raw.taskStatus === 'string' && VALID_TASK_STATUSES.has(raw.taskStatus)
      ? (raw.taskStatus as SeriesOpenItem['taskStatus'])
      : null;
  return {
    id,
    title,
    who: truncateSafe(raw.who, 120),
    whoUserId: isNonEmptyString(raw.whoUserId) ? truncateSafe(raw.whoUserId, 128) : null,
    assigneeSeat: isNonEmptyString(raw.assigneeSeat) ? truncateSafe(raw.assigneeSeat, 120) : null,
    when: truncateSafe(raw.when, 80),
    whenDate: isNonEmptyString(raw.whenDate) ? truncateSafe(raw.whenDate, 32) : null,
    assigned: raw.assigned === true,
    taskStatus,
    due: isNonEmptyString(raw.due) ? truncateSafe(raw.due, 32) : null,
    ...(raw.taskHidden === true ? { taskHidden: true } : {}),
  };
}

function sanitizeBriefFacts(raw: unknown): MeetingBriefFacts {
  if (!isPlainObject(raw)) {
    return {
      previous: null,
      decisions: [],
      items: [],
      customer: null,
      deals: [],
      supplier: null,
      receivable: null,
      sign: null,
      empty: true,
    };
  }

  let previous: MeetingBriefFacts['previous'] = null;
  if (isPlainObject(raw.previous) && isNonEmptyString(raw.previous.meetingId)) {
    previous = {
      meetingId: truncateSafe(raw.previous.meetingId, 128),
      title: truncateSafe(raw.previous.title, MAX_TEXT_LEN),
      startedAt: truncateSafe(raw.previous.startedAt, 48),
    };
  }

  const decisions: string[] = [];
  if (Array.isArray(raw.decisions)) {
    for (const d of raw.decisions) {
      if (decisions.length >= MAX_BRIEF_DECISIONS) break;
      const clean = truncateSafe(d, MAX_TEXT_LEN);
      if (clean) decisions.push(clean);
    }
  }

  const items: SeriesOpenItem[] = [];
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      if (items.length >= MAX_BRIEF_ITEMS) break;
      const clean = sanitizeSeriesOpenItem(entry);
      if (clean) items.push(clean);
    }
  }

  const customer =
    isPlainObject(raw.customer) && isNonEmptyString(raw.customer.partyId)
      ? {
          partyId: truncateSafe(raw.customer.partyId, 128),
          name: truncateSafe(raw.customer.name, 120),
        }
      : null;

  const empty =
    raw.empty === true && previous === null && decisions.length === 0 && items.length === 0;

  return {
    previous,
    decisions,
    items,
    customer,
    deals: [],
    supplier: null,
    receivable: null,
    sign: null,
    empty,
  };
}

function sanitizeTodayFacts(raw: unknown): MeetingsTodayFacts | null {
  if (!isPlainObject(raw)) return null;
  const enabled = raw.enabled === true;
  const totalMinutes = clampNonNegInt(raw.totalMinutes);
  let moreEvents = raw.moreEvents === true;
  const briefsFor =
    typeof raw.briefsFor === 'number' && Number.isFinite(raw.briefsFor) && raw.briefsFor > 0
      ? Math.floor(raw.briefsFor)
      : null;

  const items: MeetingsTodayItem[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      if (!isPlainObject(entry)) continue;
      const event = sanitizeAgendaEvent(entry.event);
      if (!event) continue;
      const key = event.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (items.length >= TODAY_CHECKLIST_MAX_EVENTS) {
        moreEvents = true;
        break;
      }
      items.push({
        event,
        brief: sanitizeBriefFacts(entry.brief),
      });
    }
  }

  return {
    enabled,
    totalMinutes,
    items,
    moreEvents,
    briefsFor,
  };
}

function sanitizeOpenActionRow(raw: unknown): OpenActionItemRow | null {
  if (!isPlainObject(raw)) return null;
  const id = truncateSafe(raw.id, 128);
  const meetingId = truncateSafe(raw.meetingId, 128);
  const title = truncateSafe(raw.title, MAX_TEXT_LEN);
  if (!id || !meetingId || !title) return null;

  const taskStatus =
    typeof raw.taskStatus === 'string' && VALID_TASK_STATUSES.has(raw.taskStatus)
      ? (raw.taskStatus as OpenActionItemRow['taskStatus'])
      : null;

  const flags: OpenActionItemRow['flags'] = [];
  if (Array.isArray(raw.flags)) {
    for (const flag of raw.flags) {
      if (typeof flag === 'string' && VALID_ITEM_FLAGS.has(flag)) {
        flags.push(flag as OpenActionItemRow['flags'][number]);
      }
    }
  }

  const links: OpenActionItemRow['links'] = [];
  if (Array.isArray(raw.links)) {
    for (const link of raw.links) {
      if (links.length >= MAX_ROW_LINKS) break;
      if (!isPlainObject(link)) continue;
      if (
        typeof link.kind === 'string' &&
        VALID_LINK_KINDS.has(link.kind) &&
        isNonEmptyString(link.id)
      ) {
        links.push({
          kind: link.kind as OpenActionItemRow['links'][number]['kind'],
          id: truncateSafe(link.id, 128),
          name: truncateSafe(link.name, 120),
        });
      }
    }
  }

  const positions: NonNullable<OpenActionItemRow['positions']> = [];
  if (Array.isArray(raw.positions)) {
    for (const pos of raw.positions) {
      if (positions.length >= MAX_ROW_POSITIONS) break;
      if (!isPlainObject(pos) || !isNonEmptyString(pos.id)) continue;
      positions.push({
        id: truncateSafe(pos.id, 128),
        title: truncateSafe(pos.title, 120),
      });
    }
  }

  const optionalTaskId = isNonEmptyString(raw.taskId) ? truncateSafe(raw.taskId, 128) : undefined;

  const base: OpenActionItemRow = {
    id,
    meetingId,
    meetingTitle: truncateSafe(raw.meetingTitle, MAX_TEXT_LEN),
    heldAt: truncateSafe(raw.heldAt, 48),
    title,
    who: truncateSafe(raw.who, 120),
    whoUserId: isNonEmptyString(raw.whoUserId) ? truncateSafe(raw.whoUserId, 128) : null,
    assigneeSeat: isNonEmptyString(raw.assigneeSeat) ? truncateSafe(raw.assigneeSeat, 120) : null,
    when: truncateSafe(raw.when, 80),
    whenDate: isNonEmptyString(raw.whenDate) ? truncateSafe(raw.whenDate, 32) : null,
    overdue: raw.overdue === true,
    assigned: raw.assigned === true,
    taskStatus,
    ...(raw.taskHidden === true ? { taskHidden: true } : {}),
    flags,
    clean: raw.clean === true,
    links,
    ...(isNonEmptyString(raw.updatedAt) ? { updatedAt: truncateSafe(raw.updatedAt, 48) } : {}),
    ...(positions.length > 0 ? { positions } : {}),
    isRecorder: raw.isRecorder === true,
  };

  if (optionalTaskId !== undefined) {
    return Object.assign(base, { taskId: optionalTaskId });
  }
  return base;
}

function sanitizeOpenActionsList(raw: unknown): OpenActionItemRow[] {
  if (!Array.isArray(raw)) return [];
  const out: OpenActionItemRow[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= TODAY_CHECKLIST_MAX_ACTIONS) break;
    const clean = sanitizeOpenActionRow(entry);
    if (!clean) continue;
    const key = clean.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function sanitizeSnapshot(
  input: Omit<CachedTodayChecklistSnapshot, 'v'>,
): CachedTodayChecklistSnapshot {
  const openActions = sanitizeOpenActionsList(input.openActions);
  const today = input.today ? sanitizeTodayFacts(input.today) : null;
  const overdueInRows = openActions.filter((r) => r.overdue).length;
  const savedAt = Number.isFinite(input.savedAt) ? input.savedAt : Date.now();
  const todaySavedAt =
    today !== null
      ? typeof input.todaySavedAt === 'number' && Number.isFinite(input.todaySavedAt)
        ? input.todaySavedAt
        : savedAt
      : null;
  const openActionsSavedAt =
    typeof input.openActionsSavedAt === 'number' && Number.isFinite(input.openActionsSavedAt)
      ? input.openActionsSavedAt
      : openActions.length > 0
        ? savedAt
        : null;
  return {
    v: CACHE_VERSION,
    serverUrl: input.serverUrl.trim(),
    orgSlug: input.orgSlug.trim(),
    userId: input.userId.trim(),
    savedAt,
    todaySavedAt,
    openActionsSavedAt,
    today,
    openActions,
    totalOpen: Math.max(openActions.length, clampNonNegInt(input.totalOpen)),
    overdueCount: Math.max(overdueInRows, clampNonNegInt(input.overdueCount)),
  };
}

function parseSnapshotBody(raw: unknown): CachedTodayChecklistSnapshot | null {
  if (!isPlainObject(raw)) return null;
  if (
    raw.v !== CACHE_VERSION ||
    !isNonEmptyString(raw.serverUrl) ||
    !isNonEmptyString(raw.orgSlug) ||
    !isNonEmptyString(raw.userId) ||
    typeof raw.savedAt !== 'number' ||
    !Number.isFinite(raw.savedAt) ||
    !Array.isArray(raw.openActions)
  ) {
    return null;
  }
  return sanitizeSnapshot({
    serverUrl: raw.serverUrl,
    orgSlug: raw.orgSlug,
    userId: raw.userId,
    savedAt: raw.savedAt,
    todaySavedAt:
      typeof raw.todaySavedAt === 'number' && Number.isFinite(raw.todaySavedAt)
        ? raw.todaySavedAt
        : raw.today
          ? raw.savedAt
          : null,
    openActionsSavedAt:
      typeof raw.openActionsSavedAt === 'number' && Number.isFinite(raw.openActionsSavedAt)
        ? raw.openActionsSavedAt
        : raw.openActions.length > 0
          ? raw.savedAt
          : null,
    today: raw.today === null || raw.today === undefined ? null : (raw.today as MeetingsTodayFacts),
    openActions: raw.openActions as OpenActionItemRow[],
    totalOpen: clampNonNegInt(raw.totalOpen),
    overdueCount: clampNonNegInt(raw.overdueCount),
  });
}

function fitChunksBudget(snapshot: CachedTodayChecklistSnapshot): {
  fitted: CachedTodayChecklistSnapshot;
  chunks: string[];
} | null {
  let candidate: CachedTodayChecklistSnapshot = snapshot;
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_CHUNK_BYTES);
  if (chunks.length <= MAX_CHUNKS) return { fitted: candidate, chunks };

  // Trim open actions first, then today events, keeping most important entries within KeyValue budget.
  let attempts = 0;
  while (chunks.length > MAX_CHUNKS && attempts < 10) {
    if (candidate.openActions.length > 5) {
      candidate = {
        ...candidate,
        openActions: candidate.openActions.slice(0, Math.floor(candidate.openActions.length * 0.7)),
      };
    } else if (candidate.today && candidate.today.items.length > 3) {
      candidate = {
        ...candidate,
        today: {
          ...candidate.today,
          items: candidate.today.items.slice(0, Math.floor(candidate.today.items.length * 0.7)),
          moreEvents: true,
        },
      };
    } else {
      break;
    }
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_CHUNK_BYTES);
    attempts += 1;
  }

  return chunks.length <= MAX_CHUNKS ? { fitted: candidate, chunks } : null;
}

export function createTodayChecklistCache(store: KeyValue): TodayChecklistCache {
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
    let meta: CacheMeta | null = null;
    let stage: CacheStage | null = null;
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
      ...[...gens.entries()].map(([gen, count]) => removeChunks(gen, count)),
    ]);
  }

  function isWriteFencedOut(options: TodayChecklistWriteOptions): boolean {
    if (options.signal?.aborted) return true;
    if (options.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) return true;
    if (options.isSessionStillActive && !options.isSessionStillActive()) return true;
    return false;
  }

  async function loadUnlocked(
    serverUrl: string,
    orgSlug: string,
    userId: string,
    nowMs: number,
  ): Promise<CachedTodayChecklistSnapshot | null> {
    const cleanServer = serverUrl.trim();
    const cleanOrg = orgSlug.trim();
    const cleanUser = userId.trim();
    if (!cleanServer || !cleanOrg || !cleanUser) return null;

    const meta = await readMeta();
    if (!meta) return null;
    if (
      meta.serverUrl !== cleanServer ||
      meta.orgSlug !== cleanOrg ||
      meta.userId !== cleanUser
    ) {
      return null;
    }
    highestGen = Math.max(highestGen, meta.gen);

    // 7-day TTL expiry + future clock-skew guard: wipe stale or future-dated snapshots automatically.
    if (isTimestampExpired(meta.savedAt, nowMs)) {
      await clearUnlocked();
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
      const snapshot = parseSnapshotBody(parsed);
      if (!snapshot) return null;
      if (
        snapshot.serverUrl !== cleanServer ||
        snapshot.orgSlug !== cleanOrg ||
        snapshot.userId !== cleanUser
      ) {
        return null;
      }
      if (isTimestampExpired(snapshot.savedAt, nowMs)) {
        await clearUnlocked();
        return null;
      }

      const todayExpired =
        snapshot.today === null ||
        snapshot.todaySavedAt === null ||
        isTimestampExpired(snapshot.todaySavedAt, nowMs);
      const openActionsExpired =
        snapshot.openActionsSavedAt === null ||
        isTimestampExpired(snapshot.openActionsSavedAt, nowMs);

      if (todayExpired && openActionsExpired) {
        await clearUnlocked();
        return null;
      }

      const todayDay = vietnamDayOfMs(nowMs);
      let newlyOverdueDelta = 0;
      const refreshedOpenActions = openActionsExpired
        ? []
        : snapshot.openActions.map((row) => {
            if (
              !row.overdue &&
              typeof row.whenDate === 'string' &&
              /^\d{4}-\d{2}-\d{2}$/.test(row.whenDate) &&
              row.whenDate < todayDay
            ) {
              newlyOverdueDelta += 1;
              return { ...row, overdue: true };
            }
            return row;
          });
      const refreshedOverdueInRows = refreshedOpenActions.filter((r) => r.overdue).length;
      const refreshedOverdueCount = openActionsExpired
        ? 0
        : Math.max(refreshedOverdueInRows, snapshot.overdueCount + newlyOverdueDelta);

      return {
        ...snapshot,
        today: todayExpired ? null : snapshot.today,
        todaySavedAt: todayExpired ? null : snapshot.todaySavedAt,
        openActions: refreshedOpenActions,
        openActionsSavedAt: openActionsExpired ? null : snapshot.openActionsSavedAt,
        totalOpen: openActionsExpired ? 0 : snapshot.totalOpen,
        overdueCount: refreshedOverdueCount,
      };
    } catch {
      return null;
    }
  }

  async function saveUnlocked(
    snapshot: Omit<CachedTodayChecklistSnapshot, 'v'>,
    options: TodayChecklistWriteOptions,
  ): Promise<CachedTodayChecklistSnapshot | null> {
    if (isWriteFencedOut(options)) return null;

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen =
      Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0, staged?.prevGen ?? 0) + 1;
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

    const nextStage: CacheStage = {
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

    if (isWriteFencedOut(options)) {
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

    const meta: CacheMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      serverUrl: fitted.serverUrl,
      orgSlug: fitted.orgSlug,
      userId: fitted.userId,
      savedAt: fitted.savedAt,
      chunks: chunks.length,
    };
    await store.set(META_KEY, JSON.stringify(meta));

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

    load(serverUrl, orgSlug, userId, options) {
      if (!isNonEmptyString(serverUrl) || !isNonEmptyString(orgSlug) || !isNonEmptyString(userId)) {
        return Promise.resolve(null);
      }
      const nowMs =
        typeof options?.now === 'number' && Number.isFinite(options.now)
          ? options.now
          : Date.now();
      return serialize(() => loadUnlocked(serverUrl, orgSlug, userId, nowMs));
    },

    upsertToday(params) {
      if (
        !isNonEmptyString(params.serverUrl) ||
        !isNonEmptyString(params.orgSlug) ||
        !isNonEmptyString(params.userId)
      ) {
        return Promise.resolve(null);
      }
      if (isWriteFencedOut(params)) return Promise.resolve(null);
      const userId = params.userId;
      return serialize(async () => {
        if (isWriteFencedOut(params)) return null;
        const existing = await loadUnlocked(
          params.serverUrl,
          params.orgSlug,
          userId,
          params.savedAt,
        );
        return saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: params.savedAt,
            todaySavedAt: params.savedAt,
            openActionsSavedAt: existing?.openActionsSavedAt ?? null,
            today: params.today,
            openActions: existing?.openActions ?? [],
            totalOpen: existing?.totalOpen ?? 0,
            overdueCount: existing?.overdueCount ?? 0,
          },
          params,
        );
      });
    },

    upsertOpenActions(params) {
      if (
        !isNonEmptyString(params.serverUrl) ||
        !isNonEmptyString(params.orgSlug) ||
        !isNonEmptyString(params.userId)
      ) {
        return Promise.resolve(null);
      }
      if (isWriteFencedOut(params)) return Promise.resolve(null);
      const userId = params.userId;
      return serialize(async () => {
        if (isWriteFencedOut(params)) return null;
        const existing = await loadUnlocked(
          params.serverUrl,
          params.orgSlug,
          userId,
          params.savedAt,
        );
        return saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: params.savedAt,
            todaySavedAt: existing?.todaySavedAt ?? null,
            openActionsSavedAt: params.savedAt,
            today: existing?.today ?? null,
            openActions: [...params.rows],
            totalOpen: params.totalOpen,
            overdueCount: params.overdueCount,
          },
          params,
        );
      });
    },

    removeOpenAction(params) {
      if (
        !isNonEmptyString(params.serverUrl) ||
        !isNonEmptyString(params.orgSlug) ||
        !isNonEmptyString(params.userId) ||
        !isNonEmptyString(params.itemId)
      ) {
        return Promise.resolve(null);
      }
      if (isWriteFencedOut(params)) return Promise.resolve(null);
      const userId = params.userId;
      const targetId = params.itemId.trim().toLowerCase();
      return serialize(async () => {
        if (isWriteFencedOut(params)) return null;
        const existing = await loadUnlocked(
          params.serverUrl,
          params.orgSlug,
          userId,
          params.savedAt,
        );
        if (!existing || existing.openActionsSavedAt === null) return existing;
        const removed = existing.openActions.find((r) => r.id.toLowerCase() === targetId);
        if (!removed) return existing;
        const nextRows = existing.openActions.filter((r) => r.id.toLowerCase() !== targetId);
        const nextTotalOpen = Math.max(nextRows.length, existing.totalOpen - 1);
        const nextOverdueCount = Math.max(
          nextRows.filter((r) => r.overdue).length,
          removed.overdue ? existing.overdueCount - 1 : existing.overdueCount,
        );
        return saveUnlocked(
          {
            serverUrl: params.serverUrl,
            orgSlug: params.orgSlug,
            userId,
            savedAt: Math.max(existing.savedAt, params.savedAt),
            todaySavedAt: existing.todaySavedAt,
            openActionsSavedAt: existing.openActionsSavedAt,
            today: existing.today,
            openActions: nextRows,
            totalOpen: nextTotalOpen,
            overdueCount: nextOverdueCount,
          },
          params,
        );
      });
    },

    clearScope(params) {
      clearEpoch += 1;
      return serialize(async () => {
        const cleanServer = params.serverUrl.trim();
        const cleanOrg = params.orgSlug.trim();
        const cleanUser =
          typeof params.userId === 'string' && params.userId.trim().length > 0
            ? params.userId.trim()
            : null;
        const meta = await readMeta();
        if (!meta) return;
        const scopeMatches =
          meta.serverUrl === cleanServer &&
          meta.orgSlug === cleanOrg &&
          (cleanUser === null || meta.userId === cleanUser);
        if (scopeMatches) {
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

export interface TodayChecklistSessionLifecycleSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching server, org, or bound user
 * immediately clears the persisted Today & Action Checklist cache.
 */
export function bindTodayChecklistCacheSessionWipe(
  sessionSource: TodayChecklistSessionLifecycleSource,
  cache: Pick<TodayChecklistCache, 'clear'>,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null = initial.status === 'active' ? initial.orgSlug : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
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

let registeredTodayChecklistCache: TodayChecklistCache | null = null;

/** Registers the app-wide TodayChecklistCache singleton (wired by runtime.ts). */
export function registerTodayChecklistCache(cache: TodayChecklistCache | null): void {
  registeredTodayChecklistCache = cache;
}

/** Returns the registered TodayChecklistCache singleton, or null in isolated unit tests. */
export function getRegisteredTodayChecklistCache(): TodayChecklistCache | null {
  return registeredTodayChecklistCache;
}
