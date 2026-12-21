// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 35C Slice 1 (#10804): Mobile Task Execution Detail Sheet & Field Photo Capture Offline Queue.
// Covers projectTaskId caching & fallback, checklist 1-tap toggle/add/max-50, HTTP 409 conflict handling,
// due-date chips & strict YYYY-MM-DD validation, offline fallback, attachment delete, field photo validation
// (JPEG/PNG/WebP/PDF, <= 25 MiB, safe local URI), Keychain-safe chunked SecureStore queue (<= 1600 B, max 20),
// (serverUrl, orgId, userId) tenant isolation, epoch fencing, cold-start recovery, SHA-256 duplicate reconciliation,
// single-flight drain lock, exponential backoff (max 5 retries), org-switch/sign-out wipes, renderHeaderActionSlot,
// hygiene guardrails, and strict VI/EN i18n parity.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  MAX_QUEUED_TASK_PHOTOS,
  MAX_TASK_PHOTO_AUTO_RETRIES,
  MAX_TASK_PHOTO_CHUNK_BYTES,
  MAX_TASK_PHOTO_UPLOAD_BYTES,
  computeBytesSha256Hex,
  computeTaskPhotoBackoffMs,
  createTeamworkPhotoQueue,
  validateTaskPhotoAsset,
} from '../src/screens/teamwork/photo-queue.ts';
import {
  createTeamworkProjectsCache,
  type CachedProjectBoardSnapshot,
  type CachedProjectBoardTask,
} from '../src/screens/teamwork/projects-cache.ts';
import {
  applyTaskDetailPatchToSnapshot,
  toCachedProjectBoardSnapshot,
  type ProjectBoardApiResult,
} from '../src/screens/teamwork/projects-model.ts';
import {
  TASK_DETAIL_CHECKLIST_MAX_STEPS,
  TASK_DETAIL_CHECKLIST_STEP_MAX_LEN,
  appendChecklistStep,
  buildOfflineTaskDetail,
  computeQuickDueDates,
  countChecklistProgress,
  deleteTaskAttachmentOnServer,
  dueYmdToIsoDatetime,
  extractDueYmd,
  loadTaskDetailFromServer,
  shouldReloadDeferredTaskDetail,
  toggleChecklistStep,
  updateTaskChecklistOnServer,
  updateTaskDueOnServer,
  updateTaskStatusFromDetailOnServer,
  validateChecklistStepText,
  validateDueDateYmd,
  type TaskAttachmentItem,
  type TaskDetailClient,
} from '../src/screens/teamwork/task-detail-model.ts';
import {
  createTaskPhotoUploadController,
  findMatchingServerAttachment,
  sanitizeHeaderFilename,
  uploadSingleTaskPhoto,
  type TaskPhotoUploadClient,
  type TaskPhotoUploadedEvent,
} from '../src/screens/teamwork/task-photo-uploader.ts';
import { SERVER, counterCrypto, jsonResponse, memoryStore, nodeCrypto } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const TASK_1_ID = '01950000-0000-7000-8000-000000000801';
const PROJECT_TASK_1_ID = '01950000-0000-7000-8000-000000000851';
const ATT_1_ID = '01950000-0000-7000-8000-000000000951';

const SCOPE_A = {
  serverUrl: SERVER,
  orgId: ORG_A_ID,
  orgSlug: 'acme-vn',
  userId: USER_1_ID,
};

const SCOPE_B = {
  serverUrl: SERVER,
  orgId: ORG_B_ID,
  orgSlug: 'beta-vn',
  userId: USER_1_ID,
};

const SCOPE_A_USER_2 = {
  serverUrl: SERVER,
  orgId: ORG_A_ID,
  orgSlug: 'acme-vn',
  userId: USER_2_ID,
};

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0x25, 0x45]);
const FAKE_TXT_BYTES = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x21]);

const encoder = new TextEncoder();

function makeCachedTask(overrides: Partial<CachedProjectBoardTask> = {}): CachedProjectBoardTask {
  return {
    id: TASK_1_ID,
    projectTaskId: PROJECT_TASK_1_ID,
    taskKey: 'PRJ-12',
    title: 'Inspect warehouse wiring',
    status: 'in_progress',
    due: '2026-12-25T16:59:00.000Z',
    assigneeName: 'An Nguyen',
    stepsDone: 1,
    stepsTotal: 2,
    commentCount: 0,
    tainted: false,
    ...overrides,
  };
}

function makeAttachment(overrides: Partial<TaskAttachmentItem> = {}): TaskAttachmentItem {
  return {
    id: ATT_1_ID,
    projectId: PROJECT_1_ID,
    projectTaskId: PROJECT_TASK_1_ID,
    taskId: TASK_1_ID,
    uploadedBy: USER_1_ID,
    filename: 'field-photo.jpg',
    contentType: 'image/jpeg',
    sizeBytes: JPEG_BYTES.byteLength,
    sha256: 'a'.repeat(64),
    createdAt: '2026-12-20T08:00:00.000Z',
    ...overrides,
  };
}

function makeFakeBlobPort(files: Record<string, Uint8Array>): ReceiptBlobPort {
  return {
    async readBytes(uri: string) {
      const hit = files[uri];
      if (!hit) throw new Error('ENOENT');
      return hit;
    },
  };
}

function makeTaskDetailClient(overrides?: Partial<{
  get: TaskDetailClient['tasks']['get'];
  update: TaskDetailClient['tasks']['update'];
  setStatus: TaskDetailClient['tasks']['setStatus'];
  attachmentsList: TaskDetailClient['projects']['task']['attachmentsList'];
  attachmentsDelete: TaskDetailClient['projects']['task']['attachmentsDelete'];
}>): TaskDetailClient {
  return {
    tasks: {
      get:
        overrides?.get ??
        (async () => ({
          task: {
            id: TASK_1_ID,
            title: 'Inspect warehouse wiring',
            description: 'Check panel B and take site photos.',
            status: 'in_progress',
            priority: 2,
            due: '2026-12-25T16:59:00.000Z',
            checklist: [
              { text: 'Check breaker labels', done: true },
              { text: 'Upload site photo', done: false },
            ],
            revision: 4,
            tainted: false,
            checkedOut: false,
          } as unknown as Awaited<ReturnType<TaskDetailClient['tasks']['get']>>['task'],
          comments: [],
          proposal: null,
        })),
      update:
        overrides?.update ??
        (async (input) => ({
          taskId: input.id,
          revision: (input.expectedRevision ?? 4) + 1,
        })),
      setStatus:
        overrides?.setStatus ??
        (async () => ({ ok: true }) as unknown as Awaited<ReturnType<TaskDetailClient['tasks']['setStatus']>>),
    },
    projects: {
      task: {
        attachmentsList:
          overrides?.attachmentsList ??
          (async () => ({
            projectId: PROJECT_1_ID,
            projectTaskId: PROJECT_TASK_1_ID,
            taskId: TASK_1_ID,
            attachments: [makeAttachment()],
          })),
        attachmentsDelete:
          overrides?.attachmentsDelete ??
          (async () => ({ deleted: true }) as unknown as Awaited<ReturnType<TaskDetailClient['projects']['task']['attachmentsDelete']>>),
      },
    },
  };
}

