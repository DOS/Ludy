// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 40A Slice 1 (#12379): Mobile Daily Site Logs, Offline Field Photo Queue
// (PNG/JPEG/WebP <= 10 MiB, max 20/log, reconnect/foreground auto-flush, 4xx non-retryable stop),
// Header-Only Photo Preview Fetch (zero query tokens), Before/After Gallery Pairing,
// Scoped Keychain Cache & Org-Switch/Sign-Out Wipe, Cross-Project Generation Fences,
// Click-Only @{gm} Weekly Progress Advisor (7/14/30d, deterministic fallback, Client-Safe Draft,
// per-proposal human approval), and VI/EN i18n/Vy-only/wiring invariants.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { MESSAGES } from '../src/i18n.ts';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { SITE_LOGS_MESSAGES_EN, SITE_LOGS_MESSAGES_VI } from '../src/screens/teamwork/i18n-site-logs.ts';
import { computeBytesSha256Hex } from '../src/screens/teamwork/photo-queue.ts';
import {
  MAX_QUEUED_SITE_LOG_PHOTOS,
  MAX_SITE_LOG_PHOTO_AUTO_RETRIES,
  MAX_SITE_LOG_PHOTO_CHUNK_BYTES,
  MAX_SITE_LOG_PHOTO_UPLOAD_BYTES,
  MAX_SITE_LOG_PHOTOS_PER_LOG,
  SITE_LOG_PHOTO_ALLOWED_MIMES,
  SITE_LOG_PHOTO_BASE_BACKOFF_MS,
  SITE_LOG_PHOTO_KINDS,
  SITE_LOG_PHOTO_MAX_BACKOFF_MS,
  buildSiteLogUploadHeaderFilename,
  computeSiteLogPhotoBackoffMs,
  createSiteLogPhotoUploadController,
  createTeamworkSiteLogPhotoQueue,
  findMatchingSiteLogPhoto,
  isAllowedSiteLogPhotoMime,
  uploadSingleSiteLogPhoto,
  validateSiteLogPhotoAsset,
  type SiteLogPhotoUploadClient,
} from '../src/screens/teamwork/site-log-photo-queue.ts';
import {
  MAX_CACHED_SITE_LOG_PHOTOS_PER_LOG,
  MAX_CACHED_SITE_LOGS_PER_PROJECT,
  MAX_CACHED_SITE_LOGS_PROJECTS,
  MAX_SITE_LOGS_CACHE_CHUNK_BYTES,
  bindSiteLogsCacheSessionWipe,
  computeSiteLogSummaryFromItems,
  createTeamworkSiteLogsCache,
  type CachedProjectSiteLogsSnapshot,
  type CachedSiteLogDetailSnapshot,
  type CachedSiteLogItem,
  type CachedSiteLogPhotoItem,
} from '../src/screens/teamwork/site-logs-cache.ts';
import {
  MAX_SITE_LOG_CREW_COUNT,
  MAX_SITE_LOG_PREVIEW_CACHE_BYTES,
  MAX_SITE_LOG_TITLE_LEN,
  SITE_LOG_ADVISOR_WINDOWS,
  SITE_LOG_LIST_LIMIT,
  SITE_LOG_STATUS_FILTERS,
  SITE_LOG_WEATHERS,
  adviseProjectSiteLogsOnServer,
  applyProjectSiteLogProposalOnServer,
  buildSiteLogPhotoUpdatePatch,
  buildSiteLogProposalIdempotencyActionKey,
  buildSiteLogProposalSignature,
  buildSiteLogUpdatePatch,
  canApplySiteLogProposal,
  canEditSiteLogItem,
  canManageSiteLogs,
  canShowSiteLogAdvisor,
  canWriteSiteLogs,
  classifySiteLogFatalAction,
  classifySiteLogsError,
  createProjectSiteLogOnServer,
  createScopedSiteLogsIdempotencyStore,
  createSiteLogAdvisorRequestFence,
  createSiteLogProjectGenerationFence,
  createSiteLogsActionLock,
  createSiteLogsSheetSessionController,
  deleteProjectSiteLogOnServer,
  deleteProjectSiteLogPhotoOnServer,
  evictSiteLogPreviewsOverBudget,
  fetchProjectSiteLogPhotoPreviewOnServer,
  filterProjectSiteLogs,
  hashSiteLogActionPayload,
  isEntityLevelSiteLogNotFoundCode,
  isProjectArchivedStatus,
  loadProjectSiteLogDetailFromServer,
  loadProjectSiteLogsFromServer,
  pairBeforeAfterPhotos,
  publishProjectSiteLogOnServer,
  purgeSiteLogsCacheOnError,
  selectPendingSiteLogPreviewIds,
  type SiteLogPreviewCacheEntry,
  shouldPurgeSiteLogsCacheForError,
  shouldRetainSiteLogIdempotencyKeyAfterError,
  siteLogAdvisorFallbackLabelKey,
  siteLogAdvisorFlagLabelKey,
  siteLogAdvisorPriorityLabelKey,
  siteLogAdvisorPriorityTone,
  siteLogAdvisorProposalKindLabelKey,
  siteLogPhotoKindLabelKey,
  siteLogPhotoKindTone,
  siteLogQueueErrorLabelKey,
  siteLogStatusLabelKey,
  siteLogStatusTone,
  siteLogWeatherLabelKey,
  siteLogWeatherTone,
  updateProjectSiteLogOnServer,
  updateProjectSiteLogPhotoOnServer,
  validateSiteLogCrewCount,
  validateSiteLogDate,
  validateSiteLogText,
  type SiteLogAdvisorApiResult,
  type SiteLogAdvisorFallbackReason,
  type SiteLogAdvisorFlagCode,
  type SiteLogAdvisorTaskProposal,
  type SiteLogsClient,
} from '../src/screens/teamwork/site-logs-model.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const PROJECT_2_ID = '01950000-0000-7000-8000-000000000502';
const LOG_1_ID = '01950000-0000-7000-8000-000000000601';
const LOG_2_ID = '01950000-0000-7000-8000-000000000602';
const PHOTO_1_ID = '01950000-0000-7000-8000-000000000701';
const PHOTO_2_ID = '01950000-0000-7000-8000-000000000702';
const PHOTO_3_ID = '01950000-0000-7000-8000-000000000703';
const TASK_1_ID = '01950000-0000-7000-8000-000000000901';
const IDEMP_1 = '01950000-0000-7000-8000-000000000991';
const IDEMP_2 = '01950000-0000-7000-8000-000000000992';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

function makePhoto(overrides: Partial<CachedSiteLogPhotoItem> = {}): CachedSiteLogPhotoItem {
  return {
    id: PHOTO_1_ID,
    projectId: PROJECT_1_ID,
    siteLogId: LOG_1_ID,
    photoKind: 'before',
    caption: 'Mat bang truoc khi do be tong',
    sortOrder: 0,
    filename: 'before-floor2.jpg',
    contentType: 'image/jpeg',
    sizeBytes: JPEG_BYTES.byteLength,
    sha256: 'a'.repeat(64),
    portalVisible: true,
    uploadedBy: USER_1_ID,
    uploadedByName: 'Minh',
    createdAt: '2026-12-24T08:00:00.000Z',
    ...overrides,
  };
}

function makeSiteLog(overrides: Partial<CachedSiteLogItem> = {}): CachedSiteLogItem {
  return {
    id: LOG_1_ID,
    projectId: PROJECT_1_ID,
    logDate: '2026-12-24',
    title: 'Do be tong san tang 2 khu B',
    summary: 'Tien do dat 100% ke hoach ngay',
    weather: 'sunny',
    crewCount: 14,
    workCompleted: 'Hoan thanh do be tong va bao duong be mat',
    blockers: 'Thieu 20 bao xi mang du phong (noi bo)',
    safetyNotes: 'Kiem tra gian giao khu vuc cau thang (noi bo)',
    status: 'draft',
    portalVisible: false,
    publishedAt: null,
    createdBy: USER_1_ID,
    createdByName: 'Minh',
    createdAt: '2026-12-24T07:30:00.000Z',
    updatedAt: '2026-12-24T09:00:00.000Z',
    photos: [makePhoto()],
    ...overrides,
  };
}

function makeProjectSnapshot(
  projectId: string,
  overrides: Partial<CachedProjectSiteLogsSnapshot> = {},
): CachedProjectSiteLogsSnapshot {
  const items = overrides.items ?? [makeSiteLog({ projectId })];
  return {
    projectId,
    projectName: `Du an ${projectId.slice(-3)}`,
    savedAt: 1_760_000_000_000,
    canManage: true,
    summary: computeSiteLogSummaryFromItems(items),
    items,
    truncated: false,
    ...overrides,
  };
}

function makeProposal(
  overrides: Partial<SiteLogAdvisorTaskProposal> = {},
): SiteLogAdvisorTaskProposal {
  return {
    id: 'prop-1',
    title: 'Bo sung vat tu xi mang du phong cho khu B',
    description: 'Xu ly vuong mac thieu vat tu duoc ghi nhan trong nhat ky ngay 2026-12-24.',
    kind: 'blocker',
    priority: 'high',
    siteLogIds: [LOG_1_ID],
    logDates: ['2026-12-24'],
    rationale: 'Nhat ky ngay 2026-12-24 bao thieu 20 bao xi mang du phong.',
    ...overrides,
  };
}

function makeAdvisorResult(
  overrides: Partial<SiteLogAdvisorApiResult> = {},
): SiteLogAdvisorApiResult {
  return {
    projectId: PROJECT_1_ID,
    projectName: 'Nha xuong Long An',
    asOfDate: '2026-12-24',
    windowDays: 7,
    fromDate: '2026-12-18',
    toDate: '2026-12-24',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.site_log_advisor',
    summary: 'Tuan qua da hoan thanh do be tong tang 2, con 1 vuong mac vat tu can theo doi.',
    stats: {
      windowDays: 7,
      logCount: 4,
      publishedCount: 3,
      portalVisibleCount: 2,
      totalCrewManDays: 52,
      avgCrewCount: 13,
      severeWeatherDays: 1,
      blockerLogCount: 1,
      safetyLogCount: 1,
      photoCount: 6,
      portalVisiblePhotoCount: 4,
      beforePhotoCount: 2,
      afterPhotoCount: 2,
      openTaskCount: 3,
    },
    highlights: ['Hoan thanh san tang 2 khu B', '2 cap anh truoc/sau da dong bo'],
    workCompletedSummary: 'Do be tong san tang 2 va lap dat co pha.',
    weatherCrewImpact: '1 ngay mua lon, trung binh 13 nhan cong/ngay.',
    photoEvidenceSummary: '6 anh hien truong (2 truoc, 2 sau).',
    clientUpdateDraft:
      'Kinh gui Quy khach hang, trong tuan qua doi ngu da hoan thanh do be tong san tang 2 dung tien do.',
    taskProposals: [makeProposal()],
    verifiedFlagCodes: ['BLOCKERS_REPORTED', 'SAFETY_NOTES_REPORTED'],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function makeFakeSiteLogsClient(
  overrides: Partial<SiteLogsClient['projects']['siteLogs']> = {},
): SiteLogsClient {
  const defaultLog = makeSiteLog();
  return {
    projects: {
      siteLogs: {
        list: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          items: [defaultLog],
          summary: computeSiteLogSummaryFromItems([defaultLog]),
          canManage: true,
        })),
        get: vi.fn(async () => ({
          siteLog: defaultLog,
          canEdit: true,
          canManage: true,
        })),
        create: vi.fn(async () => ({
          siteLog: defaultLog,
          summary: computeSiteLogSummaryFromItems([defaultLog]),
        })),
        update: vi.fn(async () => ({
          siteLog: defaultLog,
          summary: computeSiteLogSummaryFromItems([defaultLog]),
        })),
        publish: vi.fn(async () => ({
          siteLog: makeSiteLog({
            status: 'published',
            portalVisible: true,
            publishedAt: '2026-12-24T10:00:00.000Z',
          }),
          summary: computeSiteLogSummaryFromItems([
            makeSiteLog({ status: 'published', portalVisible: true }),
          ]),
        })),
        delete: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          siteLogId: LOG_1_ID,
          deleted: true,
          storageKeys: [],
          summary: computeSiteLogSummaryFromItems([]),
        })),
        photoUpdate: vi.fn(async () => ({
          photo: makePhoto({ caption: 'Updated caption', portalVisible: false }),
        })),
        photoDelete: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          siteLogId: LOG_1_ID,
          photoId: PHOTO_1_ID,
          deleted: true,
          storageKey: 'org/key',
        })),
        advisor: vi.fn(async () => makeAdvisorResult()),
        applyProposal: vi.fn(async () => ({
          taskId: TASK_1_ID,
          siteLogIds: [LOG_1_ID],
          tainted: true as const,
        })),
        ...overrides,
      },
    },
  };
}

function makePhotoUploadClient(photos: CachedSiteLogPhotoItem[] = []): SiteLogPhotoUploadClient {
  return {
    projects: {
      siteLogs: {
        get: vi.fn(async () => ({
          siteLog: makeSiteLog({ photos }),
          canEdit: true,
          canManage: true,
        })),
      },
    },
  };
}

function makeBlobPort(bytesByUri: Record<string, Uint8Array>): ReceiptBlobPort {
  return {
    async readBytes(uri) {
      const data = bytesByUri[uri];
      if (!data) throw new Error('ENOENT');
      return data;
    },
  };
}

// ============================================================================
// 1. Validation, Patch Diffing & Role / Archived Gating
// ============================================================================

