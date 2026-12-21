// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 34C Slice 1 (#10618): Mobile Active Projects Pulse sub-tab,
// encrypted SecureStore cache (LRU bounds, scoping, epoch fencing), 1-tap task toggle
// with optimistic rollback & single-flight lock, quick comments, deep links, wipe wiring,
// and strict VI/EN i18n + mobile hygiene checks.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import { parseNativePushRoute } from '../src/push/deep-link.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import { resolveTeamworkDeepLink } from '../src/screens/teamwork/model.ts';
import {
  MAX_CACHED_BOARDS,
  MAX_CACHED_BOARD_TASKS,
  MAX_CACHED_PROJECTS,
  MAX_PROJECTS_CACHE_CHUNK_BYTES,
  createTeamworkProjectsCache,
  type CachedProjectBoardSnapshot,
  type CachedProjectPulseItem,
  type CachedTaskStatus,
  type CachedTeamworkProjectsSnapshot,
} from '../src/screens/teamwork/projects-cache.ts';
import {
  MAX_PROJECT_TASK_COMMENT_LEN,
  PROJECTS_PULSE_LIST_LIMIT,
  applyTaskCommentCountIncrement,
  applyTaskStatusPatchToSnapshot,
  commentOnProjectTaskOnServer,
  computeProjectProgressPct,
  computeToggleTaskStatus,
  countBoardTasksByFilter,
  createTaskActionLock,
  filterBoardTasks,
  loadActiveProjectsPulseFromServer,
  loadProjectBoardFromServer,
  loadProjectTaskCommentsFromServer,
  mergeBoardIntoSnapshot,
  projectCostAlertLabelKey,
  projectHealthLabelKey,
  projectStatusLabelKey,
  resolveSeatAssigneeName,
  setProjectTaskStatusOnServer,
  taskStatusLabelKey,
  toCachedProjectBoardSnapshot,
  toCachedProjectsListSnapshot,
  validateProjectTaskComment,
  type ProjectBoardApiResult,
  type ProjectsListApiResult,
  type ProjectsPulseClient,
} from '../src/screens/teamwork/projects-model.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const PROJECT_2_ID = '01950000-0000-7000-8000-000000000502';
const SEAT_1_ID = '01950000-0000-7000-8000-000000000601';
const TASK_1_ID = '01950000-0000-7000-8000-000000000801';
const TASK_2_ID = '01950000-0000-7000-8000-000000000802';
const COMMENT_1_ID = '01950000-0000-7000-8000-000000000901';
const COMMENT_2_ID = '01950000-0000-7000-8000-000000000902';

const encoder = new TextEncoder();

function makeProjectItem(
  index: number,
  overrides: Partial<CachedProjectPulseItem> = {},
): CachedProjectPulseItem {
  const hex = index.toString(16).padStart(4, '0');
  return {
    id: `01950000-0000-7000-8000-00000001${hex}`,
    name: `Dự án triển khai khách hàng số ${index}`,
    status: index % 2 === 0 ? 'on_hold' : 'active',
    healthStatus: index % 3 === 0 ? 'at_risk' : 'on_track',
    openTaskCount: 4,
    doneTaskCount: 6,
    targetOn: '2026-12-31',
    ownerName: 'Minh Tran',
    canManage: true,
    costAlertTier: 'warning_80',
    updatedAt: '2026-12-20T01:00:00.000Z',
    ...overrides,
  };
}

function makeBoardSnapshot(
  projectId: string,
  savedAt: number,
  overrides: Partial<CachedProjectBoardSnapshot> = {},
): CachedProjectBoardSnapshot {
  return {
    projectId,
    projectName: 'Q4 Retail Rollout',
    status: 'active',
    healthStatus: 'on_track',
    targetOn: '2026-12-31',
    ownerName: 'Minh Tran',
    canManage: true,
    canWrite: true,
    costAlertTier: 'warning_80',
    savedAt,
    tasks: [
      {
        id: TASK_1_ID,
        taskKey: 'Q4-1',
        title: 'Confirm storefront delivery',
        status: 'in_progress',
        due: '2026-12-22',
        assigneeName: 'An Nguyen',
        commentCount: 1,
        stepsDone: 1,
        stepsTotal: 2,
        tainted: false,
      },
      {
        id: TASK_2_ID,
        taskKey: 'Q4-2',
        title: 'Finalize packing checklist',
        status: 'done',
        due: null,
        assigneeName: null,
        commentCount: 0,
        stepsDone: 0,
        stepsTotal: 0,
        tainted: false,
      },
    ],
    totalVisible: 2,
    truncated: false,
    ...overrides,
  };
}

