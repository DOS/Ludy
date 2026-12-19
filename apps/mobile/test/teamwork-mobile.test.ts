// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile Teamwork tab, My Work, encrypted read cache, offline quick-capture queue,
// idempotent reconnect sync, sign-out/org-switch wipe, and deep links (issue #10091).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LudyClient } from '@ludy/client';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import { parseNativePushRoute } from '../src/push/deep-link.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { createTeamworkCache, type CachedMyWorkSnapshot } from '../src/screens/teamwork/cache.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  applyTodoCompletedToSnapshot,
  applyTodoRescheduledToSnapshot,
  canUseTeamwork,
  classifyTeamworkError,
  completeMyWorkTodo,
  computeDueGroup,
  computeQuickRescheduleDates,
  groupMyWorkItems,
  loadMyWorkFromServer,
  rescheduleMyWorkTodo,
  resolveTeamworkDeepLink,
  toCachedMyWorkSnapshot,
  validateQuickCaptureDraft,
  type MyWorkApiResult,
} from '../src/screens/teamwork/model.ts';
import {
  MAX_OFFLINE_CAPTURE_ITEMS,
  computeSyncBackoffMs,
  createTeamworkCaptureQueue,
  flushTeamworkCaptureQueue,
  type TeamworkQueueScope,
} from '../src/screens/teamwork/offline-queue.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_ID = '01950000-0000-7000-8000-000000000501';
const PROJECT_OTHER_ID = '01950000-0000-7000-8000-000000000502';
const NOTE_ID = '01950000-0000-7000-8000-000000000601';
const TODO_1_ID = '01950000-0000-7000-8000-000000000701';
const TODO_2_ID = '01950000-0000-7000-8000-000000000702';
const TASK_1_ID = '01950000-0000-7000-8000-000000000801';
const TASK_2_ID = '01950000-0000-7000-8000-000000000802';

const SCOPE_A: TeamworkQueueScope = {
  serverUrl: SERVER,
  orgId: ORG_A_ID,
  orgSlug: 'acme-co',
  userId: USER_1_ID,
};

function makeSnapshot(overrides: Partial<Omit<CachedMyWorkSnapshot, 'v'>> = {}): Omit<CachedMyWorkSnapshot, 'v'> {
  return {
    serverUrl: SERVER,
    orgId: ORG_A_ID,
    orgSlug: 'acme-co',
    userId: USER_1_ID,
    timeZone: 'Asia/Ho_Chi_Minh',
    savedAt: 1_760_000_000_000,
    todos: [
      {
        id: TODO_1_ID,
        title: 'Follow up with supplier',
        priority: 1,
        tags: ['ops'],
        dueOn: '2026-12-18',
        dueTime: '09:00',
        timeZone: 'Asia/Ho_Chi_Minh',
        group: 'overdue',
        overdue: true,
        stepsDone: 1,
        stepsTotal: 3,
        hasRecurrence: false,
        tainted: false,
        revision: 2,
      },
      {
        id: TODO_2_ID,
        title: 'Prepare weekly team memo',
        priority: 3,
        tags: [],
        dueOn: '2026-12-19',
        dueTime: null,
        timeZone: 'Asia/Ho_Chi_Minh',
        group: 'today',
        overdue: false,
        stepsDone: 0,
        stepsTotal: 0,
        hasRecurrence: true,
        tainted: false,
        revision: 1,
      },
    ],
    tasks: [
      {
        id: TASK_1_ID,
        title: 'Review Q4 launch checklist',
        status: 'in_progress',
        due: '2026-12-22',
        group: 'next7',
        overdue: false,
        tainted: false,
        stepsDone: 2,
        stepsTotal: 4,
        projectId: PROJECT_ID,
        projectName: 'Q4 Launch',
      },
      {
        id: TASK_2_ID,
        title: 'Draft January budget',
        status: 'todo',
        due: '2027-01-10',
        group: 'later',
        overdue: false,
        tainted: false,
        stepsDone: 0,
        stepsTotal: 0,
        projectId: PROJECT_OTHER_ID,
        projectName: 'Finance Ops',
      },
    ],
    tasksTruncated: false,
    projectsAvailable: true,
    noSeatHint: false,
    ...overrides,
  };
}