describe('site-logs-model validation, diffing, and role/archived gating', () => {
  it('validates YYYY-MM-DD calendar dates strictly including leap years', () => {
    expect(validateSiteLogDate('2026-12-24')).toBe('2026-12-24');
    expect(validateSiteLogDate(' 2024-02-29 ')).toBe('2024-02-29');
    expect(validateSiteLogDate('2026-02-29')).toBeNull();
    expect(validateSiteLogDate('2026-02-30')).toBeNull();
    expect(validateSiteLogDate('2026-13-01')).toBeNull();
    expect(validateSiteLogDate('24-12-2026')).toBeNull();
    expect(validateSiteLogDate('')).toBeNull();
  });

  it('validates crew count integer bounds 0..10000', () => {
    expect(validateSiteLogCrewCount('')).toBe(0);
    expect(validateSiteLogCrewCount('0')).toBe(0);
    expect(validateSiteLogCrewCount('25')).toBe(25);
    expect(validateSiteLogCrewCount(MAX_SITE_LOG_CREW_COUNT)).toBe(MAX_SITE_LOG_CREW_COUNT);
    expect(validateSiteLogCrewCount('-1')).toBeNull();
    expect(validateSiteLogCrewCount('10001')).toBeNull();
    expect(validateSiteLogCrewCount('12.5')).toBeNull();
    expect(validateSiteLogCrewCount('12a')).toBeNull();
    expect(validateSiteLogCrewCount(12.5)).toBeNull();
  });

  it('validates required/optional text lengths and rejects control characters', () => {
    expect(validateSiteLogText('  Do be tong  ', MAX_SITE_LOG_TITLE_LEN, true)).toEqual({
      ok: true,
      value: 'Do be tong',
    });
    expect(validateSiteLogText('   ', MAX_SITE_LOG_TITLE_LEN, true)).toEqual({
      ok: false,
      reason: 'empty',
    });
    expect(validateSiteLogText('   ', MAX_SITE_LOG_TITLE_LEN, false)).toEqual({
      ok: true,
      value: '',
    });
    expect(
      validateSiteLogText('a'.repeat(MAX_SITE_LOG_TITLE_LEN + 1), MAX_SITE_LOG_TITLE_LEN, true),
    ).toEqual({
      ok: false,
      reason: 'too_long',
    });
    expect(validateSiteLogText('Dong 1\nDong 2\tOK', MAX_SITE_LOG_TITLE_LEN, true)).toEqual({
      ok: true,
      value: 'Dong 1\nDong 2\tOK',
    });
    expect(validateSiteLogText('Bad\u0000Nul', MAX_SITE_LOG_TITLE_LEN, true)).toEqual({
      ok: false,
      reason: 'control_chars',
    });
  });

  it('computes minimal update patch and restricts portalVisible toggle to managers on published logs', () => {
    const baseline = makeSiteLog({ status: 'draft', portalVisible: false });
    const unchanged = buildSiteLogUpdatePatch(
      baseline,
      {
        logDate: baseline.logDate,
        title: baseline.title,
        weather: baseline.weather,
        crewCount: baseline.crewCount,
        summary: baseline.summary,
        workCompleted: baseline.workCompleted,
        blockers: baseline.blockers,
        safetyNotes: baseline.safetyNotes,
        portalVisible: true,
      },
      true,
    );
    expect(unchanged.hasChanges).toBe(false);
    expect(unchanged.patch).toEqual({});

    const published = makeSiteLog({ status: 'published', portalVisible: false });
    const memberEdit = buildSiteLogUpdatePatch(
      published,
      {
        logDate: published.logDate,
        title: 'Updated title',
        weather: 'rainy',
        crewCount: 20,
        summary: published.summary,
        workCompleted: published.workCompleted,
        blockers: published.blockers,
        safetyNotes: published.safetyNotes,
        portalVisible: true,
      },
      false,
    );
    expect(memberEdit.hasChanges).toBe(true);
    expect(memberEdit.patch).toEqual({ title: 'Updated title', weather: 'rainy', crewCount: 20 });

    const managerEdit = buildSiteLogUpdatePatch(
      published,
      {
        logDate: published.logDate,
        title: published.title,
        weather: published.weather,
        crewCount: published.crewCount,
        summary: published.summary,
        workCompleted: published.workCompleted,
        blockers: published.blockers,
        safetyNotes: published.safetyNotes,
        portalVisible: true,
      },
      true,
    );
    expect(managerEdit.hasChanges).toBe(true);
    expect(managerEdit.patch).toEqual({ portalVisible: true });
  });

  it('enforces viewer hiding for advisor and read-only gating for archived projects', () => {
    expect(isProjectArchivedStatus('archived')).toBe(true);
    expect(isProjectArchivedStatus('active')).toBe(false);

    expect(canWriteSiteLogs(true, 'active')).toBe(true);
    expect(canWriteSiteLogs(true, 'archived')).toBe(false);
    expect(canWriteSiteLogs(false, 'active')).toBe(false);

    expect(canManageSiteLogs(true, 'active')).toBe(true);
    expect(canManageSiteLogs(true, 'archived')).toBe(false);

    const draftLog = makeSiteLog({ status: 'draft' });
    const pubLog = makeSiteLog({ status: 'published' });
    expect(canEditSiteLogItem(draftLog, true, false, 'active')).toBe(true);
    expect(canEditSiteLogItem(pubLog, true, false, 'active')).toBe(false);
    expect(canEditSiteLogItem(pubLog, true, true, 'active')).toBe(true);
    expect(canEditSiteLogItem(pubLog, true, true, 'archived')).toBe(false);

    expect(canShowSiteLogAdvisor(false, false)).toBe(false);
    expect(canShowSiteLogAdvisor(true, false)).toBe(true);
    expect(canShowSiteLogAdvisor(false, true)).toBe(true);

    expect(canApplySiteLogProposal(true, false, 'active')).toBe(true);
    expect(canApplySiteLogProposal(true, true, 'archived')).toBe(false);
    expect(canApplySiteLogProposal(false, false, 'active')).toBe(false);
  });
});

// ============================================================================
// 2. All 10 Backend RPC Wrappers & Optimistic Concurrency
// ============================================================================

describe('site-logs-model RPC wrappers', () => {
  it('loads site logs list and flags truncated when summary exceeds returned items', async () => {
    const log = makeSiteLog();
    const client = makeFakeSiteLogsClient({
      list: vi.fn(async () => ({
        projectId: PROJECT_1_ID,
        items: [log],
        summary: {
          totalLogs: 60,
          publishedCount: 40,
          portalVisibleCount: 20,
          photoCount: 100,
          beforeCount: 30,
          afterCount: 30,
        },
        canManage: true,
      })),
    });

    const out = await loadProjectSiteLogsFromServer(client, {
      projectId: PROJECT_1_ID,
      projectName: 'Nha xuong Long An',
      status: 'published',
      now: () => 1_760_000_001_000,
    });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.value.truncated).toBe(true);
      expect(out.value.savedAt).toBe(1_760_000_001_000);
      expect(out.value.items).toHaveLength(1);
    }
    expect(client.projects.siteLogs.list).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      status: 'published',
      limit: SITE_LOG_LIST_LIMIT,
    });
  });

  it('loads site log detail with photos and edit permissions', async () => {
    const client = makeFakeSiteLogsClient();
    const out = await loadProjectSiteLogDetailFromServer(client, {
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      now: () => 1_760_000_002_000,
    });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.value.siteLog.id).toBe(LOG_1_ID);
      expect(out.value.canEdit).toBe(true);
      expect(out.value.canManage).toBe(true);
    }
  });

  it('creates site log forcing portalVisible=false on draft and classifies 409 date conflict', async () => {
    const client = makeFakeSiteLogsClient();
    const created = await createProjectSiteLogOnServer(client, {
      projectId: PROJECT_1_ID,
      logDate: '2026-12-24',
      title: '  Do be tong  ',
      weather: 'sunny',
      crewCount: 10,
      status: 'draft',
      portalVisible: true,
      idempotencyKey: IDEMP_1,
    });
    expect(created.ok).toBe(true);
    expect(client.projects.siteLogs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Do be tong',
        status: 'draft',
        portalVisible: false,
        idempotencyKey: IDEMP_1,
      }),
    );

    const conflictClient = makeFakeSiteLogsClient({
      create: vi.fn(async () => {
        throw Object.assign(new Error('duplicate date'), {
          status: 409,
          code: 'PROJECT_SITE_LOG_DATE_EXISTS',
        });
      }),
    });
    const dup = await createProjectSiteLogOnServer(conflictClient, {
      projectId: PROJECT_1_ID,
      logDate: '2026-12-24',
      title: 'Duplicate',
      weather: 'sunny',
      crewCount: 5,
      idempotencyKey: IDEMP_2,
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.kind).toBe('conflict');
      expect(dup.code).toBe('PROJECT_SITE_LOG_DATE_EXISTS');
    }
  });

  it('updates, publishes with expectedUpdatedAt, forces portalVisible=false on unpublish, and handles 409 CONFLICT', async () => {
    const client = makeFakeSiteLogsClient();

    const upd = await updateProjectSiteLogOnServer(client, {
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      title: 'Updated log title',
      crewCount: 16,
      idempotencyKey: IDEMP_1,
    });
    expect(upd.ok).toBe(true);
    expect(client.projects.siteLogs.update).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      title: 'Updated log title',
      crewCount: 16,
      idempotencyKey: IDEMP_1,
    });

    const pub = await publishProjectSiteLogOnServer(client, {
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      status: 'published',
      portalVisible: true,
      expectedUpdatedAt: '2026-12-24T09:00:00.000Z',
      idempotencyKey: IDEMP_1,
    });
    expect(pub.ok).toBe(true);
    expect(client.projects.siteLogs.publish).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      status: 'published',
      portalVisible: true,
      expectedUpdatedAt: '2026-12-24T09:00:00.000Z',
      idempotencyKey: IDEMP_1,
    });

    await publishProjectSiteLogOnServer(client, {
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      status: 'draft',
      portalVisible: true,
      expectedUpdatedAt: '2026-12-24T09:00:00.000Z',
      idempotencyKey: IDEMP_2,
    });
    expect(client.projects.siteLogs.publish).toHaveBeenLastCalledWith({
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      status: 'draft',
      portalVisible: false,
      expectedUpdatedAt: '2026-12-24T09:00:00.000Z',
      idempotencyKey: IDEMP_2,
    });

    const staleClient = makeFakeSiteLogsClient({
      publish: vi.fn(async () => {
        throw Object.assign(new Error('stale updatedAt'), { status: 409, code: 'CONFLICT' });
      }),
    });
    const stale = await publishProjectSiteLogOnServer(staleClient, {
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      status: 'published',
      expectedUpdatedAt: '2026-12-24T08:00:00.000Z',
      idempotencyKey: IDEMP_2,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.kind).toBe('conflict');
      expect(stale.code).toBe('CONFLICT');
    }
  });

  it('deletes site log, updates photo metadata, and deletes photo', async () => {
    const client = makeFakeSiteLogsClient();
    const del = await deleteProjectSiteLogOnServer(client, {
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      idempotencyKey: IDEMP_1,
    });
    expect(del.ok).toBe(true);

    const photoUpd = await updateProjectSiteLogPhotoOnServer(client, {
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      photoId: PHOTO_1_ID,
      photoKind: 'after',
      caption: '  Sau khi hoan thien  ',
      portalVisible: true,
      idempotencyKey: IDEMP_1,
    });
    expect(photoUpd.ok).toBe(true);
    expect(client.projects.siteLogs.photoUpdate).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      photoId: PHOTO_1_ID,
      photoKind: 'after',
      caption: 'Sau khi hoan thien',
      portalVisible: true,
      idempotencyKey: IDEMP_1,
    });

    const photoDel = await deleteProjectSiteLogPhotoOnServer(client, {
      projectId: PROJECT_1_ID,
      siteLogId: LOG_1_ID,
      photoId: PHOTO_1_ID,
      idempotencyKey: IDEMP_2,
    });
    expect(photoDel.ok).toBe(true);
  });

  it('calls click-only advisor and enforces viewer/archived/stale guards on applyProposal', async () => {
    const client = makeFakeSiteLogsClient();
    for (const w of SITE_LOG_ADVISOR_WINDOWS) {
      const res = await adviseProjectSiteLogsOnServer(client, {
        projectId: PROJECT_1_ID,
        windowDays: w,
        locale: 'vi',
      });
      expect(res.ok).toBe(true);
    }

    const proposal = makeProposal();
    const key1 = buildSiteLogProposalIdempotencyActionKey(PROJECT_1_ID, proposal);
    const key2 = buildSiteLogProposalIdempotencyActionKey(
      PROJECT_1_ID,
      makeProposal({ title: '  BO SUNG   vat tu xi mang du phong cho khu B ' }),
    );
    expect(key1).toBe(key2);
    expect(buildSiteLogProposalSignature(proposal)).toContain('blocker');

    // Archived project refuses without calling server
    const archivedOut = await applyProjectSiteLogProposalOnServer(client, {
      projectId: PROJECT_1_ID,
      proposal,
      canApply: true,
      isArchived: true,
      idempotencyKey: IDEMP_1,
    });
    expect(archivedOut.ok).toBe(false);
    if (!archivedOut.ok) expect(archivedOut.code).toBe('PROJECT_ARCHIVED');
    expect(client.projects.siteLogs.applyProposal).not.toHaveBeenCalled();

    // Viewer refuses without calling server
    const viewerOut = await applyProjectSiteLogProposalOnServer(client, {
      projectId: PROJECT_1_ID,
      proposal,
      canApply: false,
      isArchived: false,
      idempotencyKey: IDEMP_1,
    });
    expect(viewerOut.ok).toBe(false);
    if (!viewerOut.ok) expect(viewerOut.kind).toBe('forbidden');
    expect(client.projects.siteLogs.applyProposal).not.toHaveBeenCalled();

    // Stale scope refuses without calling server
    const staleOut = await applyProjectSiteLogProposalOnServer(client, {
      projectId: PROJECT_1_ID,
      proposal,
      canApply: true,
      isArchived: false,
      idempotencyKey: IDEMP_1,
      isScopeCurrent: () => false,
    });
    expect(staleOut.ok).toBe(false);
    if (!staleOut.ok) expect(staleOut.code).toBe('STALE_ADVISOR_SCOPE');
    expect(client.projects.siteLogs.applyProposal).not.toHaveBeenCalled();

    // Valid apply hits server once with deterministic payload + idempotencyKey
    const applied = await applyProjectSiteLogProposalOnServer(client, {
      projectId: PROJECT_1_ID,
      proposal,
      canApply: true,
      isArchived: false,
      idempotencyKey: IDEMP_1,
      isScopeCurrent: () => true,
    });
    expect(applied.ok).toBe(true);
    expect(client.projects.siteLogs.applyProposal).toHaveBeenCalledTimes(1);
    expect(client.projects.siteLogs.applyProposal).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      title: proposal.title,
      description: proposal.description,
      kind: proposal.kind,
      priority: proposal.priority,
      siteLogIds: proposal.siteLogIds,
      idempotencyKey: IDEMP_1,
    });
  });
});