describe('projects-cache & projects-model projectTaskId persistence', () => {
  it('persists nullable projectTaskId in cached board snapshots and patches detail updates back cleanly', async () => {
    const store = memoryStore();
    const cache = createTeamworkProjectsCache(store);
    const apiBoard: ProjectBoardApiResult = {
      project: {
        id: PROJECT_1_ID,
        name: 'Warehouse Retrofit',
        status: 'active',
        healthStatus: 'on_track',
        targetOn: '2026-12-31',
        ownerName: 'Minh Tran',
        canManage: true,
        canWrite: true,
        costAlertTier: 'none',
      },
      seats: [],
      tasks: [
        {
          id: TASK_1_ID,
          projectTaskId: PROJECT_TASK_1_ID,
          taskKey: 'WH-1',
          title: 'Inspect wiring',
          status: 'todo',
          due: null,
          assigneePositionId: null,
          checklist: [
            { text: 'Check breaker', done: false },
            { text: 'Take photo', done: false },
          ],
          commentCount: 0,
          tainted: false,
        },
        {
          id: '01950000-0000-7000-8000-000000000802',
          taskKey: 'WH-2',
          title: 'Legacy cached task without projectTaskId',
          status: 'done',
          due: null,
          assigneePositionId: null,
          checklist: [{ text: 'Signed off', done: true }],
          commentCount: 0,
          tainted: false,
        },
      ],
      totalVisible: 2,
      truncated: false,
    } as unknown as ProjectBoardApiResult;

    const boardSnap: CachedProjectBoardSnapshot = toCachedProjectBoardSnapshot(apiBoard, 1_700_000_000_000);
    expect(boardSnap.tasks[0]?.projectTaskId).toBe(PROJECT_TASK_1_ID);
    expect(boardSnap.tasks[1]?.projectTaskId).toBeNull();

    const saved = await cache.saveBoard(SCOPE_A, boardSnap);
    expect(saved).not.toBeNull();
    const loaded = await cache.load(SCOPE_A);
    expect(loaded?.boards[0]?.tasks[0]?.projectTaskId).toBe(PROJECT_TASK_1_ID);
    expect(loaded?.boards[0]?.tasks[1]?.projectTaskId).toBeNull();

    const patched = applyTaskDetailPatchToSnapshot(loaded!, PROJECT_1_ID, TASK_1_ID, {
      status: 'done',
      due: '2026-12-28T16:59:00.000Z',
      stepsDone: 2,
      stepsTotal: 2,
    });
    const patchedTask = patched.boards[0]?.tasks.find((t) => t.id === TASK_1_ID);
    expect(patchedTask?.status).toBe('done');
    expect(patchedTask?.due).toBe('2026-12-28T16:59:00.000Z');
    expect(patchedTask?.stepsDone).toBe(2);
    expect(patchedTask?.stepsTotal).toBe(2);
  });
});

describe('task-detail-model checklist, due dates, offline fallback & RPCs', () => {
  it('validates checklist steps (1..300 chars, control chars, max 50) and toggles immutably', () => {
    expect(validateChecklistStepText('   ', 0)).toEqual({ ok: false, reason: 'empty' });
    expect(validateChecklistStepText('bad\x00step', 0)).toEqual({ ok: false, reason: 'control_chars' });
    expect(validateChecklistStepText('Line 1\r\nLine 2', 0)).toEqual({ ok: true, text: 'Line 1 Line 2' });
    expect(validateChecklistStepText('a'.repeat(TASK_DETAIL_CHECKLIST_STEP_MAX_LEN + 1), 0)).toEqual({
      ok: false,
      reason: 'too_long',
      max: TASK_DETAIL_CHECKLIST_STEP_MAX_LEN,
    });
    expect(validateChecklistStepText('Step 51', TASK_DETAIL_CHECKLIST_MAX_STEPS)).toEqual({
      ok: false,
      reason: 'max_steps',
      max: TASK_DETAIL_CHECKLIST_MAX_STEPS,
    });

    const initial = [{ text: 'Step 1', done: false }];
    const appended = appendChecklistStep(initial, '  Step   2  ');
    expect(appended.ok).toBe(true);
    if (appended.ok) {
      expect(appended.checklist).toEqual([
        { text: 'Step 1', done: false },
        { text: 'Step 2', done: false },
      ]);
      const toggled = toggleChecklistStep(appended.checklist, 1);
      expect(toggled).toEqual([
        { text: 'Step 1', done: false },
        { text: 'Step 2', done: true },
      ]);
      expect(countChecklistProgress(toggled!)).toEqual({ done: 1, total: 2 });
    }
    expect(toggleChecklistStep(initial, 5)).toBeNull();
  });

  it('computes quick due dates and validates strict YYYY-MM-DD dates', () => {
    expect(computeQuickDueDates('2026-12-20')).toEqual({
      today: '2026-12-20',
      tomorrow: '2026-12-21',
      plus7: '2026-12-27',
    });
    expect(validateDueDateYmd('2026-02-28')).toEqual({ ok: true, ymd: '2026-02-28' });
    expect(validateDueDateYmd('2026-02-30')).toEqual({ ok: false, reason: 'invalid_date' });
    expect(validateDueDateYmd('20-12-2026')).toEqual({ ok: false, reason: 'invalid_format' });

    const iso = dueYmdToIsoDatetime('2026-12-25', 'Asia/Ho_Chi_Minh');
    expect(iso).toBe('2026-12-25T16:59:00.000Z');
    expect(extractDueYmd(iso, 'Asia/Ho_Chi_Minh')).toBe('2026-12-25');
    expect(extractDueYmd(null, 'Asia/Ho_Chi_Minh')).toBeNull();
  });

  it('loads task detail + attachmentsList, falls back projectTaskId, and supports offline fallback', async () => {
    const cachedWithoutPtId = makeCachedTask({ projectTaskId: null });
    const offline = buildOfflineTaskDetail(PROJECT_1_ID, cachedWithoutPtId);
    expect(offline.fromOfflineCache).toBe(true);
    expect(offline.projectTaskId).toBeNull();
    expect(offline.title).toBe(cachedWithoutPtId.title);

    const client = makeTaskDetailClient();
    const res = await loadTaskDetailFromServer({
      client,
      role: 'member',
      projectId: PROJECT_1_ID,
      taskId: TASK_1_ID,
      cachedTask: cachedWithoutPtId,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.projectTaskId).toBe(PROJECT_TASK_1_ID);
      expect(res.value.revision).toBe(4);
      expect(res.value.checklist).toHaveLength(2);
      expect(res.value.attachments).toHaveLength(1);
      expect(res.value.fromOfflineCache).toBe(false);
    }

    const viewerBlocked = await loadTaskDetailFromServer({
      client,
      role: 'viewer',
      projectId: PROJECT_1_ID,
      taskId: TASK_1_ID,
    });
    expect(viewerBlocked.ok).toBe(false);
    if (!viewerBlocked.ok) expect(viewerBlocked.kind).toBe('forbidden');
  });

  it('sends expectedRevision on checklist/due updates and normalizes HTTP 409 conflict', async () => {
    const updateCalls: Array<Parameters<TaskDetailClient['tasks']['update']>[0]> = [];
    const client = makeTaskDetailClient({
      update: async (input) => {
        updateCalls.push(input);
        if (input.expectedRevision === 4) {
          throw Object.assign(new Error('stale'), { status: 409, code: 'TASK_STALE_REVISION' });
        }
        return {
          taskId: input.id,
          revision: 6,
        };
      },
    });

    const stale = await updateTaskChecklistOnServer({
      client,
      role: 'member',
      taskId: TASK_1_ID,
      checklist: [{ text: 'Check breaker labels', done: true }],
      expectedRevision: 4,
      crypto: counterCrypto(),
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.kind).toBe('conflict');

    const freshDue = await updateTaskDueOnServer({
      client,
      role: 'member',
      taskId: TASK_1_ID,
      dueIso: '2026-12-26T16:59:00.000Z',
      expectedRevision: 5,
      crypto: counterCrypto(),
    });
    expect(freshDue.ok).toBe(true);
    expect(updateCalls[1]?.expectedRevision).toBe(5);
    expect(updateCalls[1]?.due).toBe('2026-12-26T16:59:00.000Z');

    const statusOk = await updateTaskStatusFromDetailOnServer({
      client,
      role: 'member',
      taskId: TASK_1_ID,
      status: 'done',
      crypto: counterCrypto(),
    });
    expect(statusOk.ok).toBe(true);

    const deleteOk = await deleteTaskAttachmentOnServer({
      client,
      role: 'member',
      projectId: PROJECT_1_ID,
      attachmentId: ATT_1_ID,
      crypto: counterCrypto(),
    });
    expect(deleteOk.ok).toBe(true);
  });

  it('decides deferred task detail reload only when an offline stub was blocked by a prior in-flight write', () => {
    const taskBId = '01950000-0000-7000-8000-000000000802';
    const offlineStub = { taskId: taskBId, fromOfflineCache: true };
    const liveDetail = { taskId: taskBId, fromOfflineCache: false };

    // Cross-task switch while prior write was in flight -> must schedule deferred reload once write settles.
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: true,
        isReadOnly: false,
        writeInFlight: false,
        loadInFlight: false,
        deferredReloadRequested: true,
        selectedTaskId: taskBId,
        detail: offlineStub,
      }),
    ).toBe(true);

    // Live server detail (not offline stub) -> skip redundant reload.
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: true,
        isReadOnly: false,
        writeInFlight: false,
        loadInFlight: false,
        deferredReloadRequested: true,
        selectedTaskId: taskBId,
        detail: liveDetail,
      }),
    ).toBe(false);

    // No deferred reload was blocked by the write lock (e.g., online status refresh fell back to offline).
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: true,
        isReadOnly: false,
        writeInFlight: false,
        loadInFlight: false,
        deferredReloadRequested: false,
        selectedTaskId: taskBId,
        detail: offlineStub,
      }),
    ).toBe(false);

    // Guard against inactive scope, read-only mode, active write/load, closed sheet, or mismatched task id.
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: false,
        isReadOnly: false,
        writeInFlight: false,
        loadInFlight: false,
        deferredReloadRequested: true,
        selectedTaskId: taskBId,
        detail: offlineStub,
      }),
    ).toBe(false);
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: true,
        isReadOnly: true,
        writeInFlight: false,
        loadInFlight: false,
        deferredReloadRequested: true,
        selectedTaskId: taskBId,
        detail: offlineStub,
      }),
    ).toBe(false);
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: true,
        isReadOnly: false,
        writeInFlight: true,
        loadInFlight: false,
        deferredReloadRequested: true,
        selectedTaskId: taskBId,
        detail: offlineStub,
      }),
    ).toBe(false);
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: true,
        isReadOnly: false,
        writeInFlight: false,
        loadInFlight: true,
        deferredReloadRequested: true,
        selectedTaskId: taskBId,
        detail: offlineStub,
      }),
    ).toBe(false);
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: true,
        isReadOnly: false,
        writeInFlight: false,
        loadInFlight: false,
        deferredReloadRequested: true,
        selectedTaskId: TASK_1_ID,
        detail: offlineStub,
      }),
    ).toBe(false);
    expect(
      shouldReloadDeferredTaskDetail({
        scopeActive: true,
        isReadOnly: false,
        writeInFlight: false,
        loadInFlight: false,
        deferredReloadRequested: true,
        selectedTaskId: null,
        detail: null,
      }),
    ).toBe(false);
  });
});