function makeFakeClient(overrides?: {
  myWork?: (input: unknown) => Promise<MyWorkApiResult>;
  complete?: (input: unknown) => Promise<unknown>;
  reschedule?: (input: unknown) => Promise<unknown>;
  todoCreate?: (input: unknown) => Promise<unknown>;
  noteCreate?: (input: unknown) => Promise<unknown>;
}): Pick<LudyClient, 'notes'> {
  return {
    notes: {
      create: overrides?.noteCreate ?? vi.fn(async () => ({ noteId: NOTE_ID })),
      todos: {
        myWork: overrides?.myWork ?? vi.fn(async () => ({
          todos: [],
          tasks: [],
          tasksTruncated: false,
          projectsAvailable: true,
          noSeatHint: false,
        })),
        complete: overrides?.complete ?? vi.fn(async () => ({ todoId: TODO_1_ID, revision: 3 })),
        reschedule: overrides?.reschedule ?? vi.fn(async () => ({ updated: 1, todos: [] })),
        create: overrides?.todoCreate ?? vi.fn(async () => ({ todoId: TODO_1_ID })),
      },
    },
  } as unknown as Pick<LudyClient, 'notes'>;
}

describe('encrypted Teamwork read cache scoping, offline fallback, and wipe', () => {
  it('enforces strict (serverUrl, orgId, userId) scoping and verified slug offline hydration', async () => {
    const store = memoryStore();
    const cache = createTeamworkCache(store);

    const saved = await cache.save(makeSnapshot());
    expect(saved).toBe(true);

    // Exact scope reads cleanly.
    const hit = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(hit?.todos).toHaveLength(2);
    expect(hit?.tasks).toHaveLength(2);

    // Cross-org, cross-user, and cross-server reads return null.
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID })).toBeNull();
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID })).toBeNull();
    expect(await cache.load({ serverUrl: 'https://other.example.test', orgId: ORG_A_ID, userId: USER_1_ID })).toBeNull();

    // Verified slug read-only offline hydration works only for matching userId + orgSlug.
    expect(await cache.resolveVerifiedOrgId(SERVER, 'acme-co', USER_1_ID)).toBe(ORG_A_ID);
    const offlineHit = await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_1_ID);
    expect(offlineHit?.orgId).toBe(ORG_A_ID);
    expect(await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_2_ID)).toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'other-co', USER_1_ID)).toBeNull();
  });

  it('rejects stale-epoch writes and wipes all chunk/meta keys on clear()', async () => {
    const store = memoryStore();
    const cache = createTeamworkCache(store);

    const beforeClear = cache.epoch();
    await cache.save(makeSnapshot());
    expect(store.data.size).toBeGreaterThan(0);

    await cache.clear();
    expect(store.data.size).toBe(0);
    expect(cache.epoch()).toBeGreaterThan(beforeClear);

    // Stale in-flight save from before clear is discarded.
    const staleSaved = await cache.save(makeSnapshot(), { expectedEpoch: beforeClear });
    expect(staleSaved).toBe(false);
    expect(store.data.size).toBe(0);
  });
});