function makeProjectsSnapshot(
  overrides: Partial<Omit<CachedTeamworkProjectsSnapshot, 'v'>> = {},
): Omit<CachedTeamworkProjectsSnapshot, 'v'> {
  return {
    serverUrl: SERVER,
    orgId: ORG_A_ID,
    orgSlug: 'acme-co',
    userId: USER_1_ID,
    savedAt: 1_760_000_000_000,
    canWrite: true,
    truncated: false,
    projects: [
      makeProjectItem(1, { id: PROJECT_1_ID, name: 'Q4 Retail Rollout', openTaskCount: 1, doneTaskCount: 1 }),
      makeProjectItem(2, { id: PROJECT_2_ID, name: 'Warehouse Setup', canManage: false, costAlertTier: 'over_100' }),
    ],
    boards: [makeBoardSnapshot(PROJECT_1_ID, 1_760_000_000_000)],
    ...overrides,
  };
}

function makeFakeClient(overrides?: {
  list?: ProjectsPulseClient['projects']['list'];
  board?: ProjectsPulseClient['projects']['board'];
  get?: ProjectsPulseClient['tasks']['get'];
  setStatus?: ProjectsPulseClient['tasks']['setStatus'];
  comment?: ProjectsPulseClient['tasks']['comment'];
}): ProjectsPulseClient {
  const defaultList: ProjectsListApiResult = {
    projects: [
      {
        id: PROJECT_1_ID,
        name: 'Q4 Retail Rollout',
        description: null,
        ownerUserId: USER_1_ID,
        ownerName: 'Minh Tran',
        status: 'active',
        visibility: 'org',
        costAlertTier: 'warning_80',
        targetOn: '2026-12-31',
        healthStatus: 'at_risk',
        memberCount: 3,
        openTaskCount: 3,
        doneTaskCount: 7,
        canManage: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
    canWrite: true,
    truncated: false,
  };
  const defaultBoard: ProjectBoardApiResult = {
    project: {
      id: PROJECT_1_ID,
      name: 'Q4 Retail Rollout',
      description: null,
      ownerUserId: USER_1_ID,
      ownerName: 'Minh Tran',
      status: 'active',
      visibility: 'org',
      costAlertTier: 'over_100',
      targetOn: '2026-12-31',
      healthStatus: 'off_track',
      canManage: false,
      canWrite: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
    members: [],
    seats: [
      {
        id: SEAT_1_ID,
        title: 'Ops Lead',
        status: 'active',
        onProject: true,
        holder: {
          type: 'user',
          userId: USER_1_ID,
          displayName: 'An Nguyen',
          email: 'an@example.com',
        },
      },
    ],
    isTeamOrg: true,
    viewerHasSeat: true,
    tasks: [
      {
        id: TASK_1_ID,
        title: 'Confirm storefront delivery',
        description: null,
        status: 'in_progress',
        assigneePositionId: SEAT_1_ID,
        due: '2026-12-22',
        checklist: [
          { text: 'Call carrier', done: true },
          { text: 'Sign manifest', done: false },
        ],
        tainted: false,
        checkedOut: false,
        commentCount: 2,
        createdAt: '2026-12-10T00:00:00.000Z',
        addedAt: '2026-12-10T00:00:00.000Z',
        taskKey: 'Q4-1',
      },
    ],
    totalVisible: 1,
    hiddenByEntityCount: 0,
    truncated: false,
  };

  return {
    projects: {
      list: overrides?.list ?? vi.fn(async () => defaultList),
      board: overrides?.board ?? vi.fn(async () => defaultBoard),
    },
    tasks: {
      get:
        overrides?.get ??
        vi.fn(async () => ({
          task: {
            id: TASK_1_ID,
            title: 'Confirm storefront delivery',
            kind: 'general',
            status: 'in_progress' as const,
            assigneePositionId: SEAT_1_ID,
            parentTaskId: null,
            source: 'web',
            sourceRef: null,
            requestDepth: 0,
            tainted: false,
            createdByType: 'user',
            due: '2026-12-22',
            checklist: [],
            createdAt: '2026-12-10T00:00:00.000Z',
            description: null,
            fence: 'f1',
            checkedOut: false,
          },
          comments: [
            {
              id: COMMENT_1_ID,
              body: 'Older comment',
              authorType: 'user',
              authorId: USER_1_ID,
              tainted: false,
              createdAt: '2026-12-19T08:00:00.000Z',
            },
            {
              id: COMMENT_2_ID,
              body: 'Newest update',
              authorType: 'user',
              authorId: USER_1_ID,
              tainted: false,
              createdAt: '2026-12-20T09:00:00.000Z',
            },
          ],
          proposal: null,
        })),
      setStatus:
        overrides?.setStatus ??
        vi.fn(
          async (input: { id: string; status: CachedTaskStatus; idempotencyKey: string }) => ({
            taskId: input.id,
            status: input.status,
          }),
        ),
      comment:
        overrides?.comment ??
        vi.fn(async () => ({ commentId: COMMENT_2_ID })),
    },
  };
}

describe('encrypted Teamwork projects pulse cache (scoping, epoch fencing, chunking, LRU)', () => {
  it('enforces strict (serverUrl, orgId, userId) scoping, verified slug hydration, and strips manager-only costAlertTier when canManage is false', async () => {
    const store = memoryStore();
    const cache = createTeamworkProjectsCache(store);

    expect(await cache.save(makeProjectsSnapshot())).toBe(true);

    // Verify every SecureStore chunk stays within MAX_PROJECTS_CACHE_CHUNK_BYTES UTF-8 bytes.
    for (const [key, value] of store.data.entries()) {
      if (key.startsWith('ludy.teamwork.projects.v1.')) {
        expect(encoder.encode(value).length, key).toBeLessThanOrEqual(MAX_PROJECTS_CACHE_CHUNK_BYTES);
      }
    }

    const hit = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(hit).not.toBeNull();
    expect(hit?.projects).toHaveLength(2);
    expect(hit?.projects[0]?.costAlertTier).toBe('warning_80');
    // Non-manageable project never retains costAlertTier.
    expect(hit?.projects[1]?.canManage).toBe(false);
    expect(hit?.projects[1]?.costAlertTier).toBe('none');

    // Cross-tenant and cross-user isolation must fail closed.
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID })).toBeNull();
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID })).toBeNull();
    expect(
      await cache.load({ serverUrl: 'https://other.example.test', orgId: ORG_A_ID, userId: USER_1_ID }),
    ).toBeNull();

    // Verified slug offline hydration works only for exact (serverUrl, orgSlug, userId).
    const offline = await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_1_ID);
    expect(offline?.orgId).toBe(ORG_A_ID);
    expect(await cache.loadByVerifiedSlug(SERVER, 'other-co', USER_1_ID)).toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_2_ID)).toBeNull();
  });

  it('enforces bounded LRU retention (max 40 projects, max 60 tasks/board, max 5 cached boards)', async () => {
    const store = memoryStore();
    const cache = createTeamworkProjectsCache(store);

    const manyProjects = Array.from({ length: 48 }, (_, i) => makeProjectItem(i + 1));
    const manyTasks = Array.from({ length: 75 }, (_, i) => ({
      id: `01950000-0000-7000-8000-00000002${i.toString(16).padStart(4, '0')}`,
      taskKey: `P-${i + 1}`,
      title: `Task item ${i + 1}`,
      status: 'todo' as const,
      due: null,
      assigneeName: null,
      commentCount: 0,
      stepsDone: 0,
      stepsTotal: 0,
      tainted: false,
    }));

    expect(
      await cache.save(
        makeProjectsSnapshot({
          projects: manyProjects,
          boards: [makeBoardSnapshot(PROJECT_1_ID, 1_000, { tasks: manyTasks })],
        }),
      ),
    ).toBe(true);

    const loaded = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(loaded?.projects).toHaveLength(MAX_CACHED_PROJECTS);
    expect(loaded?.truncated).toBe(true);
    expect(loaded?.boards[0]?.tasks).toHaveLength(MAX_CACHED_BOARD_TASKS);
    expect(loaded?.boards[0]?.truncated).toBe(true);

    // Save 6 distinct boards sequentially: LRU must retain strictly the 5 most recently saved.
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'acme-co', userId: USER_1_ID };
    const boardIds: string[] = [];
    for (let i = 1; i <= MAX_CACHED_BOARDS + 1; i += 1) {
      const pid = `01950000-0000-7000-8000-00000003${i.toString(16).padStart(4, '0')}`;
      boardIds.push(pid);
      const saved = await cache.saveBoard(scope, makeBoardSnapshot(pid, 10_000 + i));
      expect(saved).not.toBeNull();
    }

    const afterLru = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(afterLru?.boards).toHaveLength(MAX_CACHED_BOARDS);
    expect(afterLru?.boards.map((b) => b.projectId)).toEqual(boardIds.slice(1).reverse());
    expect(afterLru?.boards.some((b) => b.projectId === boardIds[0])).toBe(false);

    // saveProjectsList preserves existing on-disk boards atomically without clobbering concurrent board saves.
    const { boards: _omitBoards, ...listOnly } = makeProjectsSnapshot({ savedAt: 20_000 });
    const afterListSave = await cache.saveProjectsList(listOnly);
    expect(afterListSave?.boards).toHaveLength(MAX_CACHED_BOARDS);
    expect(afterListSave?.boards.map((b) => b.projectId)).toEqual(boardIds.slice(1).reverse());

    // removeBoard removes only the revoked/deleted board from SecureStore while preserving other boards & projects.
    const revokedId = boardIds[boardIds.length - 1];
    expect(revokedId).toBeDefined();
    if (!revokedId) return;
    await cache.removeBoard({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID }, revokedId);
    const afterRemove = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(afterRemove?.boards.some((b) => b.projectId === revokedId)).toBe(false);
    expect(afterRemove?.boards).toHaveLength(MAX_CACHED_BOARDS - 1);
    expect(afterRemove?.projects.length).toBeGreaterThan(0);
  });

  it('rejects stale-epoch writes and wipes all chunk/meta keys on clear() and clearScope()', async () => {
    const store = memoryStore();
    const cache = createTeamworkProjectsCache(store);

    const beforeClear = cache.epoch();
    expect(await cache.save(makeProjectsSnapshot())).toBe(true);
    expect(store.data.size).toBeGreaterThan(0);

    await cache.clear();
    expect(store.data.size).toBe(0);
    expect(cache.epoch()).toBeGreaterThan(beforeClear);

    // Stale in-flight write is discarded.
    expect(await cache.save(makeProjectsSnapshot(), { expectedEpoch: beforeClear })).toBe(false);
    expect(store.data.size).toBe(0);

    // Fresh write succeeds and clearScope only wipes matching scope.
    const freshEpoch = cache.epoch();
    expect(await cache.save(makeProjectsSnapshot(), { expectedEpoch: freshEpoch })).toBe(true);
    await cache.clearScope({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID });
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID })).not.toBeNull();
    await cache.clearScope({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID })).toBeNull();
    expect(store.data.size).toBe(0);
  });
});