describe('photo-queue validation, chunked SecureStore, tenant isolation & cold-start recovery', () => {
  it('validates JPEG/PNG/WebP/PDF bytes and rejects unsupported, empty, >25 MiB, and unsafe URIs', () => {
    expect(
      validateTaskPhotoAsset({
        uri: 'file:///var/mobile/photo.jpg',
        bytes: JPEG_BYTES,
        filename: 'site.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: JPEG_BYTES.byteLength,
      }).ok,
    ).toBe(true);
    expect(
      validateTaskPhotoAsset({
        uri: 'file:///var/mobile/plan.png',
        bytes: PNG_BYTES,
        filename: 'plan.png',
        mimeType: 'image/png',
        sizeBytes: PNG_BYTES.byteLength,
      }).ok,
    ).toBe(true);
    expect(
      validateTaskPhotoAsset({
        uri: 'file:///var/mobile/shot.webp',
        bytes: WEBP_BYTES,
        filename: 'shot.webp',
        mimeType: 'image/webp',
        sizeBytes: WEBP_BYTES.byteLength,
      }).ok,
    ).toBe(true);
    expect(
      validateTaskPhotoAsset({
        uri: 'file:///var/mobile/report.pdf',
        bytes: PDF_BYTES,
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        sizeBytes: PDF_BYTES.byteLength,
      }).ok,
    ).toBe(true);

    expect(
      validateTaskPhotoAsset({
        uri: 'https://evil.example/a.jpg',
        bytes: JPEG_BYTES,
        filename: 'a.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: JPEG_BYTES.byteLength,
      }),
    ).toEqual({ ok: false, reason: 'invalid_source' });

    expect(
      validateTaskPhotoAsset({
        uri: 'file:///var/mobile/fake.jpg',
        bytes: FAKE_TXT_BYTES,
        filename: 'fake.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: FAKE_TXT_BYTES.byteLength,
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    expect(
      validateTaskPhotoAsset({
        uri: 'file:///var/mobile/huge.jpg',
        bytes: null,
        filename: 'huge.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: MAX_TASK_PHOTO_UPLOAD_BYTES + 1,
      }),
    ).toEqual({ ok: false, reason: 'too_large' });

    expect(
      validateTaskPhotoAsset({
        uri: 'file:///var/mobile/empty.jpg',
        bytes: new Uint8Array(0),
        filename: 'empty.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 0,
      }),
    ).toEqual({ ok: false, reason: 'empty' });
  });

  it('persists max 20 items in <= 1600 B Keychain chunks, enforces tenant scope, epoch fence & cold-start recovery', async () => {
    const store = memoryStore();
    const queue = createTeamworkPhotoQueue(store);
    const crypto = counterCrypto();

    for (let i = 0; i < MAX_QUEUED_TASK_PHOTOS; i += 1) {
      const hex = i.toString(16).padStart(64, '0');
      const res = await queue.enqueue(
        SCOPE_A,
        {
          projectId: PROJECT_1_ID,
          taskId: TASK_1_ID,
          projectTaskId: PROJECT_TASK_1_ID,
          filename: `site-photo-${i + 1}.jpg`,
          mimeType: 'image/jpeg',
          sizeBytes: 1024 + i,
          uri: `file:///var/mobile/site-photo-${i + 1}.jpg`,
          sha256: hex,
        },
        { crypto, now: () => 1_700_000_000_000 + i },
      );
      expect(res.ok).toBe(true);
    }

    // Verify every SecureStore chunk stays <= 1600 UTF-8 bytes and contains zero raw binary payloads.
    for (const [key, value] of store.data.entries()) {
      if (key.startsWith('ludy.teamwork.photoQueue.v1.')) {
        expect(encoder.encode(value).byteLength).toBeLessThanOrEqual(MAX_TASK_PHOTO_CHUNK_BYTES);
      }
    }

    // 21st distinct item is rejected with queue_full.
    const overflow = await queue.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        filename: 'overflow.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 2048,
        uri: 'file:///var/mobile/overflow.jpg',
        sha256: 'f'.repeat(64),
      },
      { crypto },
    );
    expect(overflow).toEqual({ ok: false, reason: 'queue_full' });

    // Tenant isolation: different org or different user reads empty list.
    expect(await queue.load(SCOPE_B)).toEqual([]);
    expect(await queue.load(SCOPE_A_USER_2)).toEqual([]);

    // Epoch fencing blocks stale writes after clear().
    const staleEpoch = queue.epoch();
    await queue.clear();
    expect(queue.epoch()).toBe(staleEpoch + 1);
    const staleWrite = await queue.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        filename: 'stale.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 512,
        uri: 'file:///var/mobile/stale.jpg',
      },
      { crypto },
      { expectedEpoch: staleEpoch },
    );
    expect(staleWrite).toEqual({ ok: false, reason: 'stale_epoch' });

    // Cold-start recovery: an item stuck in 'uploading' recovers to 'queued' with ambiguousUpload=true.
    const added = await queue.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        filename: 'interrupted.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: JPEG_BYTES.byteLength,
        uri: 'file:///var/mobile/interrupted.jpg',
      },
      { crypto },
    );
    expect(added.ok).toBe(true);
    if (added.ok) {
      await queue.update(SCOPE_A, (cur) => ({
        write: true,
        result: undefined,
        items: cur.map((item) =>
          item.id === added.item.id ? { ...item, status: 'uploading' as const } : item,
        ),
      }));
    }
    const freshQueueInstance = createTeamworkPhotoQueue(store);
    const recovered = await freshQueueInstance.load(SCOPE_A);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe('queued');
    expect(recovered[0]?.ambiguousUpload).toBe(true);
  });
});