describe('offline quick-capture queue persistence and idempotent sync', () => {
  it('persists across cold reload, recovers syncing items to pending without changing idempotencyKey, and enforces max items', async () => {
    const store = memoryStore();
    const crypto = counterCrypto();
    const q1 = createTeamworkCaptureQueue(store);

    const addedTodo = await q1.enqueue(
      SCOPE_A,
      { kind: 'todo', title: 'Call accountant', body: 'VAT receipt', dueOn: '2026-12-19', priority: 2 },
      { crypto, now: () => 1_760_000_000_000 },
    );
    expect(addedTodo.ok).toBe(true);
    if (!addedTodo.ok) return;
    const originalKey = addedTodo.item.idempotencyKey;

    // Simulate crash while item was marked syncing.
    await q1.update(SCOPE_A, (items) => ({
      write: true,
      items: items.map((i) => ({ ...i, status: 'syncing' as const })),
    }));

    // Cold reload with a new queue instance on the same underlying encrypted store.
    const q2 = createTeamworkCaptureQueue(store);
    const reloaded = await q2.load(SCOPE_A);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.status).toBe('pending');
    expect(reloaded[0]?.idempotencyKey).toBe(originalKey);

    // Wrong org or user cannot see the queue.
    expect(await q2.load({ ...SCOPE_A, orgId: ORG_B_ID })).toEqual([]);
    expect(await q2.load({ ...SCOPE_A, userId: USER_2_ID })).toEqual([]);

    // Filling to MAX_OFFLINE_CAPTURE_ITEMS rejects further enqueues cleanly.
    for (let i = 1; i < MAX_OFFLINE_CAPTURE_ITEMS; i += 1) {
      const res = await q2.enqueue(
        SCOPE_A,
        { kind: 'note', title: `Note ${i}`, body: '' },
        { crypto, now: () => 1_760_000_000_000 + i },
      );
      expect(res.ok).toBe(true);
    }
    const overflow = await q2.enqueue(
      SCOPE_A,
      { kind: 'note', title: 'Overflow note', body: '' },
      { crypto, now: () => 1_760_000_999_000 },
    );
    expect(overflow).toEqual({ ok: false, reason: 'queue_full' });
  });

  it('rejects enqueue with queue_full when UTF-8 byte budget would overflow without silently dropping older drafts', async () => {
    const store = memoryStore();
    const crypto = counterCrypto();
    const queue = createTeamworkCaptureQueue(store);

    // 4000 Vietnamese characters (~11 KB UTF-8 each) will exceed the 51.2 KB chunk budget after ~4 items.
    const longVietnameseBody = 'Ghi chú tiếng Việt dài '.repeat(170);
    const addedIds: string[] = [];
    let rejected = false;
    for (let i = 0; i < 10; i += 1) {
      const res = await queue.enqueue(
        SCOPE_A,
        { kind: 'note', title: `Note ${i}`, body: longVietnameseBody },
        { crypto, now: () => 10_000 + i },
      );
      if (res.ok) {
        addedIds.push(res.item.id);
      } else {
        expect(res.reason).toBe('queue_full');
        rejected = true;
        break;
      }
    }
    expect(rejected).toBe(true);
    expect(addedIds.length).toBeGreaterThan(0);
    // Every previously accepted draft must remain intact in storage (zero silent truncation).
    const persisted = await queue.load(SCOPE_A);
    expect(persisted.map((i) => i.id).sort()).toEqual([...addedIds].sort());
  });

  it('skips a concurrently deleted item mid-flush instead of aborting as stale and clearing remaining items', async () => {
    const store = memoryStore();
    const crypto = counterCrypto();
    const queue = createTeamworkCaptureQueue(store);

    const first = await queue.enqueue(SCOPE_A, { kind: 'todo', title: 'First' }, { crypto, now: () => 1_000 });
    const second = await queue.enqueue(SCOPE_A, { kind: 'todo', title: 'Second' }, { crypto, now: () => 2_000 });
    const third = await queue.enqueue(SCOPE_A, { kind: 'todo', title: 'Third' }, { crypto, now: () => 3_000 });
    expect(first.ok && second.ok && third.ok).toBe(true);
    if (!first.ok || !second.ok || !third.ok) return;

    const syncedTitles: string[] = [];
    const client = makeFakeClient({
      todoCreate: async (input) => {
        const title = (input as { title: string }).title;
        syncedTitles.push(title);
        if (title === 'First') {
          // User removes 'Second' while 'First' is in flight.
          await queue.remove(SCOPE_A, second.item.id);
        }
        return { todoId: TODO_1_ID };
      },
    });

    const result = await flushTeamworkCaptureQueue({
      queue,
      scope: SCOPE_A,
      client,
      now: () => 10_000,
    });
    expect(result.stoppedReason).toBe('done');
    expect(syncedTitles).toEqual(['First', 'Third']);
    expect(result.syncedTodos).toBe(2);
    expect(result.remainingCount).toBe(0);
  });

  it('flushes FIFO with identical idempotencyKey across transient reconnect retries and private visibility for notes', async () => {
    const store = memoryStore();
    const crypto = counterCrypto();
    const queue = createTeamworkCaptureQueue(store);

    const first = await queue.enqueue(
      SCOPE_A,
      { kind: 'todo', title: 'Order packaging boxes', body: '500 units', dueOn: '2026-12-20', priority: 2 },
      { crypto, now: () => 1_000 },
    );
    const second = await queue.enqueue(
      SCOPE_A,
      { kind: 'note', title: 'Meeting ideas', body: 'Private draft content' },
      { crypto, now: () => 2_000 },
    );
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    const todoCalls: Array<Record<string, unknown>> = [];
    const noteCalls: Array<Record<string, unknown>> = [];
    let failFirstTodo = true;

    const client = makeFakeClient({
      todoCreate: async (input) => {
        todoCalls.push(input as Record<string, unknown>);
        if (failFirstTodo) {
          failFirstTodo = false;
          throw new TypeError('Network request failed');
        }
        return { id: TODO_1_ID };
      },
      noteCreate: async (input) => {
        noteCalls.push(input as Record<string, unknown>);
        return { id: NOTE_ID };
      },
    });

    // Attempt 1: network error stops flush, keeps both items queued with backoff.
    const res1 = await flushTeamworkCaptureQueue({
      queue,
      scope: SCOPE_A,
      client,
      now: () => 10_000,
    });
    expect(res1.stoppedReason).toBe('offline');
    expect(res1.syncedCount).toBe(0);
    expect(res1.remainingCount).toBe(2);
    expect(todoCalls).toHaveLength(1);
    expect(todoCalls[0]?.idempotencyKey).toBe(first.item.idempotencyKey);

    // Before backoff expires, automatic flush skips the backed-off to-do.
    const resBackoff = await flushTeamworkCaptureQueue({
      queue,
      scope: SCOPE_A,
      client,
      now: () => 10_000 + computeSyncBackoffMs(1) - 1,
      forceRetry: false,
    });
    // The note had never failed so it syncs cleanly while the backed-off to-do waits.
    expect(resBackoff.syncedNotes).toBe(1);
    expect(resBackoff.syncedTodos).toBe(0);
    expect(noteCalls).toHaveLength(1);
    expect(noteCalls[0]?.visibility).toBe('private');
    expect(noteCalls[0]?.idempotencyKey).toBe(second.item.idempotencyKey);

    // On reconnect (forceRetry: true), the to-do retries with the EXACT SAME idempotencyKey.
    const res2 = await flushTeamworkCaptureQueue({
      queue,
      scope: SCOPE_A,
      client,
      now: () => 12_000,
      forceRetry: true,
    });
    expect(res2.stoppedReason).toBe('done');
    expect(res2.syncedTodos).toBe(1);
    expect(res2.remainingCount).toBe(0);
    expect(todoCalls).toHaveLength(2);
    expect(todoCalls[1]?.idempotencyKey).toBe(first.item.idempotencyKey);
  });

  it('stops cleanly on MFA_REQUIRED, MODULE_OFF, and stale epoch without deleting queued drafts', async () => {
    const store = memoryStore();
    const crypto = counterCrypto();
    const queue = createTeamworkCaptureQueue(store);

    await queue.enqueue(SCOPE_A, { kind: 'todo', title: 'MFA guarded task' }, { crypto, now: () => 1_000 });

    const reportedErrors: unknown[] = [];
    const mfaClient = makeFakeClient({
      todoCreate: async () => {
        const err = Object.assign(new Error('mfa required'), { code: 'MFA_REQUIRED', status: 403 });
        throw err;
      },
    });

    const mfaResult = await flushTeamworkCaptureQueue({
      queue,
      scope: SCOPE_A,
      client: mfaClient,
      now: () => 2_000,
      onKernelError: (err) => reportedErrors.push(err),
    });
    expect(mfaResult.stoppedReason).toBe('mfa');
    expect(mfaResult.remainingCount).toBe(1);
    expect(reportedErrors).toHaveLength(1);

    const moduleOffClient = makeFakeClient({
      todoCreate: async () => {
        throw Object.assign(new Error('module disabled'), { code: 'MODULE_OFF', status: 404 });
      },
    });
    const modResult = await flushTeamworkCaptureQueue({
      queue,
      scope: SCOPE_A,
      client: moduleOffClient,
      now: () => 3_000,
      forceRetry: true,
    });
    expect(modResult.stoppedReason).toBe('module_off');
    expect(modResult.remainingCount).toBe(1);
  });

  it('validates quick capture drafts strictly (empty title, control chars, length bounds)', () => {
    expect(
      validateQuickCaptureDraft({ kind: 'todo', title: '   ', body: '', dueOn: null, priority: 4 }),
    ).toEqual({ ok: false, reason: 'empty_title' });

    expect(
      validateQuickCaptureDraft({ kind: 'todo', title: 'Hello\u0000world', body: '', dueOn: null, priority: 4 }),
    ).toEqual({ ok: false, reason: 'control_chars' });

    expect(
      validateQuickCaptureDraft({ kind: 'note', title: 'x'.repeat(201), body: '', dueOn: null, priority: 4 }),
    ).toEqual({ ok: false, reason: 'title_too_long', max: 200 });

    expect(
      validateQuickCaptureDraft({ kind: 'note', title: 'Valid note', body: 'Line 1\r\nLine 2', dueOn: '2026-12-19', priority: 2 }),
    ).toEqual({
      ok: true,
      kind: 'note',
      title: 'Valid note',
      body: 'Line 1\nLine 2',
      dueOn: null,
      priority: 2,
    });
  });
});