// ============================================================================
// 3. Cross-Project & Async Staleness Fences + Fatal Error Classification
// ============================================================================

describe('cross-project staleness fences, action lock, and fatal error classification', () => {
  it('binds async loads, errors, and uploads to (scopeKey, projectId, runGeneration)', () => {
    const fence = createSiteLogProjectGenerationFence();
    const tokenA = fence.bind('orgA|u1', PROJECT_1_ID);
    expect(fence.isCurrent(tokenA)).toBe(true);

    const tokenB = fence.bind('orgA|u1', PROJECT_2_ID);
    expect(fence.isCurrent(tokenA)).toBe(false);
    expect(fence.isCurrent(tokenB)).toBe(true);

    const tokenB2 = fence.bind('orgA|u1', PROJECT_2_ID);
    expect(fence.isCurrent(tokenB)).toBe(false);
    expect(fence.isCurrent(tokenB2)).toBe(true);

    fence.invalidate();
    expect(fence.isCurrent(tokenB2)).toBe(false);
    expect(fence.current()).toBeNull();
  });

  it('invalidates in-flight advisor requests across window or project changes', () => {
    const fence = createSiteLogAdvisorRequestFence();
    const scope7 = { orgId: ORG_A_ID, projectId: PROJECT_1_ID, windowDays: 7 as const };
    const scope14 = { orgId: ORG_A_ID, projectId: PROJECT_1_ID, windowDays: 14 as const };
    const seq1 = fence.begin(scope7);
    expect(fence.isCurrent(seq1, scope7)).toBe(true);
    expect(fence.isCurrent(seq1, scope14)).toBe(false);

    const seq2 = fence.begin(scope14);
    expect(fence.isCurrent(seq1, scope7)).toBe(false);
    expect(fence.isCurrent(seq2, scope14)).toBe(true);

    fence.invalidate();
    expect(fence.isCurrent(seq2, scope14)).toBe(false);
  });

  it('classifies fatal error actions precisely by source without cross-project leaks', () => {
    expect(classifySiteLogFatalAction({ kind: 'mfa', code: 'MFA_REQUIRED' }, 'list')).toBe('mfa');
    expect(
      classifySiteLogFatalAction(
        { kind: 'not-found', code: 'PROJECT_SITE_LOG_PHOTO_NOT_FOUND' },
        'preview',
      ),
    ).toBe('preview-only');
    expect(classifySiteLogFatalAction({ kind: 'forbidden', code: 'FORBIDDEN' }, 'mutation')).toBe(
      'refresh-permissions',
    );
    expect(classifySiteLogFatalAction({ kind: 'forbidden', code: 'FORBIDDEN' }, 'advisor')).toBe(
      'refresh-permissions',
    );
    expect(classifySiteLogFatalAction({ kind: 'forbidden', code: 'FORBIDDEN' }, 'list')).toBe(
      'clear-all',
    );
    expect(classifySiteLogFatalAction({ kind: 'auth', code: 'UNAUTHORIZED' }, 'detail')).toBe(
      'clear-all',
    );
    expect(
      classifySiteLogFatalAction({ kind: 'module-disabled', code: 'MODULE_OFF' }, 'list'),
    ).toBe('clear-all');
    expect(
      classifySiteLogFatalAction({ kind: 'not-found', code: 'PROJECT_SITE_LOG_NOT_FOUND' }, 'detail'),
    ).toBe('drop-log');
    expect(
      classifySiteLogFatalAction(
        { kind: 'not-found', code: 'PROJECT_SITE_LOG_PHOTO_NOT_FOUND' },
        'mutation',
      ),
    ).toBe('drop-photo');
    expect(classifySiteLogFatalAction({ kind: 'not-found', code: 'NOT_FOUND' }, 'list')).toBe(
      'clear-all',
    );
    expect(classifySiteLogFatalAction({ kind: 'offline', code: null }, 'list')).toBe('none');

    expect(isEntityLevelSiteLogNotFoundCode('PROJECT_SITE_LOG_NOT_FOUND')).toBe(true);
    expect(isEntityLevelSiteLogNotFoundCode('PROJECT_SITE_LOG_PHOTO_NOT_FOUND')).toBe(true);
    expect(isEntityLevelSiteLogNotFoundCode('PROJECT_NOT_FOUND')).toBe(false);

    expect(shouldPurgeSiteLogsCacheForError('auth')).toBe(true);
    expect(shouldPurgeSiteLogsCacheForError('mfa')).toBe(true);
    expect(shouldPurgeSiteLogsCacheForError('module-disabled')).toBe(true);
    expect(shouldPurgeSiteLogsCacheForError('forbidden')).toBe(true);
    expect(shouldPurgeSiteLogsCacheForError('offline')).toBe(false);

    expect(shouldRetainSiteLogIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainSiteLogIdempotencyKeyAfterError('unknown')).toBe(true);
    expect(shouldRetainSiteLogIdempotencyKeyAfterError('conflict')).toBe(false);
  });

  it('enforces single-flight action lock and scoped idempotency store isolation', async () => {
    const lock = createSiteLogsActionLock();
    let release!: () => void;
    const p1 = lock.run(
      () =>
        new Promise<string>((resolve) => {
          release = () => resolve('done');
        }),
    );
    expect(lock.isBusy()).toBe(true);
    const p2 = await lock.run(async () => 'skipped');
    expect(p2).toBeNull();
    release();
    expect(await p1).toBe('done');
    expect(lock.isBusy()).toBe(false);

    const idemp = createScopedSiteLogsIdempotencyStore();
    const crypto = counterCrypto();
    const k1 = idemp.getOrCreate('orgA|u1', 'create', crypto);
    const k1Again = idemp.getOrCreate('orgA|u1', 'create', crypto);
    const kOrgB = idemp.getOrCreate('orgB|u1', 'create', crypto);
    expect(k1).toBe(k1Again);
    expect(k1).not.toBe(kOrgB);
    idemp.clearScope('orgA|u1');
    expect(idemp.getOrCreate('orgA|u1', 'create', crypto)).not.toBe(k1);
    idemp.clearAll();
  });

  it('classifies module-disabled, validation, and offline errors accurately', () => {
    const modOff = classifySiteLogsError({
      status: 403,
      code: 'MODULE_OFF',
      data: { module: 'projects' },
      message: 'Projects disabled',
    });
    expect(modOff).toEqual({
      ok: false,
      kind: 'module-disabled',
      code: 'MODULE_OFF',
      message: 'Projects disabled',
      module: 'projects',
    });

    const net = classifySiteLogsError(new TypeError('Network request failed'));
    expect(net.kind).toBe('offline');
  });
});

// ============================================================================
// 4. Scoped Keychain Cache, LRU, Epoch Fencing & Org-Switch/Sign-Out Wipe
// ============================================================================

describe('site-logs-cache scoped Keychain storage, LRU, and wipe hooks', () => {
  it('persists chunked snapshots safely across projects, isolates tenants, and evicts LRU', async () => {
    const kv = memoryStore();
    const cache = createTeamworkSiteLogsCache(kv);
    const scopeA = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const scopeB = { serverUrl: SERVER, orgId: ORG_B_ID, orgSlug: 'cong-ty-b', userId: USER_1_ID };
    const scopeUser2 = {
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'cong-ty-a',
      userId: USER_2_ID,
    };

    const projectIds = [
      '01950000-0000-7000-8000-000000000511',
      '01950000-0000-7000-8000-000000000512',
      '01950000-0000-7000-8000-000000000513',
      '01950000-0000-7000-8000-000000000514',
      '01950000-0000-7000-8000-000000000515',
    ];
    for (let i = 0; i < projectIds.length; i += 1) {
      await cache.saveProject(
        scopeA,
        makeProjectSnapshot(projectIds[i]!, {
          savedAt: 1_760_000_000_000 + i * 1000,
          items: [
            makeSiteLog({
              projectId: projectIds[i]!,
              summary: 'X'.repeat(500),
            }),
          ],
        }),
      );
    }

    const encoder = new TextEncoder();
    for (const [k, v] of kv.data.entries()) {
      if (k.startsWith('ludy.teamwork.siteLogs.v1.')) {
        expect(encoder.encode(v).byteLength).toBeLessThanOrEqual(MAX_SITE_LOGS_CACHE_CHUNK_BYTES);
      }
    }

    const loadedA = await cache.load(scopeA);
    expect(loadedA).not.toBeNull();
    expect(loadedA?.projects).toHaveLength(MAX_CACHED_SITE_LOGS_PROJECTS);
    expect(loadedA?.projects.some((p) => p.projectId === projectIds[0])).toBe(false);
    expect(loadedA?.projects[0]?.projectId).toBe(projectIds[4]);

    expect(await cache.load(scopeB)).toBeNull();
    expect(await cache.load(scopeUser2)).toBeNull();

    const bySlug = await cache.loadByVerifiedSlug(SERVER, 'cong-ty-a', USER_1_ID);
    expect(bySlug?.orgId).toBe(ORG_A_ID);
    expect(await cache.loadByVerifiedSlug(SERVER, 'cong-ty-a', USER_2_ID)).toBeNull();
  });

  it('saves site log detail preserving truncated server summary, drops entity on 404, and purges on auth error', async () => {
    const kv = memoryStore();
    const cache = createTeamworkSiteLogsCache(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };

    const log1 = makeSiteLog({ id: LOG_1_ID });
    const log2 = makeSiteLog({ id: LOG_2_ID, logDate: '2026-12-23', title: 'Ngay hom qua' });
    await cache.saveProject(
      scope,
      makeProjectSnapshot(PROJECT_1_ID, {
        items: [log1, log2],
        truncated: true,
        summary: {
          totalLogs: 120,
          publishedCount: 90,
          portalVisibleCount: 40,
          photoCount: 250,
          beforeCount: 80,
          afterCount: 80,
        },
      }),
    );

    const updatedPhoto = makePhoto({ id: PHOTO_2_ID, photoKind: 'after', caption: 'Sau do be tong' });
    const detail: CachedSiteLogDetailSnapshot = {
      siteLog: makeSiteLog({ id: LOG_1_ID, photos: [makePhoto(), updatedPhoto] }),
      canEdit: true,
      canManage: true,
      savedAt: 1_760_000_010_000,
    };
    await cache.saveSiteLogDetail(scope, PROJECT_1_ID, detail);

    const afterDetail = await cache.load(scope);
    const proj = afterDetail?.projects.find((p) => p.projectId === PROJECT_1_ID);
    expect(proj?.items.find((i) => i.id === LOG_1_ID)?.photos).toHaveLength(2);
    // Truncated server summary must be preserved instead of overwritten by loaded item count
    expect(proj?.summary.totalLogs).toBe(120);

    // Entity-level 404 drops only LOG_1_ID, keeping LOG_2_ID intact
    await purgeSiteLogsCacheOnError(cache, scope, PROJECT_1_ID, 'not-found', {
      code: 'PROJECT_SITE_LOG_NOT_FOUND',
      siteLogId: LOG_1_ID,
    });
    const afterDrop = await cache.load(scope);
    expect(
      afterDrop?.projects.find((p) => p.projectId === PROJECT_1_ID)?.items.map((i) => i.id),
    ).toEqual([LOG_2_ID]);

    // Auth error purges full scope
    await purgeSiteLogsCacheOnError(cache, scope, PROJECT_1_ID, 'auth');
    expect(await cache.load(scope)).toBeNull();
  });

  it('rejects stale epoch writes and wipes on sign-out, lock, org switch, and disconnectDeviceAndWipe', async () => {
    const kv = memoryStore();
    const cache = createTeamworkSiteLogsCache(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };

    const epochBeforeClear = cache.epoch();
    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(epochBeforeClear);

    await cache.saveProject(scope, makeProjectSnapshot(PROJECT_1_ID), {
      expectedEpoch: epochBeforeClear,
    });
    expect(await cache.load(scope)).toBeNull();

    let curState: SessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: 'cong-ty-a',
    };
    let boundUid: string | null = USER_1_ID;
    const listeners = new Set<() => void>();
    const onWipe = vi.fn();
    const unsub = bindSiteLogsCacheSessionWipe(
      {
        state: () => curState,
        boundUserId: () => boundUid,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      cache,
      onWipe,
    );

    await cache.saveProject(scope, makeProjectSnapshot(PROJECT_1_ID));
    expect(await cache.load(scope)).not.toBeNull();

    curState = { status: 'active', serverUrl: SERVER, orgSlug: 'cong-ty-b' };
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 10));
    expect(onWipe).toHaveBeenCalledTimes(1);
    expect(await cache.load(scope)).toBeNull();

    boundUid = USER_2_ID;
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 10));
    expect(onWipe).toHaveBeenCalledTimes(2);
    unsub();

    const clearSiteLogsCache = vi.fn(async () => undefined);
    const clearSiteLogPhotoQueue = vi.fn(async () => undefined);
    await wipeLocalMobileData({
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkSiteLogsCache: clearSiteLogsCache,
      clearTeamworkSiteLogPhotoQueue: clearSiteLogPhotoQueue,
      clearDeploymentAi: vi.fn(),
    });
    expect(clearSiteLogsCache).toHaveBeenCalledTimes(1);
    expect(clearSiteLogPhotoQueue).toHaveBeenCalledTimes(1);

    const signOut = vi.fn(async () => undefined);
    await disconnectDeviceAndWipe({
      signOut,
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkSiteLogsCache: clearSiteLogsCache,
      clearTeamworkSiteLogPhotoQueue: clearSiteLogPhotoQueue,
      clearDeploymentAi: vi.fn(),
    });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(clearSiteLogsCache).toHaveBeenCalledTimes(2);
    expect(clearSiteLogPhotoQueue).toHaveBeenCalledTimes(2);
  });
});