describe('Projects Pulse domain logic, optimistic rollback, single-flight lock, and comment validation', () => {
  it('computes integer progress, 1-tap toggle transitions, task filters, and seat assignee labels', () => {
    expect(computeProjectProgressPct(0, 0)).toBe(0);
    expect(computeProjectProgressPct(3, 7)).toBe(70);
    expect(computeProjectProgressPct(1, 2)).toBe(67);
    expect(computeProjectProgressPct(-5, 3)).toBe(100);

    expect(computeToggleTaskStatus('todo')).toBe('done');
    expect(computeToggleTaskStatus('in_progress')).toBe('done');
    expect(computeToggleTaskStatus('waiting')).toBe('done');
    expect(computeToggleTaskStatus('in_review')).toBe('done');
    expect(computeToggleTaskStatus('done')).toBe('in_progress');

    const board = makeBoardSnapshot(PROJECT_1_ID, 1_000);
    expect(countBoardTasksByFilter(board.tasks)).toEqual({ all: 2, open: 1, done: 1 });
    expect(filterBoardTasks(board.tasks, 'all')).toHaveLength(2);
    expect(filterBoardTasks(board.tasks, 'open').map((t) => t.id)).toEqual([TASK_1_ID]);
    expect(filterBoardTasks(board.tasks, 'done').map((t) => t.id)).toEqual([TASK_2_ID]);

    expect(
      resolveSeatAssigneeName(
        [
          {
            id: SEAT_1_ID,
            title: 'Ops Lead',
            status: 'active',
            onProject: true,
            holder: { type: 'user', userId: USER_1_ID, displayName: 'An Nguyen', email: 'an@example.com' },
          },
        ],
        SEAT_1_ID,
      ),
    ).toBe('An Nguyen');
    expect(
      resolveSeatAssigneeName(
        [
          {
            id: SEAT_1_ID,
            title: 'Ops Lead',
            status: 'paused',
            onProject: true,
            holder: null,
          },
        ],
        SEAT_1_ID,
      ),
    ).toBe('Ops Lead');
    expect(resolveSeatAssigneeName([], SEAT_1_ID)).toBeNull();

    expect(projectStatusLabelKey('active')).toBe('teamwork.projects.status.active');
    expect(projectHealthLabelKey('at_risk')).toBe('teamwork.projects.health.atRisk');
    expect(projectCostAlertLabelKey('warning_80')).toBe('teamwork.projects.costAlert.warning80');
    expect(projectCostAlertLabelKey('none')).toBeNull();
    expect(taskStatusLabelKey('in_review')).toBe('teamwork.projects.taskStatus.inReview');
  });

  it('applies optimistic task status toggle, updates project counts, rolls back cleanly, and increments comment count', () => {
    const initial: CachedTeamworkProjectsSnapshot = { v: 1, ...makeProjectsSnapshot() };

    // Toggle TASK_1 from in_progress -> done
    const patched = applyTaskStatusPatchToSnapshot(initial, PROJECT_1_ID, TASK_1_ID, 'done');
    expect(patched.previousStatus).toBe('in_progress');
    expect(patched.snapshot.boards[0]?.tasks[0]?.status).toBe('done');
    expect(patched.snapshot.projects[0]?.openTaskCount).toBe(0);
    expect(patched.snapshot.projects[0]?.doneTaskCount).toBe(2);

    // Rollback to previousStatus restores exact counts and task state
    expect(patched.previousStatus).not.toBeNull();
    if (!patched.previousStatus) return;
    const rolledBack = applyTaskStatusPatchToSnapshot(
      patched.snapshot,
      PROJECT_1_ID,
      TASK_1_ID,
      patched.previousStatus,
    );
    expect(rolledBack.snapshot.boards[0]?.tasks[0]?.status).toBe('in_progress');
    expect(rolledBack.snapshot.projects[0]?.openTaskCount).toBe(1);
    expect(rolledBack.snapshot.projects[0]?.doneTaskCount).toBe(1);

    // Comment count increment
    const commented = applyTaskCommentCountIncrement(initial, PROJECT_1_ID, TASK_1_ID);
    expect(commented.boards[0]?.tasks[0]?.commentCount).toBe(2);
  });

  it('enforces single-flight lock per taskId and validates quick comments cleanly', () => {
    const lock = createTaskActionLock();
    expect(lock.tryAcquire(TASK_1_ID)).toBe(true);
    expect(lock.tryAcquire(TASK_1_ID)).toBe(false);
    expect(lock.isLocked(TASK_1_ID)).toBe(true);
    // Different taskId can run concurrently.
    expect(lock.tryAcquire(TASK_2_ID)).toBe(true);
    lock.release(TASK_1_ID);
    expect(lock.isLocked(TASK_1_ID)).toBe(false);
    expect(lock.tryAcquire(TASK_1_ID)).toBe(true);

    expect(validateProjectTaskComment('   \n\t  ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateProjectTaskComment('a'.repeat(MAX_PROJECT_TASK_COMMENT_LEN + 1))).toEqual({
      ok: false,
      reason: 'too_long',
      max: MAX_PROJECT_TASK_COMMENT_LEN,
    });
    expect(validateProjectTaskComment('bad\u0007bell')).toEqual({
      ok: false,
      reason: 'control_chars',
    });
    expect(validateProjectTaskComment('  Line 1\r\nLine 2\tOK  ')).toEqual({
      ok: true,
      body: 'Line 1\nLine 2\tOK',
    });
  });
});