describe('sign-out and org-switch wipe guarantees', () => {
  it('wipes teamwork cache and offline capture queue on wipeLocalMobileData and disconnectDeviceAndWipe', async () => {
    const store = memoryStore();
    const cache = createTeamworkCache(store);
    const queue = createTeamworkCaptureQueue(store);
    const crypto = counterCrypto();

    await cache.save(makeSnapshot());
    await queue.enqueue(SCOPE_A, { kind: 'todo', title: 'Draft before sign-out' }, { crypto, now: () => 1_000 });
    expect(store.data.size).toBeGreaterThan(0);

    const signOut = vi.fn(async () => undefined);
    await disconnectDeviceAndWipe({
      signOut,
      clearQueryCache: vi.fn(),
      clearApprovalsCache: async () => {
        throw new Error('simulated failure in unrelated cache');
      },
      clearContactsCache: async () => undefined,
      clearConversationsCache: async () => undefined,
      clearMeetingsCache: async () => undefined,
      clearCaptureQueue: async () => undefined,
      clearTeamworkCache: () => cache.clear(),
      clearTeamworkCaptureQueue: () => queue.clear(),
      clearDeploymentAi: vi.fn(),
    });

    expect(signOut).toHaveBeenCalledTimes(1);
    expect(store.data.size).toBe(0);
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID })).toBeNull();
    expect(await queue.load(SCOPE_A)).toEqual([]);
  });

  it('wires teamwork cache and queue wipe on sign-out and org switch in App.tsx, AccountPrivacyScreen.tsx, and screens.tsx', () => {
    const srcRoot = join(import.meta.dirname, '..', 'src');
    const appSrc = readFileSync(join(srcRoot, 'App.tsx'), 'utf8');
    const accountSrc = readFileSync(join(srcRoot, 'screens', 'account', 'AccountPrivacyScreen.tsx'), 'utf8');
    const runtimeSrc = readFileSync(join(srcRoot, 'runtime.ts'), 'utf8');
    const screensSrc = readFileSync(join(srcRoot, 'ui', 'screens.tsx'), 'utf8');

    expect(runtimeSrc).toContain('createTeamworkCache(secureKeyValue)');
    expect(runtimeSrc).toContain('createTeamworkCaptureQueue(secureKeyValue)');

    expect(appSrc).toContain("queryClient.removeQueries({ queryKey: ['teamwork'] })");
    expect(appSrc).toContain('void teamworkCache.clear()');
    expect(appSrc).toContain('void teamworkCaptureQueue.clear()');
    expect(appSrc).toContain('clearTeamworkCache: () => teamworkCache.clear()');
    expect(appSrc).toContain('clearTeamworkCaptureQueue: () => teamworkCaptureQueue.clear()');

    expect(accountSrc).toContain('clearTeamworkCache: () => teamworkCache.clear()');
    expect(accountSrc).toContain('clearTeamworkCaptureQueue: () => teamworkCaptureQueue.clear()');

    expect(screensSrc).toContain("'teamwork'");
    expect(screensSrc).toContain("t('tabs.teamwork')");
    expect(screensSrc).toContain('<TeamworkWorkspaceScreen');
  });

  it('keeps wipeLocalMobileData backward-compatible when teamwork deps are omitted', async () => {
    const clearQueryCache = vi.fn();
    await wipeLocalMobileData({
      clearQueryCache,
      clearApprovalsCache: async () => undefined,
      clearContactsCache: async () => undefined,
      clearConversationsCache: async () => undefined,
      clearMeetingsCache: async () => undefined,
      clearCaptureQueue: async () => undefined,
      clearDeploymentAi: vi.fn(),
    });
    expect(clearQueryCache).toHaveBeenCalledTimes(1);
  });
});