// ============================================================================
// 5. Offline Field Photo Queue & Single-Flight Upload Controller
// ============================================================================

describe('site-log-photo-queue validation, offline persistence, retry/4xx stop & reconciliation', () => {
  it('enforces strict PNG/JPEG/WebP <= 10 MiB validation and blocks unsafe/spoofed files', () => {
    expect(SITE_LOG_PHOTO_ALLOWED_MIMES).toEqual(['image/png', 'image/jpeg', 'image/webp']);
    expect(isAllowedSiteLogPhotoMime('image/png')).toBe(true);
    expect(isAllowedSiteLogPhotoMime('image/jpeg')).toBe(true);
    expect(isAllowedSiteLogPhotoMime('image/webp')).toBe(true);
    expect(isAllowedSiteLogPhotoMime('application/pdf')).toBe(false);
    expect(isAllowedSiteLogPhotoMime('image/svg+xml')).toBe(false);

    expect(
      validateSiteLogPhotoAsset({
        uri: 'file:///var/mobile/photo.png',
        filename: 'photo.png',
        mimeType: 'image/png',
        sizeBytes: PNG_BYTES.byteLength,
        bytes: PNG_BYTES,
      }),
    ).toMatchObject({ ok: true, value: { mimeType: 'image/png' } });

    expect(
      validateSiteLogPhotoAsset({
        uri: 'file:///var/mobile/photo.webp',
        filename: 'photo.webp',
        mimeType: 'image/webp',
        sizeBytes: WEBP_BYTES.byteLength,
        bytes: WEBP_BYTES,
      }),
    ).toMatchObject({ ok: true, value: { mimeType: 'image/webp' } });

    expect(
      validateSiteLogPhotoAsset({
        uri: 'file:///var/mobile/doc.pdf',
        filename: 'doc.pdf',
        mimeType: 'application/pdf',
        sizeBytes: PDF_BYTES.byteLength,
        bytes: PDF_BYTES,
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    expect(
      validateSiteLogPhotoAsset({
        uri: 'file:///var/mobile/evil.png',
        filename: 'evil.png',
        mimeType: 'image/png',
        sizeBytes: SVG_BYTES.byteLength,
        bytes: SVG_BYTES,
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    expect(
      validateSiteLogPhotoAsset({
        uri: 'file:///var/mobile/huge.jpg',
        filename: 'huge.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: MAX_SITE_LOG_PHOTO_UPLOAD_BYTES + 1,
      }),
    ).toEqual({ ok: false, reason: 'too_large' });

    expect(
      validateSiteLogPhotoAsset({
        uri: 'file:///var/mobile/empty.jpg',
        filename: 'empty.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 0,
      }),
    ).toEqual({ ok: false, reason: 'empty' });

    expect(
      validateSiteLogPhotoAsset({
        uri: 'https://evil.example.com/photo.jpg',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 100,
      }),
    ).toEqual({ ok: false, reason: 'invalid_source' });
  });

  it('queues offline, deduplicates by SHA-256, enforces 20/log limit, and reports peekPendingCount', async () => {
    const kv = memoryStore();
    const store = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const crypto = counterCrypto();
    const controller = createSiteLogPhotoUploadController({
      store,
      crypto,
      createClient: () => makePhotoUploadClient([]),
      blobPort: makeBlobPort({ 'file:///var/mobile/p1.png': PNG_BYTES }),
      fetchFn: vi.fn(async () => new Response('{}', { status: 201 })),
      getAccessToken: async () => 'tok-1',
      now: () => 1_760_000_000_000,
    });

    const first = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'before',
        caption: 'Truoc do be tong',
        portalVisible: true,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/p1.png',
          filename: 'p1.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
          bytes: PNG_BYTES,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.deduplicated).toBe(false);
      expect(first.items).toHaveLength(1);
    }
    expect(
      await controller.peekPendingCount({
        serverUrl: SERVER,
        orgSlug: 'cong-ty-a',
        userId: USER_1_ID,
      }),
    ).toBe(1);
    expect(
      await controller.peekPendingCount({
        serverUrl: SERVER,
        orgSlug: 'cong-ty-b',
        userId: USER_1_ID,
      }),
    ).toBe(0);

    const dup = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'before',
        asset: {
          uri: 'file:///var/mobile/p1.png',
          filename: 'p1-copy.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
          bytes: PNG_BYTES,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.deduplicated).toBe(true);

    const limitHit = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'after',
        existingServerPhotoCount: MAX_SITE_LOG_PHOTOS_PER_LOG - 1,
        asset: {
          uri: 'file:///var/mobile/p2.jpg',
          filename: 'p2.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
          bytes: JPEG_BYTES,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(limitHit).toEqual({ ok: false, reason: 'photo_limit' });

    const encoder = new TextEncoder();
    for (const [k, v] of kv.data.entries()) {
      if (k.startsWith('ludy.teamwork.siteLogPhotoQueue.v1.')) {
        expect(encoder.encode(v).byteLength).toBeLessThanOrEqual(MAX_SITE_LOG_PHOTO_CHUNK_BYTES);
      }
    }

    await controller.clearAll();
    expect(
      await controller.peekPendingCount({
        serverUrl: SERVER,
        orgSlug: 'cong-ty-a',
        userId: USER_1_ID,
      }),
    ).toBe(0);
  });

  it('uploads raw binary bytes with explicit metadata headers, retries 503 with backoff, and succeeds on manual retry', async () => {
    const kv = memoryStore();
    const store = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const nowMs = 1_760_000_000_000;
    let callCount = 0;
    let seenContentType = '';
    let seenFileName = '';
    let seenKind = '';
    let seenCaption = '';
    let seenPortal = '';
    let seenBodyIsBytes = false;

    const uploadedPhoto = makePhoto({
      id: PHOTO_2_ID,
      contentType: 'image/png',
      sizeBytes: PNG_BYTES.byteLength,
    });

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      const headers = new Headers(init?.headers);
      seenContentType = headers.get('content-type') ?? '';
      seenFileName = headers.get('x-file-name') ?? '';
      seenKind = headers.get('x-site-log-photo-kind') ?? '';
      seenCaption = headers.get('x-site-log-caption') ?? '';
      seenPortal = headers.get('x-site-log-portal-visible') ?? '';
      seenBodyIsBytes = init?.body instanceof Uint8Array;
      if (callCount === 1) {
        return new Response(JSON.stringify({ code: 'INTERNAL_ERROR', detail: 'Temporary 503' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ photo: uploadedPhoto }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    });

    const controller = createSiteLogPhotoUploadController({
      store,
      crypto: counterCrypto(),
      createClient: () => makePhotoUploadClient([]),
      blobPort: makeBlobPort({ 'file:///var/mobile/p1.png': PNG_BYTES }),
      fetchFn: fetchMock,
      getAccessToken: async () => 'tok-live',
      now: () => nowMs,
    });

    const uploadedEvents: string[] = [];
    controller.subscribeUploaded((ev) => uploadedEvents.push(ev.photo.id));

    const enq = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'progress',
        caption: 'Hoan thien san tang 2',
        portalVisible: true,
        asset: {
          uri: 'file:///var/mobile/p1.png',
          filename: 'p1.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
          bytes: PNG_BYTES,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(enq.ok).toBe(true);

    const drain1 = await controller.drain(scope, { force: true });
    expect(drain1.uploadedCount).toBe(0);
    expect(drain1.failedCount).toBe(1);
    expect(drain1.items).toHaveLength(1);
    expect(drain1.items[0]?.retryable).toBe(true);
    expect(drain1.items[0]?.ambiguousUpload).toBe(true);
    expect(drain1.items[0]?.nextRetryAt).toBe(nowMs + computeSiteLogPhotoBackoffMs(1));
    expect(seenContentType).toBe('image/png');
    expect(seenFileName).toBe(
      buildSiteLogUploadHeaderFilename('p1.png', 'image/png', drain1.items[0]!.id),
    );
    expect(seenKind).toBe('progress');
    expect(decodeURIComponent(seenCaption)).toBe('Hoan thien san tang 2');
    expect(seenPortal).toBe('true');
    expect(seenBodyIsBytes).toBe(true);

    const itemId = drain1.items[0]!.id;
    const afterRetryItems = await controller.retryItem(scope, itemId);
    expect(afterRetryItems).toHaveLength(0);
    expect(uploadedEvents).toEqual([PHOTO_2_ID]);

    expect(computeSiteLogPhotoBackoffMs(1)).toBe(SITE_LOG_PHOTO_BASE_BACKOFF_MS);
    expect(computeSiteLogPhotoBackoffMs(10)).toBe(SITE_LOG_PHOTO_MAX_BACKOFF_MS);
    expect(computeSiteLogPhotoBackoffMs(1, 45)).toBe(45_000);
    expect(MAX_SITE_LOG_PHOTO_AUTO_RETRIES).toBe(5);
    expect(MAX_QUEUED_SITE_LOG_PHOTOS).toBe(20);
  });

  it('stops retrying immediately on non-retryable 4xx errors and allows fresh re-enqueue without false dedupe', async () => {
    for (const [status, code] of [
      [415, 'UNSUPPORTED_FILE_TYPE'],
      [403, 'FORBIDDEN'],
      [404, 'PROJECT_SITE_LOG_NOT_FOUND'],
      [409, 'PROJECT_SITE_LOG_PHOTO_LIMIT'],
    ] as const) {
      const kv = memoryStore();
      const store = createTeamworkSiteLogPhotoQueue(kv);
      const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
      const fetchMock = vi.fn(
        async () =>
          new Response(JSON.stringify({ code, detail: 'Rejected' }), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const controller = createSiteLogPhotoUploadController({
        store,
        crypto: counterCrypto(),
        createClient: () => makePhotoUploadClient([]),
        blobPort: makeBlobPort({ 'file:///var/mobile/p1.png': PNG_BYTES }),
        fetchFn: fetchMock,
        getAccessToken: async () => 'tok-live',
        now: () => 1_760_000_000_000,
      });

      await controller.enqueue(
        scope,
        {
          projectId: PROJECT_1_ID,
          siteLogId: LOG_1_ID,
          photoKind: 'issue',
          asset: {
            uri: 'file:///var/mobile/p1.png',
            filename: 'p1.png',
            mimeType: 'image/png',
            sizeBytes: PNG_BYTES.byteLength,
            bytes: PNG_BYTES,
          },
        },
        { isOffline: true, autoDrain: false },
      );

      const drain1 = await controller.drain(scope, { force: true });
      expect(drain1.failedCount).toBe(1);
      expect(drain1.items[0]?.status).toBe('failed');
      expect(drain1.items[0]?.retryable).toBe(false);
      expect(drain1.items[0]?.nextRetryAt).toBeNull();
      expect(drain1.items[0]?.lastErrorCode).toBe(code);

      const drain2 = await controller.drain(scope, { force: false });
      expect(drain2.uploadedCount).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Re-enqueuing same photo after a permanent 4xx must create a fresh entry instead of deduplicating against the dead entry
      const reAdded = await controller.enqueue(
        scope,
        {
          projectId: PROJECT_1_ID,
          siteLogId: LOG_1_ID,
          photoKind: 'issue',
          asset: {
            uri: 'file:///var/mobile/p1.png',
            filename: 'p1.png',
            mimeType: 'image/png',
            sizeBytes: PNG_BYTES.byteLength,
            bytes: PNG_BYTES,
          },
        },
        { isOffline: true, autoDrain: false },
      );
      expect(reAdded.ok).toBe(true);
      if (reAdded.ok) {
        expect(reAdded.deduplicated).toBe(false);
        expect(reAdded.item.status).toBe('queued');
      }
    }
  });

  it('recovers orphaned uploading items on cold start and reconciles both exact SHA-256 and EXIF-stripped server photos without re-uploading', async () => {
    const kv = memoryStore();
    const store = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const createdAtMs = Date.parse('2026-12-24T08:00:00.000Z');

    const enq = await store.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'after',
        caption: 'Sau khi hoan thien',
        filename: 'p1.png',
        mimeType: 'image/png',
        sizeBytes: PNG_BYTES.byteLength,
        uri: 'file:///var/mobile/p1.png',
        sha256: null,
      },
      { crypto: counterCrypto(), now: () => createdAtMs },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;

    await store.update(scope, (items) => ({
      items: items.map((i) => ({ ...i, status: 'uploading' as const })),
      write: true,
      result: true,
    }));

    const fetchNeverCalled = vi.fn(async () => {
      throw new Error('should reconcile without re-uploading');
    });
    const rawShaHex = await computeBytesSha256Hex(counterCrypto(), PNG_BYTES);
    // Simulate server EXIF/metadata stripping producing a DIFFERENT sha256 and slightly smaller sizeBytes
    const expectedServerName = buildSiteLogUploadHeaderFilename('p1.png', 'image/png', enq.item.id);
    const strippedServerPhoto = makePhoto({
      id: PHOTO_3_ID,
      photoKind: 'after',
      caption: 'Sau khi hoan thien',
      filename: expectedServerName,
      contentType: 'image/png',
      sizeBytes: PNG_BYTES.byteLength - 2,
      sha256: 'b'.repeat(64),
      uploadedBy: USER_1_ID,
      createdAt: '2026-12-24T08:00:02.000Z',
    });
    expect(strippedServerPhoto.sha256).not.toBe(rawShaHex);

    // Exact SHA-256 match still works
    const exactMatch = makePhoto({
      id: PHOTO_2_ID,
      contentType: 'image/png',
      sizeBytes: PNG_BYTES.byteLength,
      sha256: rawShaHex,
    });
    expect(findMatchingSiteLogPhoto([exactMatch], rawShaHex, PNG_BYTES.byteLength)?.id).toBe(
      PHOTO_2_ID,
    );

    const controller = createSiteLogPhotoUploadController({
      store,
      crypto: counterCrypto(),
      createClient: () => makePhotoUploadClient([strippedServerPhoto]),
      blobPort: makeBlobPort({ 'file:///var/mobile/p1.png': PNG_BYTES }),
      fetchFn: fetchNeverCalled,
      getAccessToken: async () => 'tok-live',
      now: () => createdAtMs + 5_000,
    });

    const drain = await controller.drain(scope, { force: true });
    expect(drain.reconciledCount).toBe(1);
    expect(drain.uploadedCount).toBe(0);
    expect(drain.items).toHaveLength(0);
    expect(fetchNeverCalled).not.toHaveBeenCalled();
  });

  it('prevents same-named queued photos from colliding on 503/ambiguous retry and sanitizes Vietnamese filenames for x-file-name', async () => {
    const kv = memoryStore();
    const store = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const nowMs = Date.parse('2026-12-24T08:10:00.000Z');
    const photoABytes = new Uint8Array([...JPEG_BYTES, 0x01, 0x02, 0x03, 0x04]);
    const photoBBytes = new Uint8Array([...JPEG_BYTES, 0x09, 0x08, 0x07, 0x06]);
    const uploadedServerPhotos: CachedSiteLogPhotoItem[] = [];
    const sentFilenames: string[] = [];
    let callCount = 0;

    const controller = createSiteLogPhotoUploadController({
      store,
      crypto: counterCrypto(),
      createClient: () => makePhotoUploadClient(uploadedServerPhotos),
      blobPort: makeBlobPort({
        'file:///var/mobile/photo-a.jpg': photoABytes,
        'file:///var/mobile/photo-b.jpg': photoBBytes,
      }),
      fetchFn: async (_url, init) => {
        callCount += 1;
        const headers = new Headers(init?.headers);
        const fname = headers.get('x-file-name') ?? '';
        // Ensure every x-file-name is strictly ASCII ByteString-safe (char codes <= 0x7e)
        for (let i = 0; i < fname.length; i += 1) {
          expect(fname.charCodeAt(i)).toBeLessThanOrEqual(0x7e);
        }
        sentFilenames.push(fname);
        if (callCount === 2) {
          return new Response(JSON.stringify({ code: 'SERVICE_UNAVAILABLE' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        const saved = makePhoto({
          id: callCount === 1 ? PHOTO_1_ID : PHOTO_2_ID,
          photoKind: 'progress',
          caption: 'Cot tang 2',
          filename: fname,
          contentType: 'image/jpeg',
          sizeBytes: photoABytes.byteLength - 1,
          sha256: callCount === 1 ? 'a'.repeat(64) : 'c'.repeat(64),
          uploadedBy: USER_1_ID,
          createdAt: '2026-12-24T08:10:01.000Z',
        });
        uploadedServerPhotos.push(saved);
        return new Response(JSON.stringify({ photo: saved }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
      getAccessToken: async () => 'tok-live',
      now: () => nowMs,
    });

    const first = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'progress',
        caption: 'Cot tang 2',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/photo-a.jpg',
          filename: 'Ảnh hiện trường.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: photoABytes.byteLength,
          bytes: photoABytes,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    const second = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'progress',
        caption: 'Cot tang 2',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/photo-b.jpg',
          filename: 'Ảnh hiện trường.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: photoBBytes.byteLength,
          bytes: photoBBytes,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(first.ok && second.ok).toBe(true);

    // First drain: A uploads, B hits transient 503 (stays queued, never silently dropped)
    const drain1 = await controller.drain(scope, { force: true });
    expect(drain1.uploadedCount).toBe(1);
    expect(drain1.reconciledCount).toBe(0);
    expect(drain1.items).toHaveLength(1);
    expect(sentFilenames[0]).toMatch(/^Anh hien truong-[a-z0-9]{8}\.jpg$/);

    // Retry drain: B must NOT falsely match A's server row and must upload cleanly as photo 2
    const drain2 = await controller.drain(scope, { force: true });
    expect(drain2.uploadedCount).toBe(1);
    expect(drain2.reconciledCount).toBe(0);
    expect(drain2.items).toHaveLength(0);
    expect(uploadedServerPhotos).toHaveLength(2);
    expect(sentFilenames[0]).not.toBe(sentFilenames[2]);
  });

  it('hashes full mutation payloads deterministically so edited fields never collide on idempotency keys', () => {
    const h1 = hashSiteLogActionPayload({ a: 1, b: 'hello', nested: { y: true, x: 2 } });
    const h2 = hashSiteLogActionPayload({ nested: { x: 2, y: true }, b: 'hello', a: 1 });
    const h3 = hashSiteLogActionPayload({ a: 1, b: 'hello!', nested: { x: 2, y: true } });
    const h4 = hashSiteLogActionPayload({ a: 1, b: 'hello', nested: { x: 2, y: false } });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).not.toBe(h4);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
  });

  it('pauses drain on 401/MFA and forwards error to onKernelError without leaking query tokens', async () => {
    const onKernelError = vi.fn();
    let seenUrl = '';
    let seenAuth = '';
    const out = await uploadSingleSiteLogPhoto(
      {
        fetchFn: async (input, init) => {
          seenUrl = String(input);
          const headers = new Headers(init?.headers);
          seenAuth = headers.get('authorization') ?? '';
          return new Response(JSON.stringify({ code: 'MFA_REQUIRED' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          });
        },
        getAccessToken: async () => 'secret-bearer-token',
        createClient: () => makePhotoUploadClient([]),
        blobPort: makeBlobPort({ 'file:///var/mobile/p1.png': PNG_BYTES }),
        crypto: counterCrypto(),
        now: () => 1_760_000_000_000,
        onKernelError,
      },
      {
        scope: { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID },
        item: {
          id: IDEMP_1,
          projectId: PROJECT_1_ID,
          siteLogId: LOG_1_ID,
          photoKind: 'before',
          caption: 'Test',
          portalVisible: false,
          filename: 'p1.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
          uri: 'file:///var/mobile/p1.png',
          sha256: null,
          ambiguousUpload: false,
          status: 'uploading',
          attempts: 0,
          nextRetryAt: null,
          retryable: true,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: 1_760_000_000_000,
          updatedAt: 1_760_000_000_000,
        },
        memoryBytes: PNG_BYTES,
      },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.kind).toBe('mfa');
    expect(seenUrl).toBe(`${SERVER}/api/projects/${PROJECT_1_ID}/site-logs/${LOG_1_ID}/photos`);
    expect(seenUrl).not.toContain('token');
    expect(seenAuth).toBe('Bearer secret-bearer-token');
    expect(onKernelError).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// 6. Authenticated Header-Only Photo Preview, Before/After Pairing & Labels
// ============================================================================

describe('authenticated header-only photo preview, Before/After pairing, and UI mappers', () => {
  it('fetches photo preview strictly via Bearer + org headers with zero URL tokens and validates magic bytes', async () => {
    let seenUrl = '';
    let seenAuth = '';
    let seenOrg = '';
    const okOut = await fetchProjectSiteLogPhotoPreviewOnServer(
      {
        serverUrl: SERVER,
        orgSlug: 'cong-ty-a',
        photoId: PHOTO_1_ID,
      },
      {
        getAccessToken: async () => 'jwt-token-xyz',
        fetchFn: async (input, init) => {
          seenUrl = String(input);
          const headers = new Headers(init?.headers);
          seenAuth = headers.get('authorization') ?? '';
          seenOrg = headers.get('x-ludy-org') ?? '';
          return new Response(PNG_BYTES, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        },
      },
    );
    expect(okOut.ok).toBe(true);
    if (okOut.ok) {
      expect(okOut.value.mimeType).toBe('image/png');
      expect(okOut.value.dataUri.startsWith('data:image/png;base64,')).toBe(true);
    }
    expect(seenUrl).toBe(`${SERVER}/api/projects/site-logs/photos/${PHOTO_1_ID}`);
    expect(seenUrl).not.toContain('token');
    expect(seenAuth).toBe('Bearer jwt-token-xyz');
    expect(seenOrg).toBe('cong-ty-a');

    const spoofed = await fetchProjectSiteLogPhotoPreviewOnServer(
      { serverUrl: SERVER, orgSlug: 'cong-ty-a', photoId: PHOTO_1_ID },
      {
        getAccessToken: async () => 'jwt-token-xyz',
        fetchFn: async () =>
          new Response(SVG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }),
      },
    );
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.code).toBe('UNSUPPORTED_FILE_TYPE');

    const notFound = await fetchProjectSiteLogPhotoPreviewOnServer(
      { serverUrl: SERVER, orgSlug: 'cong-ty-a', photoId: PHOTO_1_ID },
      {
        getAccessToken: async () => 'jwt-token-xyz',
        fetchFn: async () =>
          new Response(JSON.stringify({ code: 'PROJECT_SITE_LOG_PHOTO_NOT_FOUND' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      },
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) {
      expect(notFound.kind).toBe('not-found');
      expect(notFound.code).toBe('PROJECT_SITE_LOG_PHOTO_NOT_FOUND');
    }
  });

  it('pairs before/after photos cleanly and filters site logs by status and weather', () => {
    const b1 = makePhoto({ id: PHOTO_1_ID, photoKind: 'before', sortOrder: 1 });
    const b2 = makePhoto({ id: PHOTO_2_ID, photoKind: 'before', sortOrder: 2 });
    const a1 = makePhoto({ id: PHOTO_3_ID, photoKind: 'after', sortOrder: 1 });
    const pairs = pairBeforeAfterPhotos([b2, a1, b1]);
    expect(pairs).toHaveLength(2);
    expect(pairs[0]?.before?.id).toBe(PHOTO_1_ID);
    expect(pairs[0]?.after?.id).toBe(PHOTO_3_ID);
    expect(pairs[1]?.before?.id).toBe(PHOTO_2_ID);
    expect(pairs[1]?.after).toBeNull();

    const draftSunny = makeSiteLog({ id: LOG_1_ID, status: 'draft', weather: 'sunny' });
    const pubRainy = makeSiteLog({ id: LOG_2_ID, status: 'published', weather: 'rainy' });
    expect(SITE_LOG_STATUS_FILTERS).toEqual(['all', 'draft', 'published']);
    expect(filterProjectSiteLogs([draftSunny, pubRainy], 'all')).toHaveLength(2);
    expect(filterProjectSiteLogs([draftSunny, pubRainy], 'draft').map((i) => i.id)).toEqual([
      LOG_1_ID,
    ]);
    expect(filterProjectSiteLogs([draftSunny, pubRainy], 'published').map((i) => i.id)).toEqual([
      LOG_2_ID,
    ]);
    expect(
      filterProjectSiteLogs([draftSunny, pubRainy], 'all', 'rainy').map((i) => i.id),
    ).toEqual([LOG_2_ID]);
    expect(filterProjectSiteLogs([draftSunny, pubRainy], 'draft', 'rainy')).toEqual([]);
  });

  it('maps every status, weather, photo kind, queue error, advisor fallback, proposal kind, priority, and flag to valid i18n keys', () => {
    for (const s of ['draft', 'published'] as const) {
      expect(MESSAGES.vi[siteLogStatusLabelKey(s)]).toBeTruthy();
      expect(MESSAGES.en[siteLogStatusLabelKey(s)]).toBeTruthy();
      expect(['info', 'warn', 'danger', 'success']).toContain(siteLogStatusTone(s));
    }
    for (const w of SITE_LOG_WEATHERS) {
      expect(MESSAGES.vi[siteLogWeatherLabelKey(w)]).toBeTruthy();
      expect(MESSAGES.en[siteLogWeatherLabelKey(w)]).toBeTruthy();
      expect(['info', 'warn', 'danger', 'success']).toContain(siteLogWeatherTone(w));
    }
    for (const k of SITE_LOG_PHOTO_KINDS) {
      expect(MESSAGES.vi[siteLogPhotoKindLabelKey(k)]).toBeTruthy();
      expect(MESSAGES.en[siteLogPhotoKindLabelKey(k)]).toBeTruthy();
      expect(['info', 'warn', 'danger', 'success']).toContain(siteLogPhotoKindTone(k));
    }
    for (const code of [
      'UNSUPPORTED_FILE_TYPE',
      'TOO_LARGE',
      'EMPTY_FILE',
      'PROJECT_SITE_LOG_PHOTO_LIMIT',
      'PROJECT_SITE_LOG_NOT_FOUND',
      'FORBIDDEN',
      'LOCAL_FILE_MISSING',
      'LOCAL_FILE_INTEGRITY_MISMATCH',
      'NETWORK_ERROR',
      null,
    ]) {
      expect(MESSAGES.vi[siteLogQueueErrorLabelKey(code)]).toBeTruthy();
      expect(MESSAGES.en[siteLogQueueErrorLabelKey(code)]).toBeTruthy();
    }
    const fallbacks: SiteLogAdvisorFallbackReason[] = [
      'off',
      'paused',
      'forbidden',
      'budget',
      'busy',
      'refused',
      'unavailable',
    ];
    for (const fb of fallbacks) {
      expect(MESSAGES.vi[siteLogAdvisorFallbackLabelKey(fb)]).toBeTruthy();
      expect(MESSAGES.en[siteLogAdvisorFallbackLabelKey(fb)]).toBeTruthy();
    }
    for (const pk of ['blocker', 'safety', 'weather_delay', 'follow_up'] as const) {
      expect(MESSAGES.vi[siteLogAdvisorProposalKindLabelKey(pk)]).toBeTruthy();
      expect(MESSAGES.en[siteLogAdvisorProposalKindLabelKey(pk)]).toBeTruthy();
    }
    for (const pr of ['high', 'medium', 'low'] as const) {
      expect(MESSAGES.vi[siteLogAdvisorPriorityLabelKey(pr)]).toBeTruthy();
      expect(MESSAGES.en[siteLogAdvisorPriorityLabelKey(pr)]).toBeTruthy();
      expect(['info', 'warn', 'danger', 'success']).toContain(siteLogAdvisorPriorityTone(pr));
    }
    const flags: SiteLogAdvisorFlagCode[] = [
      'NO_LOGS_IN_WINDOW',
      'BLOCKERS_REPORTED',
      'SAFETY_NOTES_REPORTED',
      'SEVERE_WEATHER_IMPACT',
      'UNPUBLISHED_DRAFTS',
      'NO_PORTAL_VISIBLE_LOGS',
      'MISSING_PHOTO_EVIDENCE',
    ];
    for (const fl of flags) {
      expect(MESSAGES.vi[siteLogAdvisorFlagLabelKey(fl)]).toBeTruthy();
      expect(MESSAGES.en[siteLogAdvisorFlagLabelKey(fl)]).toBeTruthy();
    }
    expect(MAX_CACHED_SITE_LOGS_PER_PROJECT).toBe(50);
    expect(MAX_CACHED_SITE_LOG_PHOTOS_PER_LOG).toBe(20);
  });
});

// ============================================================================
// 7. Static Hygiene, VI/EN Parity, Click-Only Advisor & Full App Wiring Invariants
// ============================================================================

describe('static hygiene, VI/EN parity, click-only advisor, and app wiring invariants', () => {
  const mobileRoot = join(import.meta.dirname, '..');

  it('maintains 100% VI/EN key parity with zero em/en dashes and zero literal coworker names', () => {
    const viKeys = Object.keys(SITE_LOGS_MESSAGES_VI).sort();
    const enKeys = Object.keys(SITE_LOGS_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of viKeys) {
      const typedKey = key as keyof typeof SITE_LOGS_MESSAGES_VI;
      const viVal = SITE_LOGS_MESSAGES_VI[typedKey];
      const enVal = SITE_LOGS_MESSAGES_EN[typedKey];
      expect(MESSAGES.vi[typedKey]).toBe(viVal);
      expect(MESSAGES.en[typedKey]).toBe(enVal);

      for (const val of [viVal, enVal]) {
        expect(val).not.toContain('\u2014');
        expect(val).not.toContain('\u2013');
        expect(val).not.toMatch(/\b(?:Vy|Ly|Uy|Dy|My|Ty)\b/);
        expect(val).not.toMatch(/\bHỏi\s+[A-Z]/);
      }
    }
  });

  it('enforces SPDX header, zero console.*, zero @ludy/l10n-vn, valid media/share APIs, and click-only advisor', () => {
    const newFiles = [
      'src/screens/teamwork/i18n-site-logs.ts',
      'src/screens/teamwork/site-logs-cache.ts',
      'src/screens/teamwork/site-log-photo-queue.ts',
      'src/screens/teamwork/site-logs-model.ts',
      'src/screens/teamwork/ProjectSiteLogsSheet.tsx',
    ];
    for (const rel of newFiles) {
      const content = readFileSync(join(mobileRoot, rel), 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(content).not.toMatch(/\bconsole\.(?:log|info|debug|warn|error|trace)\b/);
      expect(content).not.toContain('@ludy/l10n-vn');
      expect(content).not.toContain('\u2014');
    }

    const sheetSrc = readFileSync(
      join(mobileRoot, 'src/screens/teamwork/ProjectSiteLogsSheet.tsx'),
      'utf8',
    );
    const useEffectBlocks = sheetSrc.match(/useEffect\([\s\S]*?\n  \}, \[[^\]]*\]\);/g) ?? [];
    for (const block of useEffectBlocks) {
      expect(block).not.toContain('adviseProjectSiteLogsOnServer');
      expect(block).not.toContain('handleRunVyAdvisor');
    }
    expect(sheetSrc).toContain('handleRunVyAdvisor');
    expect(sheetSrc).toContain('createSiteLogsSheetSessionController');
    expect(sheetSrc).not.toMatch(/useRef\([^)]*\.bind\(/);
    expect(sheetSrc).toContain('mediaPort.pickImage()');
    expect(sheetSrc).toContain('sharePort.copyText(');
    expect(sheetSrc).not.toContain('mediaPort.pickPhoto(');
    expect(sheetSrc).not.toContain('sharePort.copy(');

    const queueSrc = readFileSync(
      join(mobileRoot, 'src/screens/teamwork/site-log-photo-queue.ts'),
      'utf8',
    );
    expect(queueSrc).not.toContain('new Blob(');
  });

  it('wires site logs cache, photo queue, privacy wipe, workspace auto-drain, and ProjectsPulse entry points', () => {
    const runtimeSrc = readFileSync(join(mobileRoot, 'src/runtime.ts'), 'utf8');
    expect(runtimeSrc).toContain('teamworkSiteLogsCache');
    expect(runtimeSrc).toContain('teamworkSiteLogPhotoController');
    expect(runtimeSrc).toContain('bindSiteLogsCacheSessionWipe');

    const appSrc = readFileSync(join(mobileRoot, 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain('teamworkSiteLogsCache.clear()');
    expect(appSrc).toContain('teamworkSiteLogPhotoController.clearAll()');
    expect(appSrc).toContain('clearTeamworkSiteLogsCache');
    expect(appSrc).toContain('clearTeamworkSiteLogPhotoQueue');

    const privacySrc = readFileSync(
      join(mobileRoot, 'src/screens/account/AccountPrivacyScreen.tsx'),
      'utf8',
    );
    expect(privacySrc).toContain('clearTeamworkSiteLogsCache');
    expect(privacySrc).toContain('clearTeamworkSiteLogPhotoQueue');
    expect(privacySrc).toContain('teamwork.siteLogs.queue.disconnectWarning');
    expect(privacySrc).toContain('watchSiteLogPhotoQueuePendingCount');

    const pulseSrc = readFileSync(
      join(mobileRoot, 'src/screens/teamwork/ProjectsPulseView.tsx'),
      'utf8',
    );
    expect(pulseSrc).toContain('onOpenSiteLogs');
    expect(pulseSrc).toContain('teamwork.siteLogs.trigger');

    const workspaceSrc = readFileSync(
      join(mobileRoot, 'src/screens/teamwork/TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('ProjectSiteLogsSheet');
    expect(workspaceSrc).toContain('siteLogsTarget');
    expect(workspaceSrc).toContain('onOpenSiteLogs');
    expect(workspaceSrc).toContain('queuedSiteLogPhotos');
    expect(workspaceSrc).toContain('teamworkSiteLogPhotoController.drain');
  });

  it('controller keeps list and detail loads valid across re-renders, discards cross-project late responses, and preserves list & cache on 404 applyProposal', async () => {
    const kv = memoryStore();
    const cache = createTeamworkSiteLogsCache(kv);
    const cacheScope = {
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'cong-ty-a',
      userId: USER_1_ID,
    };
    const scopeKey = `${SERVER}|${ORG_A_ID}|cong-ty-a|${USER_1_ID}|${PROJECT_1_ID}`;
    const controller = createSiteLogsSheetSessionController();

    // 1. Bind once in scope effect (re-renders read getActiveToken without re-binding).
    const mountToken = controller.bindScope(scopeKey, PROJECT_1_ID);
    expect(controller.getActiveToken()).toEqual(mountToken);
    expect(controller.isContextValid(mountToken)).toBe(true);
    expect(controller.isContextValid(null)).toBe(false);

    let resolveList!: (v: unknown) => void;
    let resolveDetail!: (v: unknown) => void;
    let markListStarted!: () => void;
    let markDetailStarted!: () => void;
    const listStarted = new Promise<void>((r) => {
      markListStarted = r;
    });
    const detailStarted = new Promise<void>((r) => {
      markDetailStarted = r;
    });
    const listItem = makeSiteLog({ id: LOG_1_ID, title: 'Nhat ky tang 1' });
    const client = makeFakeSiteLogsClient({
      list: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveList = resolve;
            markListStarted();
          }),
      ) as SiteLogsClient['projects']['siteLogs']['list'],
      get: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveDetail = resolve;
            markDetailStarted();
          }),
      ) as SiteLogsClient['projects']['siteLogs']['get'],
      applyProposal: vi.fn(async () => {
        const err = new Error('Not found') as Error & { status?: number; code?: string };
        err.status = 404;
        err.code = 'PROJECT_SITE_LOG_NOT_FOUND';
        throw err;
      }) as SiteLogsClient['projects']['siteLogs']['applyProposal'],
    });

    let liveList: CachedProjectSiteLogsSnapshot | null = null;
    let listLoading = true;
    let liveDetail: CachedSiteLogDetailSnapshot | null = null;
    let detailLoading = true;

    const listPromise = controller.loadList({
      token: controller.getActiveToken(),
      isOfflineOrReadOnly: false,
      client,
      cache,
      cacheScope,
      projectId: PROJECT_1_ID,
      projectName: 'Cong trinh A',
      onStart: () => {
        listLoading = true;
      },
      onCachedSnapshot: () => undefined,
      onLiveSnapshot: (snap) => {
        liveList = snap;
      },
      onFatal: async () => false,
      onError: () => undefined,
      onFinish: () => {
        listLoading = false;
      },
    });

    const detailPromise = controller.loadDetail({
      token: controller.getActiveToken(),
      siteLogId: LOG_1_ID,
      isOfflineOrReadOnly: false,
      client,
      cache,
      cacheScope,
      projectId: PROJECT_1_ID,
      getSelectedLogId: () => LOG_1_ID,
      getCachedItem: () => null,
      onStart: () => {
        detailLoading = true;
      },
      onCachedDetail: () => undefined,
      onLiveDetail: (det) => {
        liveDetail = det;
      },
      onFatal: async () => false,
      onError: () => undefined,
      onOfflineFinish: () => {
        detailLoading = false;
      },
      onFinish: () => {
        detailLoading = false;
      },
    });

    // Simulate multiple re-renders while both requests are in-flight: token stays valid!
    expect(controller.getActiveToken()).toEqual(mountToken);
    expect(controller.isContextValid(mountToken)).toBe(true);

    // Wait for cache.loadProject microtask to complete and reach client.list/get
    await Promise.all([listStarted, detailStarted]);

    // Triggering loadDetail for an unselected log MUST be ignored immediately without
    // invalidating the active detail load or emitting cached detail for the wrong log.
    let wrongLogStarted = false;
    await controller.loadDetail({
      token: controller.getActiveToken(),
      siteLogId: LOG_2_ID,
      isOfflineOrReadOnly: false,
      client,
      cache,
      cacheScope,
      projectId: PROJECT_1_ID,
      getSelectedLogId: () => LOG_1_ID,
      getCachedItem: () => ({
        item: makeSiteLog({ id: LOG_2_ID }),
        canEdit: true,
        canManage: true,
        savedAt: 1,
      }),
      onStart: () => {
        wrongLogStarted = true;
      },
      onCachedDetail: () => {
        wrongLogStarted = true;
      },
      onLiveDetail: () => {
        wrongLogStarted = true;
      },
      onFatal: async () => false,
      onError: () => undefined,
      onOfflineFinish: () => undefined,
      onFinish: () => undefined,
    });
    expect(wrongLogStarted).toBe(false);

    resolveList({
      projectId: PROJECT_1_ID,
      items: [listItem],
      summary: computeSiteLogSummaryFromItems([listItem]),
      canManage: true,
    });
    resolveDetail({
      siteLog: listItem,
      canEdit: true,
      canManage: true,
    });

    await Promise.all([listPromise, detailPromise]);
    expect(listLoading).toBe(false);
    expect(detailLoading).toBe(false);
    expect(liveList).not.toBeNull();
    expect(liveDetail).not.toBeNull();
    // Offline cache now holds Project 1's snapshot
    expect(await cache.loadProject(cacheScope, PROJECT_1_ID)).not.toBeNull();

    // 2. 404 PROJECT_SITE_LOG_NOT_FOUND on applyAdvisorProposal must NOT clear access or cache!
    const onFatal = vi.fn(async () => true);
    const idemp = createScopedSiteLogsIdempotencyStore();
    const proposalResult = await controller.applyAdvisorProposal({
      token: controller.getActiveToken(),
      client,
      idempotencyStore: idemp,
      scopeKey,
      crypto: counterCrypto(),
      projectId: PROJECT_1_ID,
      proposal: makeProposal({ siteLogIds: [LOG_1_ID] }),
      canApply: true,
      isArchived: false,
      onFatal,
    });
    expect(proposalResult).toEqual({
      status: 'stale-advisor',
      clearAdvisorResult: true,
      reloadList: true,
    });
    expect(onFatal).not.toHaveBeenCalled();
    // Project 1's cached list remains intact!
    expect(await cache.loadProject(cacheScope, PROJECT_1_ID)).not.toBeNull();

    // 3. resolveFatalError on drop-log without siteLogId never falls through to clear-all!
    const dropNoId = await controller.resolveFatalError({
      outcome: { ok: false, kind: 'not-found', code: 'PROJECT_SITE_LOG_NOT_FOUND', message: '404' },
      source: 'mutation',
      token: controller.getActiveToken(),
      cache,
      scope: cacheScope,
      projectId: PROJECT_1_ID,
    });
    expect(dropNoId).toEqual({ handled: true, action: 'drop-log', siteLogId: null });
    expect(await cache.loadProject(cacheScope, PROJECT_1_ID)).not.toBeNull();

    // 4. supersedeLoads discards an in-flight detail response after a newer mutation.
    let resolveStaleDetail!: (v: unknown) => void;
    const staleDetailClient = makeFakeSiteLogsClient({
      get: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveStaleDetail = resolve;
          }),
      ) as SiteLogsClient['projects']['siteLogs']['get'],
    });
    let staleApplied = false;
    const stalePromise = controller.loadDetail({
      token: controller.getActiveToken(),
      siteLogId: LOG_1_ID,
      isOfflineOrReadOnly: false,
      client: staleDetailClient,
      cache,
      cacheScope,
      projectId: PROJECT_1_ID,
      getSelectedLogId: () => LOG_1_ID,
      getCachedItem: () => null,
      onStart: () => undefined,
      onCachedDetail: () => undefined,
      onLiveDetail: () => {
        staleApplied = true;
      },
      onFatal: async () => false,
      onError: () => undefined,
      onOfflineFinish: () => undefined,
      onFinish: () => undefined,
    });
    controller.supersedeLoads();
    resolveStaleDetail({
      siteLog: makeSiteLog({ id: LOG_1_ID, title: 'Old stale title' }),
      canEdit: true,
      canManage: true,
    });
    await stalePromise;
    expect(staleApplied).toBe(false);

    // 5. resolveFatalError handles kind: 'auth' explicitly without falling through to 'forbidden'.
    const authRes = await controller.resolveFatalError({
      outcome: { ok: false, kind: 'auth', code: 'UNAUTHENTICATED', message: '401' },
      source: 'list',
      token: controller.getActiveToken(),
      cache,
      scope: cacheScope,
      projectId: PROJECT_1_ID,
    });
    expect(authRes).toEqual({ handled: true, action: 'clear-all', kind: 'auth' });
    expect(await cache.loadProject(cacheScope, PROJECT_1_ID)).toBeNull();

    // 6. removeSiteLog on a truncated cached snapshot decrements all six real summary counters
    // cleanly instead of dropping to cached items.length.
    await cache.saveProject(cacheScope, {
      ...makeProjectSnapshot(PROJECT_1_ID),
      truncated: true,
      summary: {
        totalLogs: 200,
        publishedCount: 150,
        portalVisibleCount: 80,
        photoCount: 400,
        beforeCount: 90,
        afterCount: 85,
      },
      items: [
        makeSiteLog({
          id: LOG_1_ID,
          status: 'published',
          portalVisible: true,
          photos: [
            makePhoto({ id: PHOTO_1_ID, photoKind: 'before' }),
            makePhoto({ id: PHOTO_2_ID, photoKind: 'after' }),
            makePhoto({ id: PHOTO_3_ID, photoKind: 'progress' }),
          ],
        }),
      ],
    });
    await cache.removeSiteLog(cacheScope, PROJECT_1_ID, LOG_1_ID);
    const afterRemove = await cache.loadProject(cacheScope, PROJECT_1_ID);
    expect(afterRemove?.summary).toEqual({
      totalLogs: 199,
      publishedCount: 149,
      portalVisibleCount: 79,
      photoCount: 397,
      beforeCount: 89,
      afterCount: 84,
    });

    // 7. Switching project invalidates previous token and ignores stale responses.
    const scopeKey2 = `${SERVER}|${ORG_A_ID}|cong-ty-a|${USER_1_ID}|${PROJECT_2_ID}`;
    const token2 = controller.bindScope(scopeKey2, PROJECT_2_ID);
    expect(controller.isContextValid(mountToken)).toBe(false);
    expect(controller.isContextValid(token2)).toBe(true);
  });

  it('re-attempts a manually retried photo even when retryItem is triggered while a drain is already running', async () => {
    const kv = memoryStore();
    const store = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const photo1Bytes = new Uint8Array([...PNG_BYTES, 0x11]);
    const photo2Bytes = new Uint8Array([...PNG_BYTES, 0x22]);
    let resolveSecondFetch!: (resp: Response) => void;
    let calls = 0;

    const controller = createSiteLogPhotoUploadController({
      store,
      crypto: counterCrypto(),
      createClient: () => makePhotoUploadClient([]),
      blobPort: makeBlobPort({
        'file:///var/mobile/r1.png': photo1Bytes,
        'file:///var/mobile/r2.png': photo2Bytes,
      }),
      fetchFn: async () => {
        calls += 1;
        if (calls === 1) {
          // Photo 1 hits transient 503 during pass 1
          return new Response(JSON.stringify({ code: 'SERVICE_UNAVAILABLE' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (calls === 2) {
          // Photo 2 pauses mid-flight while user taps Retry on Photo 1!
          return new Promise<Response>((resolve) => {
            resolveSecondFetch = resolve;
          });
        }
        // Pass 2: Photo 1 is re-attempted and succeeds!
        return new Response(JSON.stringify({ photo: makePhoto({ id: PHOTO_3_ID }) }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
      getAccessToken: async () => 'tok-live',
      now: () => 1_760_000_000_000,
    });

    const e1 = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'progress',
        caption: 'P1',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/r1.png',
          filename: 'r1.png',
          mimeType: 'image/png',
          sizeBytes: photo1Bytes.byteLength,
          bytes: photo1Bytes,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    const e2 = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'progress',
        caption: 'P2',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/r2.png',
          filename: 'r2.png',
          mimeType: 'image/png',
          sizeBytes: photo2Bytes.byteLength,
          bytes: photo2Bytes,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(e1.ok && e2.ok).toBe(true);
    if (!e1.ok) return;

    const drainPromise = controller.drain(scope, { force: true });
    // Wait until Photo 2's fetch is in-flight (Photo 1 already failed with 503 and is in attemptedIds)
    await vi.waitFor(() => {
      expect(calls).toBe(2);
    });

    // Trigger manual retryItem on Photo 1 WHILE the drain is still running
    const retryPromise = controller.retryItem(scope, e1.item.id);
    // Let Photo 2 succeed
    resolveSecondFetch(
      new Response(JSON.stringify({ photo: makePhoto({ id: PHOTO_2_ID }) }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const [drainRes, retryItems] = await Promise.all([drainPromise, retryPromise]);
    expect(calls).toBe(3);
    expect(drainRes.uploadedCount).toBe(2);
    expect(drainRes.items).toHaveLength(0);
    expect(retryItems).toHaveLength(0);
  });

  it('keeps connectivity-loss photos auto-queued beyond 5 network errors and auto-recovers retryable failed photos on foreground drain', async () => {
    const kv = memoryStore();
    const store = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    let nowMs = 1_760_000_000_000;
    let mode: 'network-down' | '503' | 'ok' = 'network-down';

    const controller = createSiteLogPhotoUploadController({
      store,
      crypto: counterCrypto(),
      createClient: () => makePhotoUploadClient([]),
      blobPort: makeBlobPort({
        'file:///var/mobile/net.png': PNG_BYTES,
        'file:///var/mobile/s503.jpg': JPEG_BYTES,
      }),
      fetchFn: async () => {
        if (mode === 'network-down') {
          throw new TypeError('Network request failed');
        }
        if (mode === '503') {
          return new Response(JSON.stringify({ code: 'SERVICE_UNAVAILABLE' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ photo: makePhoto({ id: PHOTO_1_ID }) }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
      getAccessToken: async () => 'tok-live',
      now: () => nowMs,
    });

    // 1. Connectivity-loss photo survives 6 consecutive NETWORK_ERRORs without exhausting to failed
    await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'progress',
        caption: 'Tunnel signal loss',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/net.png',
          filename: 'net.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
          bytes: PNG_BYTES,
        },
      },
      { isOffline: true, autoDrain: false },
    );

    for (let i = 0; i < 6; i += 1) {
      const res = await controller.drain(scope, { force: false });
      expect(res.items).toHaveLength(1);
      expect(res.items[0]?.status).toBe('queued');
      expect(res.items[0]?.retryable).toBe(true);
      expect(res.items[0]?.nextRetryAt).not.toBeNull();
      // Advance past backoff window for next automatic pass
      nowMs = (res.items[0]?.nextRetryAt ?? nowMs) + 1_000;
    }

    // Signal returns: an unforced foreground drain automatically uploads it!
    mode = 'ok';
    const recoveredNet = await controller.drain(scope, {
      force: false,
      includeRetryableFailed: true,
    });
    expect(recoveredNet.uploadedCount).toBe(1);
    expect(recoveredNet.items).toHaveLength(0);

    // 2. Non-network 503 photo exhausts after 5 attempts into failed+retryable, then recovers on
    // unforced foreground drain with includeRetryableFailed: true without manual retry!
    mode = '503';
    await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'after',
        caption: 'Server 503 recovery',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/s503.jpg',
          filename: 's503.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
          bytes: JPEG_BYTES,
        },
      },
      { isOffline: true, autoDrain: false },
    );

    for (let i = 0; i < MAX_SITE_LOG_PHOTO_AUTO_RETRIES; i += 1) {
      const res = await controller.drain(scope, { force: false });
      nowMs = (res.items[0]?.nextRetryAt ?? nowMs) + 1_000;
    }
    const exhaustedItems = await controller.load(scope);
    expect(exhaustedItems[0]?.status).toBe('failed');
    expect(exhaustedItems[0]?.retryable).toBe(true);

    mode = 'ok';
    const fgDrain = await controller.drain(scope, {
      force: false,
      includeRetryableFailed: true,
    });
    expect(fgDrain.uploadedCount).toBe(1);
    expect(fgDrain.items).toHaveLength(0);
  });

  it('pauses non-forced drains after MFA_REQUIRED even with a past-due sibling item, resumes on forced drain, and updates metadata on duplicate re-enqueue', async () => {
    const kv = memoryStore();
    const store = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const nowMs = 1_760_000_000_000;
    const bytesA = new Uint8Array([...PNG_BYTES, 0x31]);
    const bytesB = new Uint8Array([...PNG_BYTES, 0x32]);
    let mfaSatisfied = false;
    let fetchCalls = 0;

    const controller = createSiteLogPhotoUploadController({
      store,
      crypto: counterCrypto(),
      createClient: () => makePhotoUploadClient([]),
      blobPort: makeBlobPort({
        'file:///var/mobile/mfa-a.png': bytesA,
        'file:///var/mobile/mfa-b.png': bytesB,
      }),
      fetchFn: async () => {
        fetchCalls += 1;
        if (!mfaSatisfied) {
          return new Response(JSON.stringify({ code: 'MFA_REQUIRED' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ photo: makePhoto({ id: fetchCalls === 2 ? PHOTO_1_ID : PHOTO_2_ID }) }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      },
      getAccessToken: async () => 'tok-live',
      now: () => nowMs,
    });

    const firstA = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'before',
        caption: 'Old caption',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/mfa-a.png',
          filename: 'mfa-a.png',
          mimeType: 'image/png',
          sizeBytes: bytesA.byteLength,
          bytes: bytesA,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(firstA.ok).toBe(true);

    // Re-enqueueing same photo with updated kind/caption/portalVisible while queued updates metadata
    const reAddedA = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'after',
        caption: 'Updated caption',
        portalVisible: true,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/mfa-a.png',
          filename: 'mfa-a.png',
          mimeType: 'image/png',
          sizeBytes: bytesA.byteLength,
          bytes: bytesA,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(reAddedA.ok).toBe(true);
    if (reAddedA.ok) {
      expect(reAddedA.deduplicated).toBe(true);
      expect(reAddedA.item.photoKind).toBe('after');
      expect(reAddedA.item.caption).toBe('Updated caption');
      expect(reAddedA.item.portalVisible).toBe(true);
    }

    await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'progress',
        caption: 'Past-due sibling B',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/mfa-b.png',
          filename: 'mfa-b.png',
          mimeType: 'image/png',
          sizeBytes: bytesB.byteLength,
          bytes: bytesB,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    // Give sibling B a past-due nextRetryAt
    await store.update(scope, (items) => ({
      items: items.map((it) =>
        it.filename === 'mfa-b.png' ? { ...it, nextRetryAt: nowMs - 5_000 } : it,
      ),
      write: true,
      result: true,
    }));

    // 1. First drain hits MFA_REQUIRED on item A and records pausedReason = 'mfa'
    const d1 = await controller.drain(scope, { force: false });
    expect(d1.stoppedReason).toBe('mfa');
    expect(controller.getPausedReason(scope)).toBe('mfa');
    expect(fetchCalls).toBe(1);

    // 2. Subsequent non-forced drain MUST skip immediately with zero network requests (no retry loop!)
    const d2 = await controller.drain(scope, { force: false });
    expect(d2.stoppedReason).toBe('mfa');
    expect(fetchCalls).toBe(1);

    // 3. After user completes MFA step-up, forced drain clears pause and uploads both A and B
    mfaSatisfied = true;
    const d3 = await controller.drain(scope, { force: true });
    expect(d3.stoppedReason).toBe('completed');
    expect(controller.getPausedReason(scope)).toBeNull();
    expect(d3.uploadedCount).toBe(2);
    expect(d3.items).toHaveLength(0);
    expect(fetchCalls).toBe(3);
  });

  it('preview cache eviction (> 8 MiB photos): evicted photo is not auto-refetched on tapping another photo, and tapped/fullscreen photos are pinned', () => {
    const NINE_MIB = 9 * 1024 * 1024;
    expect(MAX_SITE_LOG_PREVIEW_CACHE_BYTES).toBe(16 * 1024 * 1024);

    const photos = [
      { id: PHOTO_1_ID, sizeBytes: NINE_MIB },
      { id: PHOTO_2_ID, sizeBytes: NINE_MIB },
      { id: '99999999-9999-4999-8999-999999999993', sizeBytes: NINE_MIB },
    ];
    const photo3Id = photos[2]!.id;
    const makeLoaded = (id: string) => ({
      photoId: id,
      dataUri: `data:image/jpeg;base64,${id}`,
      mimeType: 'image/jpeg' as const,
      sizeBytes: NINE_MIB,
    });

    let cache: Record<string, SiteLogPreviewCacheEntry> = {};
    const evictedIds = new Set<string>();
    const requestedIds: string[] = [];

    // 1. Initial load: only photo 1 fits the 16 MiB auto-preview budget (9 + 9 > 16)
    const initialPending = selectPendingSiteLogPreviewIds({
      photos,
      currentMap: cache,
      requestedIds,
      evictedIds,
    });
    expect(initialPending).toEqual([PHOTO_1_ID]);

    const afterLoad1 = evictSiteLogPreviewsOverBudget({
      currentMap: cache,
      justLoadedId: PHOTO_1_ID,
      loadedData: makeLoaded(PHOTO_1_ID),
    });
    cache = afterLoad1.next;
    expect(afterLoad1.evictedIds).toEqual([]);
    expect(Object.keys(cache)).toEqual([PHOTO_1_ID]);

    // 2. User taps "Load preview" on photo 2: loads photo 2 and evicts photo 1 (9 + 9 > 16)
    requestedIds.push(PHOTO_2_ID);
    const tap2Pending = selectPendingSiteLogPreviewIds({
      photos,
      currentMap: cache,
      requestedIds,
      evictedIds,
      pinnedTappedId: PHOTO_2_ID,
    });
    expect(tap2Pending).toEqual([PHOTO_2_ID]);

    const afterLoad2 = evictSiteLogPreviewsOverBudget({
      currentMap: cache,
      justLoadedId: PHOTO_2_ID,
      loadedData: makeLoaded(PHOTO_2_ID),
      pinnedTappedId: PHOTO_2_ID,
    });
    cache = afterLoad2.next;
    for (const id of afterLoad2.evictedIds) evictedIds.add(id);
    expect(afterLoad2.evictedIds).toEqual([PHOTO_1_ID]);
    expect(Object.keys(cache)).toEqual([PHOTO_2_ID]);

    // 3. User taps "Load preview" on photo 3: evicted photo 1 MUST NOT be refetched!
    // Only photo 3 is queued, and photo 3 loads first without being evicted.
    requestedIds.push(photo3Id);
    const tap3Pending = selectPendingSiteLogPreviewIds({
      photos,
      currentMap: cache,
      requestedIds,
      evictedIds,
      pinnedTappedId: photo3Id,
    });
    expect(tap3Pending).toEqual([photo3Id]);

    // 4. If photo 2 is currently open in fullscreen when photo 3 finishes, neither photo 3 nor
    // fullscreen photo 2 is evicted.
    const afterLoad3WithFullscreen = evictSiteLogPreviewsOverBudget({
      currentMap: cache,
      justLoadedId: photo3Id,
      loadedData: makeLoaded(photo3Id),
      pinnedTappedId: photo3Id,
      pinnedFullscreenId: PHOTO_2_ID,
    });
    expect(afterLoad3WithFullscreen.evictedIds).toEqual([]);
    expect(Object.keys(afterLoad3WithFullscreen.next).sort()).toEqual([PHOTO_2_ID, photo3Id].sort());

    // Without fullscreen open, photo 3 evicts photo 2 (not itself)
    const afterLoad3 = evictSiteLogPreviewsOverBudget({
      currentMap: cache,
      justLoadedId: photo3Id,
      loadedData: makeLoaded(photo3Id),
      pinnedTappedId: photo3Id,
      pinnedFullscreenId: null,
    });
    cache = afterLoad3.next;
    for (const id of afterLoad3.evictedIds) evictedIds.add(id);
    expect(afterLoad3.evictedIds).toEqual([PHOTO_2_ID]);
    expect(Object.keys(cache)).toEqual([photo3Id]);

    // 5. Explicitly tapping previously-evicted photo 1 clears it from evictedIds and loads it first
    evictedIds.delete(PHOTO_1_ID);
    const tap1AgainPending = selectPendingSiteLogPreviewIds({
      photos,
      currentMap: cache,
      requestedIds,
      evictedIds,
      pinnedTappedId: PHOTO_1_ID,
    });
    expect(tap1AgainPending).toEqual([PHOTO_1_ID]);
  });

  it('buildSiteLogPhotoUpdatePatch: kind-only edit on a photo with >300-char caption sends only photoKind', () => {
    const longCaption = 'A'.repeat(420);
    const baseline = {
      photoKind: 'before' as const,
      caption: longCaption,
      portalVisible: true,
    };

    // Changing only kind omits caption and portalVisible so neither long captions nor portal
    // visibility can be clobbered by stale values.
    const kindOnly = buildSiteLogPhotoUpdatePatch(
      baseline,
      { photoKind: 'after', caption: longCaption, portalVisible: true },
      true,
    );
    expect(kindOnly.hasChanges).toBe(true);
    expect(kindOnly.patch).toEqual({ photoKind: 'after' });
    expect('caption' in kindOnly.patch).toBe(false);
    expect('portalVisible' in kindOnly.patch).toBe(false);

    // No-op edit produces hasChanges = false
    const noOp = buildSiteLogPhotoUpdatePatch(
      baseline,
      { photoKind: 'before', caption: `  ${longCaption}  `, portalVisible: true },
      true,
    );
    expect(noOp.hasChanges).toBe(false);
    expect(noOp.patch).toEqual({});

    // Non-manager cannot emit portalVisible in patch
    const memberEdit = buildSiteLogPhotoUpdatePatch(
      baseline,
      { photoKind: 'before', caption: longCaption, portalVisible: false },
      false,
    );
    expect(memberEdit.hasChanges).toBe(false);
    expect(memberEdit.patch).toEqual({});
  });

  it('photo queue memory budget & restart recovery: URI-backed files skip memory retention; URI-less deduplication restores lost memory bytes', async () => {
    const kv = memoryStore();
    const store1 = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const nowMs = Date.parse('2026-12-24T08:00:00.000Z');
    const uriBytes = new Uint8Array([...PNG_BYTES, 0x41]);
    const memOnlyBytes = new Uint8Array([...PNG_BYTES, 0x42]);

    const controller1 = createSiteLogPhotoUploadController({
      store: store1,
      crypto: counterCrypto(),
      createClient: () => makePhotoUploadClient([]),
      blobPort: makeBlobPort({ 'file:///var/mobile/disk-backed.png': uriBytes }),
      fetchFn: async () =>
        new Response(JSON.stringify({ photo: makePhoto({ id: PHOTO_1_ID }) }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      getAccessToken: async () => 'tok-live',
      now: () => nowMs,
    });

    // 1. URI-backed asset MUST NOT pin raw bytes in memory
    const uriQueued = await controller1.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'progress',
        caption: 'Disk backed',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: 'file:///var/mobile/disk-backed.png',
          filename: 'disk-backed.png',
          mimeType: 'image/png',
          sizeBytes: uriBytes.byteLength,
          bytes: uriBytes,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(uriQueued.ok).toBe(true);
    if (uriQueued.ok) {
      expect(store1.getMemoryBytes(scope, uriQueued.item.id)).toBeNull();
    }

    // 2. URI-less asset retains bytes in memory
    const memQueued = await controller1.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'before',
        caption: 'Memory only',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: null,
          filename: 'mem-only.png',
          mimeType: 'image/png',
          sizeBytes: memOnlyBytes.byteLength,
          bytes: memOnlyBytes,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(memQueued.ok).toBe(true);
    if (!memQueued.ok) throw new Error('expected memQueued ok');
    expect(store1.getMemoryBytes(scope, memQueued.item.id)).not.toBeNull();

    // 3. Simulate app restart (new queue instance over same Keychain KV -> memory bytes wiped)
    const store2 = createTeamworkSiteLogPhotoQueue(kv);
    expect(store2.getMemoryBytes(scope, memQueued.item.id)).toBeNull();

    let uploadedCount = 0;
    const controller2 = createSiteLogPhotoUploadController({
      store: store2,
      crypto: counterCrypto(),
      createClient: () => makePhotoUploadClient([]),
      blobPort: makeBlobPort({ 'file:///var/mobile/disk-backed.png': uriBytes }),
      fetchFn: async () => {
        uploadedCount += 1;
        return new Response(
          JSON.stringify({ photo: makePhoto({ id: uploadedCount === 1 ? PHOTO_1_ID : PHOTO_2_ID }) }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      },
      getAccessToken: async () => 'tok-live',
      now: () => nowMs + 5_000,
    });

    // Re-capturing the same URI-less photo deduplicates AND restores memory bytes so drain succeeds!
    const reCaptured = await controller2.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'before',
        caption: 'Memory only',
        portalVisible: false,
        existingServerPhotoCount: 0,
        asset: {
          uri: null,
          filename: 'mem-only.png',
          mimeType: 'image/png',
          sizeBytes: memOnlyBytes.byteLength,
          bytes: memOnlyBytes,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(reCaptured.ok).toBe(true);
    if (reCaptured.ok) {
      expect(reCaptured.deduplicated).toBe(true);
      expect(reCaptured.item.id).toBe(memQueued.item.id);
      expect(store2.getMemoryBytes(scope, reCaptured.item.id)).not.toBeNull();
    }

    const drainRes = await controller2.drain(scope, { force: true });
    expect(drainRes.stoppedReason).toBe('completed');
    expect(drainRes.uploadedCount).toBe(2);
    expect(drainRes.items).toHaveLength(0);
  });

  it('reconciliation with context does not falsely match an existing same-SHA photo with a different kind or tokenized filename', async () => {
    const rawShaHex = await computeBytesSha256Hex(counterCrypto(), PNG_BYTES);
    const existingBefore = makePhoto({
      id: PHOTO_1_ID,
      photoKind: 'before',
      caption: 'Before pour',
      filename: buildSiteLogUploadHeaderFilename('same.png', 'image/png', 'aaaaaaaa-1111-4111-8111-111111111111'),
      contentType: 'image/png',
      sizeBytes: PNG_BYTES.byteLength,
      sha256: rawShaHex,
      uploadedBy: USER_1_ID,
      createdAt: '2026-12-24T08:00:00.000Z',
    });

    // Same SHA-256 & bytes, but different queued item token and kind ('after' vs 'before'): must NOT match!
    const mismatch = findMatchingSiteLogPhoto([existingBefore], rawShaHex, PNG_BYTES.byteLength, {
      uploadedBy: USER_1_ID,
      filename: buildSiteLogUploadHeaderFilename('same.png', 'image/png', 'bbbbbbbb-2222-4222-8222-222222222222'),
      photoKind: 'after',
      contentType: 'image/png',
      caption: 'After pour',
      minCreatedAtMs: Date.parse('2026-12-24T08:01:00.000Z'),
      maxSizeBytes: PNG_BYTES.byteLength,
    });
    expect(mismatch).toBeNull();

    // Matching tokenized filename + kind + caption + uploader reconciles cleanly
    const matched = findMatchingSiteLogPhoto([existingBefore], rawShaHex, PNG_BYTES.byteLength, {
      uploadedBy: USER_1_ID,
      filename: buildSiteLogUploadHeaderFilename('same.png', 'image/png', 'aaaaaaaa-1111-4111-8111-111111111111'),
      photoKind: 'before',
      contentType: 'image/png',
      caption: 'Before pour',
      minCreatedAtMs: Date.parse('2026-12-24T08:00:00.000Z'),
      maxSizeBytes: PNG_BYTES.byteLength,
    });
    expect(matched?.id).toBe(PHOTO_1_ID);
  });

  it('refuses upload before any network call when local file SHA-256 changes after enqueue, and uploads normally when SHA-256 matches', async () => {
    const kv = memoryStore();
    const store = createTeamworkSiteLogPhotoQueue(kv);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'cong-ty-a', userId: USER_1_ID };
    const nowMs = Date.parse('2026-12-24T08:30:00.000Z');
    const originalBytes = new Uint8Array([...PNG_BYTES, 0x11, 0x22, 0x33]);
    const overwrittenBytes = new Uint8Array([...PNG_BYTES, 0x99, 0x88, 0x77]);
    const photoUri = 'file:///var/mobile/camera-temp.png';
    const bytesByUri: Record<string, Uint8Array> = { [photoUri]: originalBytes };
    const originalSha256 = await computeBytesSha256Hex(counterCrypto(), originalBytes);

    const createClientMock = vi.fn(() => makePhotoUploadClient([]));
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ photo: makePhoto({ id: PHOTO_1_ID, sha256: originalSha256 }) }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const controller = createSiteLogPhotoUploadController({
      store,
      crypto: counterCrypto(),
      createClient: createClientMock,
      blobPort: makeBlobPort(bytesByUri),
      fetchFn: fetchMock,
      getAccessToken: async () => 'tok-live',
      now: () => nowMs,
    });

    // 1. Enqueue while offline with original bytes
    const queued = await controller.enqueue(
      scope,
      {
        projectId: PROJECT_1_ID,
        siteLogId: LOG_1_ID,
        photoKind: 'before',
        caption: 'Original site photo',
        portalVisible: true,
        existingServerPhotoCount: 0,
        asset: {
          uri: photoUri,
          filename: 'camera-temp.png',
          mimeType: 'image/png',
          sizeBytes: originalBytes.byteLength,
          bytes: originalBytes,
        },
      },
      { isOffline: true, autoDrain: false },
    );
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;
    expect(queued.item.sha256).toBe(originalSha256);

    // 2. Overwrite the local temp file with different valid PNG bytes before sync
    bytesByUri[photoUri] = overwrittenBytes;

    const drainMismatch = await controller.drain(scope, { force: true });
    expect(drainMismatch.uploadedCount).toBe(0);
    expect(drainMismatch.failedCount).toBe(1);
    expect(drainMismatch.items).toHaveLength(1);
    expect(drainMismatch.items[0]?.status).toBe('failed');
    expect(drainMismatch.items[0]?.retryable).toBe(false);
    expect(drainMismatch.items[0]?.nextRetryAt).toBeNull();
    expect(drainMismatch.items[0]?.lastErrorCode).toBe('LOCAL_FILE_INTEGRITY_MISMATCH');
    expect(drainMismatch.items[0]?.sha256).toBe(originalSha256);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(createClientMock).not.toHaveBeenCalled();

    // Non-retryable integrity failure must not retry on subsequent drains or manual retryItem
    const drainAgain = await controller.drain(scope, { force: true, includeRetryableFailed: true });
    expect(drainAgain.uploadedCount).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const afterManualRetry = await controller.retryItem(scope, queued.item.id);
    expect(afterManualRetry[0]?.status).toBe('failed');
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. Matching SHA-256 (including case-insensitive normalized hex) uploads normally
    bytesByUri[photoUri] = originalBytes;
    const matchOut = await uploadSingleSiteLogPhoto(
      {
        fetchFn: fetchMock,
        getAccessToken: async () => 'tok-live',
        createClient: createClientMock,
        blobPort: makeBlobPort(bytesByUri),
        crypto: counterCrypto(),
        now: () => nowMs + 1_000,
      },
      {
        scope,
        item: {
          ...queued.item,
          status: 'uploading',
          sha256: `  ${originalSha256.toUpperCase()}  `,
        },
        memoryBytes: null,
      },
    );
    expect(matchOut.ok).toBe(true);
    if (matchOut.ok) {
      expect(matchOut.sha256).toBe(originalSha256);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