describe('Projects Pulse RPC wrappers, role gating, error classification, and deep links', () => {
  it('blocks viewers before making any RPC calls and calls projects/tasks endpoints with idempotency keys', async () => {
    const listMock = vi.fn();
    const boardMock = vi.fn();
    const setStatusMock = vi.fn();
    const commentMock = vi.fn();
    const getMock = vi.fn();
    const viewerClient = makeFakeClient({
      list: listMock,
      board: boardMock,
      setStatus: setStatusMock,
      comment: commentMock,
      get: getMock,
    });
    const crypto = counterCrypto();

    expect(await loadActiveProjectsPulseFromServer({ client: viewerClient, role: 'viewer' })).toMatchObject({
      ok: false,
      kind: 'forbidden',
    });
    expect(
      await loadProjectBoardFromServer({ client: viewerClient, role: 'viewer', projectId: PROJECT_1_ID }),
    ).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(
      await setProjectTaskStatusOnServer({
        client: viewerClient,
        role: 'viewer',
        taskId: TASK_1_ID,
        status: 'done',
        crypto,
      }),
    ).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(
      await commentOnProjectTaskOnServer({
        client: viewerClient,
        role: 'viewer',
        taskId: TASK_1_ID,
        body: 'Hello',
        crypto,
      }),
    ).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(
      await loadProjectTaskCommentsFromServer({ client: viewerClient, role: 'viewer', taskId: TASK_1_ID }),
    ).toMatchObject({ ok: false, kind: 'forbidden' });

    expect(listMock).not.toHaveBeenCalled();
    expect(boardMock).not.toHaveBeenCalled();
    expect(setStatusMock).not.toHaveBeenCalled();
    expect(commentMock).not.toHaveBeenCalled();
    expect(getMock).not.toHaveBeenCalled();

    // Live member calls succeed with exact parameters and RFC 4122 v4 idempotency keys.
    const liveClient = makeFakeClient();
    const listRes = await loadActiveProjectsPulseFromServer({ client: liveClient, role: 'owner' });
    expect(listRes.ok).toBe(true);
    expect(liveClient.projects.list).toHaveBeenCalledWith({
      status: ['active', 'on_hold'],
      limit: PROJECTS_PULSE_LIST_LIMIT,
    });

    const boardRes = await loadProjectBoardFromServer({
      client: liveClient,
      role: 'member',
      projectId: PROJECT_1_ID,
    });
    expect(boardRes.ok).toBe(true);
    if (listRes.ok && boardRes.ok) {
      const listSnap = toCachedProjectsListSnapshot({
        serverUrl: SERVER,
        orgId: ORG_A_ID,
        orgSlug: 'acme-co',
        userId: USER_1_ID,
        savedAt: 1_000,
        data: listRes.value,
      });
      const boardSnap = toCachedProjectBoardSnapshot(boardRes.value, 2_000);
      // Board has canManage: false so costAlertTier is redacted to 'none'.
      expect(boardSnap.costAlertTier).toBe('none');
      expect(boardSnap.tasks[0]?.assigneeName).toBe('An Nguyen');
      const merged = mergeBoardIntoSnapshot(
        { v: 1, ...listSnap },
        { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'acme-co', userId: USER_1_ID },
        boardSnap,
      );
      expect(merged.boards).toHaveLength(1);
      expect(merged.projects[0]?.openTaskCount).toBe(1);
      expect(merged.projects[0]?.doneTaskCount).toBe(0);
    }

    const toggleRes = await setProjectTaskStatusOnServer({
      client: liveClient,
      role: 'member',
      taskId: TASK_1_ID,
      status: 'done',
      crypto,
    });
    expect(toggleRes.ok).toBe(true);
    expect(liveClient.tasks.setStatus).toHaveBeenCalledWith({
      id: TASK_1_ID,
      status: 'done',
      idempotencyKey: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
    });

    const commentRes = await commentOnProjectTaskOnServer({
      client: liveClient,
      role: 'member',
      taskId: TASK_1_ID,
      body: '  Delivered on time  ',
      crypto,
    });
    expect(commentRes.ok).toBe(true);
    expect(liveClient.tasks.comment).toHaveBeenCalledWith({
      id: TASK_1_ID,
      body: 'Delivered on time',
      idempotencyKey: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
    });

    const commentsRes = await loadProjectTaskCommentsFromServer({
      client: liveClient,
      role: 'member',
      taskId: TASK_1_ID,
    });
    expect(commentsRes.ok).toBe(true);
    if (commentsRes.ok) {
      // Sorted newest first
      expect(commentsRes.value.map((c) => c.id)).toEqual([COMMENT_2_ID, COMMENT_1_ID]);
    }
  });

  it('classifies MODULE_OFF, auth/mfa, not-found, and offline errors cleanly', async () => {
    const onKernelError = vi.fn();
    const disabledClient = makeFakeClient({
      list: vi.fn(async () => {
        throw Object.assign(new Error('off'), { status: 404, data: { code: 'MODULE_OFF' } });
      }),
    });
    expect(
      await loadActiveProjectsPulseFromServer({ client: disabledClient, role: 'owner' }),
    ).toMatchObject({ ok: false, kind: 'module-disabled' });

    const notFoundBoardClient = makeFakeClient({
      board: vi.fn(async () => {
        throw Object.assign(new Error('missing'), { status: 404, data: { code: 'PROJECT_NOT_FOUND' } });
      }),
    });
    expect(
      await loadProjectBoardFromServer({
        client: notFoundBoardClient,
        role: 'owner',
        projectId: PROJECT_1_ID,
      }),
    ).toMatchObject({ ok: false, kind: 'not-found' });

    const unauthClient = makeFakeClient({
      list: vi.fn(async () => {
        throw Object.assign(new Error('unauth'), { status: 401, data: { code: 'UNAUTHENTICATED' } });
      }),
    });
    expect(
      await loadActiveProjectsPulseFromServer({
        client: unauthClient,
        role: 'owner',
        onKernelError,
      }),
    ).toMatchObject({ ok: false, kind: 'auth' });
    expect(onKernelError).toHaveBeenCalledTimes(1);

    const offlineClient = makeFakeClient({
      setStatus: vi.fn(async () => {
        throw new TypeError('Network request failed');
      }),
    });
    expect(
      await setProjectTaskStatusOnServer({
        client: offlineClient,
        role: 'owner',
        taskId: TASK_1_ID,
        status: 'done',
        crypto: counterCrypto(),
      }),
    ).toMatchObject({ ok: false, kind: 'offline' });
  });

  it('routes /{slug}/projects and /{slug}/projects/{projectId} deep links directly to the projects sub-tab', () => {
    const listRoute = parseNativePushRoute({ path: '/acme-co/projects' });
    expect(listRoute).toEqual({ kind: 'teamwork', orgSlug: 'acme-co', section: 'projects' });
    expect(resolveTeamworkDeepLink(listRoute?.kind === 'teamwork' ? listRoute : null, 'acme-co')).toEqual({
      subTab: 'projects',
      projectId: null,
      noteId: null,
      showNotesBanner: false,
    });

    const detailRoute = parseNativePushRoute({ path: `/acme-co/projects/${PROJECT_1_ID}` });
    expect(detailRoute).toEqual({
      kind: 'teamwork',
      orgSlug: 'acme-co',
      section: 'projects',
      projectId: PROJECT_1_ID,
    });
    expect(
      resolveTeamworkDeepLink(detailRoute?.kind === 'teamwork' ? detailRoute : null, 'ACME-CO'),
    ).toEqual({
      subTab: 'projects',
      projectId: PROJECT_1_ID,
      noteId: null,
      showNotesBanner: false,
    });

    expect(
      resolveTeamworkDeepLink(detailRoute?.kind === 'teamwork' ? detailRoute : null, 'other-co'),
    ).toBeNull();
  });
});