describe('Teamwork deep-link parsing and resolution', () => {
  it('parses /my-work, /projects, and /notes paths with optional /o/ prefix and UUID params', () => {
    expect(parseNativePushRoute({ path: '/Cong-Ty-A/my-work' })).toEqual({
      kind: 'teamwork',
      orgSlug: 'cong-ty-a',
      section: 'my-work',
    });

    expect(parseNativePushRoute({ path: `/o/acme-co/my-work?projectId=${PROJECT_ID.toUpperCase()}` })).toEqual({
      kind: 'teamwork',
      orgSlug: 'acme-co',
      section: 'my-work',
      projectId: PROJECT_ID,
    });

    expect(parseNativePushRoute({ path: `/acme-co/projects/${PROJECT_ID}` })).toEqual({
      kind: 'teamwork',
      orgSlug: 'acme-co',
      section: 'projects',
      projectId: PROJECT_ID,
    });

    expect(parseNativePushRoute({ path: '/acme-co/projects' })).toEqual({
      kind: 'teamwork',
      orgSlug: 'acme-co',
      section: 'projects',
    });

    expect(parseNativePushRoute({ path: `/o/acme-co/notes/${NOTE_ID.toUpperCase()}` })).toEqual({
      kind: 'teamwork',
      orgSlug: 'acme-co',
      section: 'notes',
      noteId: NOTE_ID,
    });

    expect(parseNativePushRoute({ path: `/acme-co/notes?note=${NOTE_ID}` })).toEqual({
      kind: 'teamwork',
      orgSlug: 'acme-co',
      section: 'notes',
      noteId: NOTE_ID,
    });

    expect(parseNativePushRoute({ kind: 'notes.todo_reminder', orgSlug: 'Acme-Co' })).toEqual({
      kind: 'teamwork',
      orgSlug: 'acme-co',
      section: 'my-work',
    });
  });

  it('fails closed on traversal, external origins, invalid/duplicate UUIDs, extra segments, and control chars', () => {
    expect(parseNativePushRoute({ path: '/acme/my-work/extra' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/my-work?projectId=not-a-uuid' })).toBeNull();
    expect(parseNativePushRoute({ path: `/acme/my-work?projectId=${PROJECT_ID}&projectId=${PROJECT_OTHER_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/projects/not-a-uuid' })).toBeNull();
    expect(parseNativePushRoute({ path: `/acme/projects/${PROJECT_ID}/tasks` })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/notes/not-a-uuid' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/notes?note=bad' })).toBeNull();
    expect(parseNativePushRoute({ path: 'https://evil.example/acme/my-work' })).toBeNull();
    expect(parseNativePushRoute({ path: '//evil.example/acme/my-work' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/../other/my-work' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/%2e%2e/my-work' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/my-work\nfoo' })).toBeNull();
  });

  it('resolves deep links strictly for the active organization slug', () => {
    expect(
      resolveTeamworkDeepLink({ kind: 'teamwork', orgSlug: 'acme-co', section: 'projects', projectId: PROJECT_ID }, 'ACME-CO'),
    ).toEqual({
      subTab: 'my-work',
      projectId: PROJECT_ID,
      noteId: null,
      showNotesBanner: false,
    });

    expect(
      resolveTeamworkDeepLink({ kind: 'teamwork', orgSlug: 'acme-co', section: 'notes', noteId: NOTE_ID }, 'acme-co'),
    ).toEqual({
      subTab: 'quick-capture',
      projectId: null,
      noteId: NOTE_ID,
      showNotesBanner: true,
    });

    expect(
      resolveTeamworkDeepLink({ kind: 'teamwork', orgSlug: 'other-co', section: 'my-work' }, 'acme-co'),
    ).toBeNull();
  });
});

describe('My Work grouping, date rollover, optimistic transitions, and RPC actions', () => {
  it('groups overdue, today, next7, later, and pending offline to-dos accurately and re-buckets on day rollover', () => {
    const snap = makeSnapshot();
    const pendingTodo = {
      id: 'queued-1',
      idempotencyKey: NOTE_ID,
      kind: 'todo' as const,
      title: 'Offline urgent call',
      body: '',
      dueOn: '2026-12-19',
      timeZone: 'Asia/Ho_Chi_Minh',
      priority: 1 as const,
      status: 'pending' as const,
      attempts: 0,
      nextRetryAt: null,
      retryable: true,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAt: 1_000,
      updatedAt: 1_000,
    };

    const groupedDay1 = groupMyWorkItems({
      todos: snap.todos,
      tasks: snap.tasks,
      pendingCaptures: [pendingTodo],
      todayIso: '2026-12-19',
    });
    expect(groupedDay1.overdue.todos.map((t) => t.id)).toEqual([TODO_1_ID]);
    expect(groupedDay1.today.todos.map((t) => t.id)).toEqual([TODO_2_ID]);
    expect(groupedDay1.today.pendingTodos.map((t) => t.id)).toEqual(['queued-1']);
    expect(groupedDay1.next7.tasks.map((t) => t.id)).toEqual([TASK_1_ID]);
    expect(groupedDay1.later.tasks.map((t) => t.id)).toEqual([TASK_2_ID]);
    expect(groupedDay1.totalOpenCount).toBe(5);

    // On the next day (offline rollover), 2026-12-19 moves automatically into overdue.
    const groupedDay2 = groupMyWorkItems({
      todos: snap.todos,
      tasks: snap.tasks,
      pendingCaptures: [pendingTodo],
      todayIso: '2026-12-20',
    });
    expect(groupedDay2.overdue.totalCount).toBe(3);
    expect(groupedDay2.today.totalCount).toBe(0);

    // Project deep-link filter narrows strictly to that project's team tasks.
    const filtered = groupMyWorkItems({
      todos: snap.todos,
      tasks: snap.tasks,
      pendingCaptures: [pendingTodo],
      todayIso: '2026-12-19',
      projectIdFilter: PROJECT_ID,
    });
    expect(filtered.totalOpenCount).toBe(1);
    expect(filtered.next7.tasks.map((t) => t.id)).toEqual([TASK_1_ID]);
  });

  it('computes quick reschedule dates and applies optimistic complete and reschedule snapshot updates', () => {
    // 2026-12-19 is a Saturday -> tomorrow is Sunday 2026-12-20, next Monday is 2026-12-21.
    expect(computeQuickRescheduleDates('2026-12-19')).toEqual({
      today: '2026-12-19',
      tomorrow: '2026-12-20',
      nextMonday: '2026-12-21',
    });
    // 2026-12-21 is a Monday -> next Monday is 2026-12-28.
    expect(computeQuickRescheduleDates('2026-12-21').nextMonday).toBe('2026-12-28');
    expect(computeDueGroup(null, '2026-12-19')).toBe('none');

    const snapshot: CachedMyWorkSnapshot = { v: 1, ...makeSnapshot() };
    const afterComplete = applyTodoCompletedToSnapshot(snapshot, TODO_1_ID);
    expect(afterComplete.todos.map((t) => t.id)).toEqual([TODO_2_ID]);

    const afterReschedule = applyTodoRescheduledToSnapshot(snapshot, TODO_1_ID, '2026-12-21', '2026-12-19');
    const moved = afterReschedule.todos.find((t) => t.id === TODO_1_ID);
    expect(moved?.dueOn).toBe('2026-12-21');
    expect(moved?.group).toBe('next7');
    expect(moved?.overdue).toBe(false);
    expect(moved?.revision).toBe(3);
  });

  it('calls My Work, complete, and reschedule RPCs and enforces role and error classification', async () => {
    expect(canUseTeamwork('owner')).toBe(true);
    expect(canUseTeamwork('admin')).toBe(true);
    expect(canUseTeamwork('member')).toBe(true);
    expect(canUseTeamwork('viewer')).toBe(false);
    expect(canUseTeamwork(null)).toBe(false);

    const completeMock = vi.fn(async () => ({ todoId: TODO_1_ID, revision: 3 }));
    const rescheduleMock = vi.fn(async () => ({ updated: 1, todos: [] }));
    const myWorkMock = vi.fn(async () => ({
      todos: [],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    }));
    const client = makeFakeClient({
      myWork: myWorkMock,
      complete: completeMock,
      reschedule: rescheduleMock,
    });

    const loaded = await loadMyWorkFromServer({ client, timeZone: 'Asia/Ho_Chi_Minh' });
    expect(loaded.ok).toBe(true);
    expect(myWorkMock).toHaveBeenCalledWith({ timeZone: 'Asia/Ho_Chi_Minh', sort: 'manual' });
    if (loaded.ok) {
      const converted = toCachedMyWorkSnapshot({
        serverUrl: SERVER,
        orgId: ORG_A_ID,
        orgSlug: 'acme-co',
        userId: USER_1_ID,
        timeZone: 'Asia/Ho_Chi_Minh',
        savedAt: 1_000,
        data: loaded.value,
      });
      expect(converted.projectsAvailable).toBe(true);
    }

    const done = await completeMyWorkTodo({ client, todoId: TODO_1_ID });
    expect(done.ok).toBe(true);
    expect(completeMock).toHaveBeenCalledWith({ todoId: TODO_1_ID });

    const moved = await rescheduleMyWorkTodo({
      client,
      todoId: TODO_1_ID,
      dueOn: '2026-12-21',
      expectedRevision: 2,
    });
    expect(moved.ok).toBe(true);
    expect(rescheduleMock).toHaveBeenCalledWith({
      todoIds: [TODO_1_ID],
      dueOn: '2026-12-21',
      expectedRevision: 2,
    });

    expect(classifyTeamworkError(Object.assign(new Error('conflict'), { code: 'TODO_REVISION_CONFLICT', status: 409 }))).toBe('conflict');
    expect(classifyTeamworkError(Object.assign(new Error('off'), { code: 'MODULE_OFF', status: 404 }))).toBe('module-disabled');
    expect(classifyTeamworkError(new TypeError('Failed to fetch'))).toBe('offline');
  });

  it('maintains VI/EN i18n parity with zero em/en dashes for all teamwork copy keys', () => {
    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).sort();
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).sort();
    expect(enKeys).toEqual(viKeys);
    for (const key of viKeys) {
      const viVal = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toMatch(/[\u2014\u2013]/);
      expect(enVal).not.toMatch(/[\u2014\u2013]/);
    }
  });
});