describe('task-photo-uploader HTTP headers, SHA-256 reconciliation, single-flight lock & backoff', () => {
  it('sanitizes Vietnamese filenames for x-file-name header and matches SHA-256 + sizeBytes', () => {
    expect(sanitizeHeaderFilename('Ảnh công trình Đợt 1/Bắc.jpg')).toBe('Anh cong trinh Dot 1_Bac.jpg');
    const att = makeAttachment({ sha256: 'b'.repeat(64), sizeBytes: 4096 });
    expect(findMatchingServerAttachment([att], 'B'.repeat(64), 4096)?.id).toBe(ATT_1_ID);
    expect(findMatchingServerAttachment([att], 'b'.repeat(64), 9999)).toBeNull();
  });

  it('POSTs raw bytes with Bearer + org headers and resolves missing projectTaskId via attachmentsList', async () => {
    const sha = await computeBytesSha256Hex(nodeCrypto, JPEG_BYTES);
    const createdAtt = makeAttachment({ sha256: sha, sizeBytes: JPEG_BYTES.byteLength });
    const postCalls: Array<{ url: string; headers: Record<string, string>; bodyLen: number }> = [];
    const listSpy = vi.fn(async () => ({
      projectId: PROJECT_1_ID,
      projectTaskId: PROJECT_TASK_1_ID,
      taskId: TASK_1_ID,
      attachments: [] as TaskAttachmentItem[],
    }));

    const outcome = await uploadSingleTaskPhoto(
      {
        fetchFn: (async (input, init) => {
          postCalls.push({
            url: String(input),
            headers: (init?.headers ?? {}) as Record<string, string>,
            bodyLen: init?.body instanceof Uint8Array ? init.body.byteLength : 0,
          });
          return jsonResponse(201, { attachment: createdAtt });
        }) as typeof fetch,
        getAccessToken: async () => 'tok-live-123',
        createClient: (): TaskPhotoUploadClient => ({
          projects: { task: { attachmentsList: listSpy } },
        }),
        blobPort: makeFakeBlobPort({ 'file:///var/mobile/site.jpg': JPEG_BYTES }),
        crypto: nodeCrypto,
        now: () => 1_700_000_000_000,
      },
      {
        scope: SCOPE_A,
        item: {
          id: 'q1',
          projectId: PROJECT_1_ID,
          taskId: TASK_1_ID,
          projectTaskId: null,
          filename: 'Ảnh hiện trường.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
          uri: 'file:///var/mobile/site.jpg',
          sha256: sha,
          ambiguousUpload: false,
          status: 'uploading',
          attempts: 0,
          nextRetryAt: null,
          retryable: true,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: 1,
          updatedAt: 1,
        },
        memoryBytes: null,
      },
    );

    expect(outcome.ok).toBe(true);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]?.url).toBe(
      `${SERVER}/api/projects/${PROJECT_1_ID}/tasks/${PROJECT_TASK_1_ID}/attachments`,
    );
    expect(postCalls[0]?.headers['authorization']).toBe('Bearer tok-live-123');
    expect(postCalls[0]?.headers['x-ludy-org']).toBe('acme-vn');
    expect(postCalls[0]?.headers['x-file-name']).toBe('Anh hien truong.jpg');
    expect(postCalls[0]?.headers['content-type']).toBe('image/jpeg');
    expect(postCalls[0]?.bodyLen).toBe(JPEG_BYTES.byteLength);
  });

  it('reconciles ambiguous network drops via SHA-256 + sizeBytes without duplicate POST', async () => {
    const store = memoryStore();
    const queue = createTeamworkPhotoQueue(store);
    const sha = await computeBytesSha256Hex(nodeCrypto, PNG_BYTES);
    const serverAtt = makeAttachment({
      filename: 'evidence.png',
      contentType: 'image/png',
      sizeBytes: PNG_BYTES.byteLength,
      sha256: sha,
    });

    let nowMs = 1_700_000_000_000;
    let postCount = 0;
    let serverHasFile = false;

    const controller = createTaskPhotoUploadController({
      store: queue,
      crypto: nodeCrypto,
      blobPort: makeFakeBlobPort({ 'file:///var/mobile/evidence.png': PNG_BYTES }),
      getAccessToken: async () => 'tok-reconcile',
      now: () => nowMs,
      createClient: () => ({
        projects: {
          task: {
            attachmentsList: async () => ({
              projectId: PROJECT_1_ID,
              projectTaskId: PROJECT_TASK_1_ID,
              taskId: TASK_1_ID,
              attachments: serverHasFile ? [serverAtt] : [],
            }),
          },
        },
      }),
      fetchFn: (async () => {
        postCount += 1;
        // Simulate server saved the file, then mobile TCP socket dropped before reading 201 response.
        serverHasFile = true;
        throw new TypeError('Network request failed');
      }) as typeof fetch,
    });

    const uploadedEvents: Array<{ reconciledDuplicate: boolean; filename: string }> = [];
    controller.subscribeUploaded((ev) => {
      uploadedEvents.push({
        reconciledDuplicate: ev.reconciledDuplicate,
        filename: ev.attachment.filename,
      });
    });

    const enq = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: 'file:///var/mobile/evidence.png',
          bytes: PNG_BYTES,
          filename: 'evidence.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
      },
      { autoDrain: false },
    );
    expect(enq.ok).toBe(true);
    if (enq.ok) {
      // URI-backed photos do not retain raw bytes in JS heap.
      expect(queue.getMemoryBytes(SCOPE_A, enq.item.id)).toBeNull();
    }

    // First drain hits network drop after server saved it -> queued with ambiguousUpload=true.
    const firstDrain = await controller.drain(SCOPE_A);
    expect(postCount).toBe(1);
    expect(firstDrain.items).toHaveLength(1);
    expect(firstDrain.items[0]?.ambiguousUpload).toBe(true);
    expect(firstDrain.items[0]?.status).toBe('queued');
    expect(firstDrain.items[0]?.attempts).toBe(1);

    // Advance past exponential backoff -> second drain reconciles via SHA-256 + sizeBytes with ZERO extra POST!
    nowMs += computeTaskPhotoBackoffMs(1) + 100;
    const secondDrain = await controller.drain(SCOPE_A);
    expect(postCount).toBe(1);
    expect(secondDrain.items).toHaveLength(0);
    expect(secondDrain.uploadedCount).toBe(1);
    expect(secondDrain.reconciledCount).toBe(1);
    expect(uploadedEvents).toEqual([{ reconciledDuplicate: true, filename: 'evidence.png' }]);
  });

  it('enforces single-flight drain lock and caps auto-retries at 5 with manual retry & remove', async () => {
    const store = memoryStore();
    const queue = createTeamworkPhotoQueue(store);
    let nowMs = 1_700_000_000_000;
    let postCount = 0;
    let releaseFirstPost: () => void = () => undefined;
    let mode: 'hold' | 'fail503' | 'succeed' = 'hold';
    const sha = await computeBytesSha256Hex(nodeCrypto, JPEG_BYTES);

    const controller = createTaskPhotoUploadController({
      store: queue,
      crypto: nodeCrypto,
      blobPort: makeFakeBlobPort({ 'file:///var/mobile/p1.jpg': JPEG_BYTES }),
      getAccessToken: async () => 'tok-lock',
      now: () => nowMs,
      createClient: () => ({
        projects: {
          task: {
            attachmentsList: async () => ({
              projectId: PROJECT_1_ID,
              projectTaskId: PROJECT_TASK_1_ID,
              taskId: TASK_1_ID,
              attachments: [],
            }),
          },
        },
      }),
      fetchFn: (async () => {
        postCount += 1;
        if (mode === 'hold') {
          await new Promise<void>((resolve) => {
            releaseFirstPost = resolve;
          });
          return jsonResponse(503, { code: 'SERVICE_UNAVAILABLE', detail: 'Temporary overload' });
        }
        if (mode === 'fail503') {
          return jsonResponse(503, { code: 'SERVICE_UNAVAILABLE', detail: 'Temporary overload' });
        }
        return jsonResponse(201, {
          attachment: makeAttachment({ sha256: sha, sizeBytes: JPEG_BYTES.byteLength }),
        });
      }) as typeof fetch,
    });

    await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: 'file:///var/mobile/p1.jpg',
          bytes: JPEG_BYTES,
          filename: 'p1.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { autoDrain: false },
    );

    // Fire two drains concurrently: single-flight lock must ensure only 1 POST happens for attempt 1.
    const d1 = controller.drain(SCOPE_A);
    const d2 = controller.drain(SCOPE_A);
    await new Promise((r) => setTimeout(r, 10));
    expect(postCount).toBe(1);
    mode = 'fail503';
    releaseFirstPost();
    const [r1, r2] = await Promise.all([d1, d2]);
    expect(postCount).toBe(1);
    expect(r1.items[0]?.attempts).toBe(1);
    expect(r2.items[0]?.attempts).toBe(1);

    // Exhaust remaining auto-retries (attempts 2..5) -> transitions to status 'failed'.
    for (let attempt = 2; attempt <= MAX_TASK_PHOTO_AUTO_RETRIES; attempt += 1) {
      nowMs += computeTaskPhotoBackoffMs(attempt - 1) + 100;
      const res = await controller.drain(SCOPE_A);
      expect(res.items[0]?.attempts).toBe(attempt);
      if (attempt < MAX_TASK_PHOTO_AUTO_RETRIES) {
        expect(res.items[0]?.status).toBe('queued');
      } else {
        expect(res.items[0]?.status).toBe('failed');
      }
    }

    // Manual retry resets attempts and succeeds once server recovers (and preserves ambiguousUpload).
    const failedItemId = (await controller.load(SCOPE_A))[0]!.id;
    mode = 'succeed';
    await controller.retryItem(SCOPE_A, failedItemId, { isOffline: true });
    const resetLoaded = await controller.load(SCOPE_A);
    expect(resetLoaded[0]?.status).toBe('queued');
    expect(resetLoaded[0]?.attempts).toBe(0);
    expect(resetLoaded[0]?.ambiguousUpload).toBe(true);

    const okDrain = await controller.drain(SCOPE_A);
    expect(okDrain.uploadedCount).toBe(1);
    expect(okDrain.items).toHaveLength(0);

    // Enqueue and removeItem drops entry completely.
    const enq2 = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: 'file:///var/mobile/p1.jpg',
          bytes: JPEG_BYTES,
          filename: 'p1.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { autoDrain: false },
    );
    expect(enq2.ok).toBe(true);
    if (enq2.ok) {
      const afterRemove = await controller.removeItem(SCOPE_A, enq2.item.id);
      expect(afterRemove).toHaveLength(0);
    }
  });

  it('fences an in-flight upload when clearAll runs on logout/org-switch without emitting uploaded or persisting stale rows', async () => {
    const store = memoryStore();
    const queue = createTeamworkPhotoQueue(store);
    const uploadedEvents: TaskPhotoUploadedEvent[] = [];
    let releaseUpload!: () => void;
    let uploadStarted!: () => void;
    const uploadStartedPromise = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });
    const sha = await computeBytesSha256Hex(nodeCrypto, JPEG_BYTES);

    const controller = createTaskPhotoUploadController({
      store: queue,
      blobPort: makeFakeBlobPort({ 'file:///var/mobile/wipe-race.jpg': JPEG_BYTES }),
      crypto: nodeCrypto,
      now: () => 5_000_000,
      getAccessToken: async () => 'tok-wipe',
      createClient: () => ({
        projects: {
          task: {
            attachmentsList: async () => ({
              projectId: PROJECT_1_ID,
              projectTaskId: PROJECT_TASK_1_ID,
              taskId: TASK_1_ID,
              attachments: [],
            }),
          },
        },
      }),
      fetchFn: (async () => {
        uploadStarted();
        await new Promise<void>((resolve) => {
          releaseUpload = resolve;
        });
        return jsonResponse(201, {
          attachment: makeAttachment({
            id: ATT_1_ID,
            filename: 'wipe-race.jpg',
            sha256: sha,
            sizeBytes: JPEG_BYTES.byteLength,
          }),
        });
      }) as typeof fetch,
    });

    controller.subscribeUploaded((ev) => uploadedEvents.push(ev));

    await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: 'file:///var/mobile/wipe-race.jpg',
          bytes: JPEG_BYTES,
          filename: 'wipe-race.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { autoDrain: false },
    );

    const drainPromise = controller.drain(SCOPE_A);
    await uploadStartedPromise;

    const epochBeforeClear = queue.epoch();
    await controller.clearAll();
    expect(queue.epoch()).toBeGreaterThan(epochBeforeClear);

    releaseUpload();
    const drainRes = await drainPromise;
    expect(drainRes.stoppedReason).toBe('stale-session');
    expect(drainRes.uploadedCount).toBe(0);
    expect(uploadedEvents).toHaveLength(0);
    expect(await queue.load(SCOPE_A)).toHaveLength(0);
    expect(store.data.size).toBe(0);
  });

  it('recovers orphaned uploading items back to queued with ambiguousUpload=true after in-process session lock and reconciles without duplicate POST', async () => {
    const store = memoryStore();
    const queue = createTeamworkPhotoQueue(store);
    const sha = await computeBytesSha256Hex(nodeCrypto, JPEG_BYTES);
    const serverAtt = makeAttachment({
      id: ATT_1_ID,
      filename: 'lock-race.jpg',
      sha256: sha,
      sizeBytes: JPEG_BYTES.byteLength,
    });

    let scopeActive = true;
    let postCount = 0;
    let serverHasFile = false;
    let releaseUpload!: () => void;
    let uploadStarted!: () => void;
    const uploadStartedPromise = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });

    const controller = createTaskPhotoUploadController({
      store: queue,
      blobPort: makeFakeBlobPort({ 'file:///var/mobile/lock-race.jpg': JPEG_BYTES }),
      crypto: nodeCrypto,
      now: () => 6_000_000,
      getAccessToken: async () => 'tok-lock-unlock',
      isScopeActive: () => scopeActive,
      createClient: () => ({
        projects: {
          task: {
            attachmentsList: async () => ({
              projectId: PROJECT_1_ID,
              projectTaskId: PROJECT_TASK_1_ID,
              taskId: TASK_1_ID,
              attachments: serverHasFile ? [serverAtt] : [],
            }),
          },
        },
      }),
      fetchFn: (async () => {
        postCount += 1;
        uploadStarted();
        await new Promise<void>((resolve) => {
          releaseUpload = resolve;
        });
        serverHasFile = true;
        return jsonResponse(201, { attachment: serverAtt });
      }) as typeof fetch,
    });

    const uploadedEvents: TaskPhotoUploadedEvent[] = [];
    controller.subscribeUploaded((ev) => uploadedEvents.push(ev));

    const enq = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: 'file:///var/mobile/lock-race.jpg',
          bytes: JPEG_BYTES,
          filename: 'lock-race.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { autoDrain: false },
    );
    expect(enq.ok).toBe(true);

    const firstDrainPromise = controller.drain(SCOPE_A);
    await uploadStartedPromise;

    // While an active drain owns the item, load() must NOT reset its 'uploading' status.
    const duringActiveDrain = await controller.load(SCOPE_A);
    expect(duringActiveDrain).toHaveLength(1);
    expect(duringActiveDrain[0]?.status).toBe('uploading');

    // Simulate in-process session lock (no clearAll/clearScope): POST finishes before unlock.
    scopeActive = false;
    releaseUpload();
    const lockedDrain = await firstDrainPromise;
    expect(lockedDrain.stoppedReason).toBe('stale-session');
    expect(postCount).toBe(1);

    // While still locked, load() does not write and item remains persisted in 'uploading'.
    const whileLocked = await controller.load(SCOPE_A);
    expect(whileLocked).toHaveLength(1);
    expect(whileLocked[0]?.status).toBe('uploading');

    // Unlock in the same process: load() resets orphaned 'uploading' to 'queued' + ambiguousUpload=true.
    scopeActive = true;
    const afterUnlockLoad = await controller.load(SCOPE_A);
    expect(afterUnlockLoad).toHaveLength(1);
    expect(afterUnlockLoad[0]?.status).toBe('queued');
    expect(afterUnlockLoad[0]?.ambiguousUpload).toBe(true);
    expect(afterUnlockLoad[0]?.nextRetryAt).toBeNull();

    // Next drain reconciles via SHA-256 + sizeBytes with ZERO duplicate POST.
    const reconcileDrain = await controller.drain(SCOPE_A);
    expect(postCount).toBe(1);
    expect(reconcileDrain.uploadedCount).toBe(1);
    expect(reconcileDrain.reconciledCount).toBe(1);
    expect(reconcileDrain.items).toHaveLength(0);
    expect(uploadedEvents).toHaveLength(1);
    expect(uploadedEvents[0]?.reconciledDuplicate).toBe(true);

    // Direct drain() after unlock (without calling load() first) also recovers orphaned 'uploading' items.
    serverHasFile = false;
    let releaseSecond!: () => void;
    let secondStarted!: () => void;
    const secondStartedPromise = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const controller2 = createTaskPhotoUploadController({
      store: queue,
      blobPort: makeFakeBlobPort({ 'file:///var/mobile/lock-direct.png': PNG_BYTES }),
      crypto: nodeCrypto,
      now: () => 6_100_000,
      getAccessToken: async () => 'tok-lock-direct',
      isScopeActive: () => scopeActive,
      createClient: () => ({
        projects: {
          task: {
            attachmentsList: async () => ({
              projectId: PROJECT_1_ID,
              projectTaskId: PROJECT_TASK_1_ID,
              taskId: TASK_1_ID,
              attachments: [],
            }),
          },
        },
      }),
      fetchFn: (async () => {
        postCount += 1;
        if (postCount === 2) {
          secondStarted();
          await new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
          throw new TypeError('Network request failed');
        }
        const pngSha = await computeBytesSha256Hex(nodeCrypto, PNG_BYTES);
        return jsonResponse(201, {
          attachment: makeAttachment({
            id: '01950000-0000-7000-8000-000000000952',
            filename: 'lock-direct.png',
            contentType: 'image/png',
            sizeBytes: PNG_BYTES.byteLength,
            sha256: pngSha,
          }),
        });
      }) as typeof fetch,
    });

    await controller2.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: 'file:///var/mobile/lock-direct.png',
          bytes: PNG_BYTES,
          filename: 'lock-direct.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
      },
      { autoDrain: false },
    );
    const secondDrainPromise = controller2.drain(SCOPE_A);
    await secondStartedPromise;
    scopeActive = false;
    releaseSecond();
    const lockedSecond = await secondDrainPromise;
    expect(lockedSecond.stoppedReason).toBe('stale-session');

    // Unlock and immediately call drain() without calling load() first.
    scopeActive = true;
    const directRecoveredDrain = await controller2.drain(SCOPE_A);
    expect(directRecoveredDrain.stoppedReason).toBe('completed');
    expect(directRecoveredDrain.uploadedCount).toBe(1);
    expect(directRecoveredDrain.items).toHaveLength(0);
    expect(postCount).toBe(3);

    // Offline drain() and retryItem() also recover orphaned 'uploading' items when no drain owns them.
    const orphanEnq = await controller2.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: 'file:///var/mobile/lock-direct.png',
          bytes: PNG_BYTES,
          filename: 'lock-offline-orphan.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
      },
      { autoDrain: false },
    );
    expect(orphanEnq.ok).toBe(true);
    if (!orphanEnq.ok) return;
    await queue.update(SCOPE_A, (cur) => ({
      write: true,
      result: undefined,
      items: cur.map((item) =>
        item.id === orphanEnq.item.id
          ? { ...item, status: 'uploading' as const, ambiguousUpload: false }
          : item,
      ),
    }));
    const offlineDrain = await controller2.drain(SCOPE_A, { isOffline: true });
    expect(offlineDrain.stoppedReason).toBe('offline');
    expect(offlineDrain.remainingQueued).toBe(1);
    expect(offlineDrain.items[0]?.status).toBe('queued');
    expect(offlineDrain.items[0]?.ambiguousUpload).toBe(true);

    // Simulate another orphaned uploading item and verify retryItem recovers it with ambiguousUpload=true.
    await queue.update(SCOPE_A, (cur) => ({
      write: true,
      result: undefined,
      items: cur.map((item) =>
        item.id === orphanEnq.item.id
          ? { ...item, status: 'uploading' as const, ambiguousUpload: false }
          : item,
      ),
    }));
    const retriedItems = await controller2.retryItem(SCOPE_A, orphanEnq.item.id, {
      isOffline: true,
    });
    expect(retriedItems).toHaveLength(1);
    expect(retriedItems[0]?.status).toBe('queued');
    expect(retriedItems[0]?.ambiguousUpload).toBe(true);
  });

  it('refreshes memory bytes on deduplicated memory-only (uri: null) enqueue without pinning bytes for URI-backed items', async () => {
    const store = memoryStore();
    const queue = createTeamworkPhotoQueue(store);
    const sha = await computeBytesSha256Hex(nodeCrypto, JPEG_BYTES);
    let postCount = 0;

    const controller = createTaskPhotoUploadController({
      store: queue,
      blobPort: makeFakeBlobPort({ 'file:///var/mobile/uri-backed.png': PNG_BYTES }),
      crypto: nodeCrypto,
      now: () => 7_000_000,
      getAccessToken: async () => 'tok-mem-dedup',
      createClient: () => ({
        projects: {
          task: {
            attachmentsList: async () => ({
              projectId: PROJECT_1_ID,
              projectTaskId: PROJECT_TASK_1_ID,
              taskId: TASK_1_ID,
              attachments: [],
            }),
          },
        },
      }),
      fetchFn: (async () => {
        postCount += 1;
        return jsonResponse(201, {
          attachment: makeAttachment({
            filename: 'mem-only.jpg',
            sha256: sha,
            sizeBytes: JPEG_BYTES.byteLength,
          }),
        });
      }) as typeof fetch,
    });

    // 1. Enqueue a URI-less (memory-only) photo while offline.
    const firstEnq = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: null,
          bytes: JPEG_BYTES,
          filename: 'mem-only.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(firstEnq.ok).toBe(true);
    if (!firstEnq.ok) return;
    expect(firstEnq.deduplicated).toBe(false);
    expect(firstEnq.item.uri).toBeNull();
    expect(queue.getMemoryBytes(SCOPE_A, firstEnq.item.id)).toEqual(JPEG_BYTES);

    // 2. Simulate memory byte eviction (e.g. cold restart while persisted metadata stays queued).
    queue.deleteMemoryBytes(SCOPE_A, firstEnq.item.id);
    expect(queue.getMemoryBytes(SCOPE_A, firstEnq.item.id)).toBeNull();

    // 3. Re-enqueue the identical memory-only capture -> deduplicates AND refreshes memory bytes.
    const secondEnq = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: null,
          bytes: JPEG_BYTES,
          filename: 'mem-only.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(secondEnq.ok).toBe(true);
    if (!secondEnq.ok) return;
    expect(secondEnq.deduplicated).toBe(true);
    expect(secondEnq.item.id).toBe(firstEnq.item.id);
    expect(queue.getMemoryBytes(SCOPE_A, firstEnq.item.id)).toEqual(JPEG_BYTES);

    // 4. Subsequent drain uploads cleanly instead of failing with LOCAL_FILE_MISSING.
    const drainRes = await controller.drain(SCOPE_A);
    expect(drainRes.stoppedReason).toBe('completed');
    expect(drainRes.uploadedCount).toBe(1);
    expect(drainRes.failedCount).toBe(0);
    expect(drainRes.items).toHaveLength(0);
    expect(postCount).toBe(1);

    // 5. Deduplicating a URI-less capture against an existing URI-backed item does NOT pin bytes in JS heap.
    const uriEnq = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: 'file:///var/mobile/uri-backed.png',
          bytes: PNG_BYTES,
          filename: 'uri-backed.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(uriEnq.ok).toBe(true);
    if (!uriEnq.ok) return;
    expect(queue.getMemoryBytes(SCOPE_A, uriEnq.item.id)).toBeNull();

    const dedupOverUri = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: null,
          bytes: PNG_BYTES,
          filename: 'uri-backed.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(dedupOverUri.ok).toBe(true);
    if (dedupOverUri.ok) {
      expect(dedupOverUri.deduplicated).toBe(true);
      expect(queue.getMemoryBytes(SCOPE_A, dedupOverUri.item.id)).toBeNull();
    }

    // 6. Re-capturing a URI-less photo whose existing item already failed with LOCAL_FILE_MISSING
    // revives it to queued, refreshes memory bytes, and uploads cleanly on next drain.
    const webpEnq = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: null,
          bytes: WEBP_BYTES,
          filename: 'evicted.webp',
          mimeType: 'image/webp',
          sizeBytes: WEBP_BYTES.byteLength,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(webpEnq.ok).toBe(true);
    if (!webpEnq.ok) return;
    queue.deleteMemoryBytes(SCOPE_A, webpEnq.item.id);
    await queue.update(SCOPE_A, (cur) => ({
      write: true,
      result: undefined,
      items: cur.map((item) =>
        item.id === webpEnq.item.id
          ? {
              ...item,
              status: 'failed' as const,
              retryable: false,
              lastErrorCode: 'LOCAL_FILE_MISSING',
            }
          : item,
      ),
    }));

    const revivedEnq = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: null,
          bytes: WEBP_BYTES,
          filename: 'evicted.webp',
          mimeType: 'image/webp',
          sizeBytes: WEBP_BYTES.byteLength,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(revivedEnq.ok).toBe(true);
    if (revivedEnq.ok) {
      expect(revivedEnq.deduplicated).toBe(true);
      expect(revivedEnq.item.status).toBe('queued');
      expect(revivedEnq.item.retryable).toBe(true);
      expect(revivedEnq.item.lastErrorCode).toBeNull();
      expect(queue.getMemoryBytes(SCOPE_A, revivedEnq.item.id)).toEqual(WEBP_BYTES);
    }

    // 7. Deduplicating over a permanently failed non-LOCAL_FILE_MISSING URI-less item does not pin heap bytes.
    const pdfEnq = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: null,
          bytes: PDF_BYTES,
          filename: 'forbidden.pdf',
          mimeType: 'application/pdf',
          sizeBytes: PDF_BYTES.byteLength,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(pdfEnq.ok).toBe(true);
    if (!pdfEnq.ok) return;
    queue.deleteMemoryBytes(SCOPE_A, pdfEnq.item.id);
    await queue.update(SCOPE_A, (cur) => ({
      write: true,
      result: undefined,
      items: cur.map((item) =>
        item.id === pdfEnq.item.id
          ? {
              ...item,
              status: 'failed' as const,
              retryable: false,
              lastErrorCode: 'FORBIDDEN',
            }
          : item,
      ),
    }));
    const dedupPermFailed = await controller.enqueue(
      SCOPE_A,
      {
        projectId: PROJECT_1_ID,
        taskId: TASK_1_ID,
        projectTaskId: PROJECT_TASK_1_ID,
        asset: {
          uri: null,
          bytes: PDF_BYTES,
          filename: 'forbidden.pdf',
          mimeType: 'application/pdf',
          sizeBytes: PDF_BYTES.byteLength,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(dedupPermFailed.ok).toBe(true);
    if (dedupPermFailed.ok) {
      expect(dedupPermFailed.deduplicated).toBe(true);
      expect(queue.getMemoryBytes(SCOPE_A, dedupPermFailed.item.id)).toBeNull();
    }
  });
});

describe('tenant wipe wiring, header slot reservation, hygiene & VI/EN i18n parity', () => {
  it('invokes clearTeamworkPhotoQueue in wipeLocalMobileData and disconnectDeviceAndWipe', async () => {
    const clearTeamworkPhotoQueue = vi.fn(async () => undefined);
    const noop = async () => undefined;
    await wipeLocalMobileData({
      clearQueryCache: () => undefined,
      clearApprovalsCache: noop,
      clearContactsCache: noop,
      clearConversationsCache: noop,
      clearMeetingsCache: noop,
      clearCaptureQueue: noop,
      clearTeamworkPhotoQueue,
      clearDeploymentAi: () => undefined,
    });
    expect(clearTeamworkPhotoQueue).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({
      signOut: noop,
      clearQueryCache: () => undefined,
      clearApprovalsCache: noop,
      clearContactsCache: noop,
      clearConversationsCache: noop,
      clearMeetingsCache: noop,
      clearCaptureQueue: noop,
      clearTeamworkPhotoQueue,
      clearDeploymentAi: () => undefined,
    });
    expect(clearTeamworkPhotoQueue).toHaveBeenCalledTimes(2);
  });

  it('wires org-switch/sign-out wipes, renderHeaderActionSlot, and obeys mobile hygiene rules', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const appSrc = readFileSync(join(mobileRoot, 'src/App.tsx'), 'utf8');
    const privacySrc = readFileSync(join(mobileRoot, 'src/screens/account/AccountPrivacyScreen.tsx'), 'utf8');
    const runtimeSrc = readFileSync(join(mobileRoot, 'src/runtime.ts'), 'utf8');
    const pulseSrc = readFileSync(join(mobileRoot, 'src/screens/teamwork/ProjectsPulseView.tsx'), 'utf8');
    const workspaceSrc = readFileSync(join(mobileRoot, 'src/screens/teamwork/TeamworkWorkspaceScreen.tsx'), 'utf8');
    const sheetSrc = readFileSync(join(mobileRoot, 'src/screens/teamwork/TaskDetailSheet.tsx'), 'utf8');
    const modelSrc = readFileSync(join(mobileRoot, 'src/screens/teamwork/task-detail-model.ts'), 'utf8');
    const queueSrc = readFileSync(join(mobileRoot, 'src/screens/teamwork/photo-queue.ts'), 'utf8');
    const uploaderSrc = readFileSync(join(mobileRoot, 'src/screens/teamwork/task-photo-uploader.ts'), 'utf8');

    expect(runtimeSrc).toContain('teamworkPhotoQueue');
    expect(runtimeSrc).toContain('teamworkPhotoController');
    expect(appSrc).toContain('teamworkPhotoController.clearAll()');
    expect(appSrc).toContain('clearTeamworkPhotoQueue');
    expect(privacySrc).toContain('clearTeamworkPhotoQueue: () => teamworkPhotoController.clearAll()');
    expect(pulseSrc).toContain('renderHeaderActionSlot?:');
    expect(workspaceSrc).toContain('renderHeaderActionSlot');
    expect(workspaceSrc).toContain('TaskDetailSheet');
    expect(workspaceSrc).toContain('shouldReloadDeferredTaskDetail');
    expect(workspaceSrc).toContain('deferredTaskDetailReloadRef.current = true');
    expect(workspaceSrc.match(/scheduleDeferredTaskDetailReload\(\);/g)).toHaveLength(5);

    const newFiles = [sheetSrc, modelSrc, queueSrc, uploaderSrc];
    const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    for (const content of newFiles) {
      expect(content.split('\n').slice(0, 5).join('\n')).toContain('SPDX-License-Identifier: AGPL-3.0-only');
      expect(content).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\b/);
      expect(content).not.toContain('expo-file-system');
      expect(content).not.toContain('expo-secure-store');
      expect(content).not.toContain('AsyncStorage');
      expect(content).not.toContain('WebView');
      expect(content).not.toContain('Linking.openURL');
      expect(content).not.toMatch(uuidRe);
    }
  });

  it('maintains strict VI/EN key & placeholder parity with zero em/en dashes for taskDetail & photoQueue copy', () => {
    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter(
      (k) => k.startsWith('teamwork.taskDetail.') || k.startsWith('teamwork.photoQueue.'),
    );
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).filter(
      (k) => k.startsWith('teamwork.taskDetail.') || k.startsWith('teamwork.photoQueue.'),
    );
    expect(viKeys.length).toBeGreaterThanOrEqual(40);
    expect(enKeys).toEqual(viKeys);

    const placeholderRe = /\{[a-zA-Z0-9_]+\}/g;
    for (const key of viKeys) {
      const viVal = TEAMWORK_MESSAGES_VI[key as keyof typeof TEAMWORK_MESSAGES_VI];
      const enVal = TEAMWORK_MESSAGES_EN[key as keyof typeof TEAMWORK_MESSAGES_EN];
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toMatch(/[—–]/);
      expect(enVal).not.toMatch(/[—–]/);
      const viPlaceholders = [...(viVal.match(placeholderRe) ?? [])].sort();
      const enPlaceholders = [...(enVal.match(placeholderRe) ?? [])].sort();
      expect(enPlaceholders).toEqual(viPlaceholders);
      expect(MESSAGES.vi[key as keyof typeof MESSAGES.vi]).toBe(viVal);
      expect(MESSAGES.en[key as keyof typeof MESSAGES.en]).toBe(enVal);
    }
  });
});