describe('Wipe wiring, hygiene invariants, Slice 3 slot, and VI/EN i18n parity (#10618)', () => {
  it('wipes teamworkProjectsCache in wipeLocalMobileData and disconnectDeviceAndWipe', async () => {
    const clearTeamworkProjectsCache = vi.fn(async () => undefined);
    const deps = {
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkCache: vi.fn(async () => undefined),
      clearTeamworkBriefCache: vi.fn(async () => undefined),
      clearTeamworkProjectsCache,
      clearTeamworkCaptureQueue: vi.fn(async () => undefined),
      clearDeploymentAi: vi.fn(),
    };
    await wipeLocalMobileData(deps);
    expect(clearTeamworkProjectsCache).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({
      ...deps,
      signOut: vi.fn(async () => undefined),
    });
    expect(clearTeamworkProjectsCache).toHaveBeenCalledTimes(2);
  });

  it('wires teamworkProjectsCache into runtime.ts, App.tsx (org switch & sign-out), AccountPrivacyScreen.tsx, and TeamworkWorkspaceScreen.tsx', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const runtimeSource = readFileSync(join(root, 'runtime.ts'), 'utf8');
    const appSource = readFileSync(join(root, 'App.tsx'), 'utf8');
    const privacySource = readFileSync(join(root, 'screens', 'account', 'AccountPrivacyScreen.tsx'), 'utf8');
    const workspaceSource = readFileSync(
      join(root, 'screens', 'teamwork', 'TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const pulseViewSource = readFileSync(
      join(root, 'screens', 'teamwork', 'ProjectsPulseView.tsx'),
      'utf8',
    );
    const cacheSource = readFileSync(
      join(root, 'screens', 'teamwork', 'projects-cache.ts'),
      'utf8',
    );
    const modelSource = readFileSync(
      join(root, 'screens', 'teamwork', 'projects-model.ts'),
      'utf8',
    );

    expect(runtimeSource).toContain('createTeamworkProjectsCache(secureKeyValue)');
    expect(appSource).toContain('void teamworkProjectsCache.clear()');
    expect(appSource).toContain('clearTeamworkProjectsCache: () => teamworkProjectsCache.clear()');
    expect(privacySource).toContain('clearTeamworkProjectsCache: () => teamworkProjectsCache.clear()');
    expect(workspaceSource).toContain('renderProjectCatchupSlot');
    expect(pulseViewSource).toContain('renderProjectCatchupSlot');
    expect(pulseViewSource).toContain('minHeight: 48');

    for (const src of [pulseViewSource, cacheSource, modelSource]) {
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/AsyncStorage|async-storage|MMKV|WebView|Linking\.openURL/);
      expect(src).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(src).not.toMatch(/[\u2014\u2013]/);
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });

  it('maintains strict VI/EN i18n parity with zero em/en dashes, zero literal coworker names, and no English "My ..." in new projects keys', () => {
    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter(
      (k) => k === 'teamwork.tabs.projects' || k.startsWith('teamwork.projects.'),
    );
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).filter(
      (k) => k === 'teamwork.tabs.projects' || k.startsWith('teamwork.projects.'),
    );
    expect(viKeys.length).toBeGreaterThanOrEqual(40);
    expect(enKeys).toEqual(viKeys);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
    for (const key of viKeys) {
      const viText = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enText = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viText.trim().length, `empty vi ${key}`).toBeGreaterThan(0);
      expect(enText.trim().length, `empty en ${key}`).toBeGreaterThan(0);
      expect(placeholders(viText), `placeholders ${key}`).toEqual(placeholders(enText));
      expect(viText, `em/en dash vi ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enText, `em/en dash en ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viText, `coworker name vi ${key}`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(enText, `coworker name en ${key}`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(enText, `English My ... ${key}`).not.toMatch(/\bMy\s+/);
    }
  });
});
