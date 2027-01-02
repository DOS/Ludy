// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit & static-contract tests for Wave 45A Slice 1 (#13132):
// Mobile Project Drawing Revision Viewer, Offline Field Upload Queue & Click-Only @Vy IFC Advisor.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import { wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  approveDrawingIfcOnServer,
  approveDrawingIfcWithPrecheckOnServer,
  bindDrawingsSessionWipe,
  buildDrawingUpdatePayload,
  buildProjectDrawingWebUrl,
  canApproveIfcRevision,
  canDeleteDrawing,
  canDeleteDrawingRevision,
  canMutateDrawing,
  canShareDrawingPortalLink,
  canSupersedeDrawingRevision,
  canUploadDrawingRevision,
  computeBytesSha256Hex,
  computeDrawingsFlushCooldownMs,
  computeDrawingsRetryDelayMs,
  computeNextDrawingsQueueRetryAt,
  countDrawingsQueueItems,
  countPendingReviewRevisions,
  createTeamworkDrawingsCache,
  createTeamworkDrawingsQueue,
  DRAWING_IDEMPOTENCY_EXPIRED_CODE,
  DRAWINGS_IDEMPOTENCY_WINDOW_MS,
  DRAWINGS_QUEUE_MAX_ATTEMPTS,
  effectiveCanManageDrawings,
  fetchDrawingRevisionFileOnServer,
  filterDrawings,
  findAmbiguousMergedDrawingKey,
  flushDrawingsQueue,
  formatDrawingOutcomeError,
  hasExactPendingReviewCount,
  isDrawingsProjectAccessRevokedKind,
  isQueuedDrawingIdempotencyExpired,
  isQueuedDrawingOpAutoRetryEligible,
  isValidProjectDrawingCode,
  mergeNewerDrawingsIntoSnapshot,
  matchesReconciledServerRevision,
  MAX_DRAWING_REVISION_BYTES,
  PROJECT_DRAWING_CODE_PATTERN,
  PROJECT_DRAWING_DISCIPLINES,
  purgeDrawingsCacheOnError,
  resolveOfflinePreviewState,
  runDrawingAdvisorOnServer,
  shouldApplyCachedDrawingDetail,
  shouldApplyCachedProjectList,
  shouldReloadListAfterDrawingDetail,
  sortDrawingRevisionsNewestFirst,
  suggestNextDrawingRevisionCode,
  syncDrawingInSnapshot,
  uploadSingleDrawingRevisionOnServer,
  validateDrawingFormInput,
  validateDrawingRevisionAsset,
  validateDrawingRevisionFormInput,
  watchDrawingsQueuePendingCount,
  type DrawingAdvisorApiResult,
  type DrawingRevisionItem,
  type DrawingsClient,
  type DrawingsSessionSource,
  type DrawingSummary,
  type DrawingView,
} from '../src/screens/teamwork/drawings-model.ts';
import {
  DRAWINGS_MESSAGES_EN,
  DRAWINGS_MESSAGES_VI,
} from '../src/screens/teamwork/i18n-drawings.ts';
import type { TeamworkQueueScope } from '../src/screens/teamwork/offline-queue.ts';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const DRAWING_ID_1 = '22222222-2222-4222-8222-222222222222';
const DRAWING_ID_2 = '33333333-3333-4333-8333-333333333333';
const REV_ID_1 = '44444444-4444-4444-8444-444444444444';
const REV_ID_2 = '55555555-5555-4555-8555-555555555555';
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const SCOPE_A: TeamworkQueueScope = {
  serverUrl: 'https://api.ludy.vn',
  orgId: ORG_A,
  orgSlug: 'acme-vn',
  userId: USER_A,
};

const SCOPE_B: TeamworkQueueScope = {
  serverUrl: 'https://api.ludy.vn',
  orgId: ORG_B,
  orgSlug: 'beta-vn',
  userId: USER_A,
};

const SCOPE_USER_B: TeamworkQueueScope = {
  serverUrl: 'https://api.ludy.vn',
  orgId: ORG_A,
  orgSlug: 'acme-vn',
  userId: USER_B,
};

function createMemoryKv(): KeyValue & { dump: () => Map<string, string> } {
  const store = new Map<string, string>();
  return {
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, value) {
      store.set(key, value);
    },
    async remove(key) {
      store.delete(key);
    },
    dump: () => new Map(store),
  };
}

function createFakeCrypto() {
  let seed = 1;
  return {
    randomBytes(len: number): Uint8Array {
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        out[i] = seed & 0xff;
      }
      return out;
    },
  };
}

function makePngBytes() {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
}

function makePdfBytes() {
  return new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
}

function makeSummary(overrides: Partial<DrawingSummary> = {}): DrawingSummary {
  return {
    totalDrawings: 2,
    activeDrawings: 2,
    archivedDrawings: 0,
    withCurrentIfc: 1,
    missingIfc: 1,
    portalVisibleCount: 1,
    totalRevisions: 3,
    pendingReviewRevisions: 1,
    ...overrides,
  };
}

function makeRevision(overrides: Partial<DrawingRevisionItem> = {}): DrawingRevisionItem {
  return {
    id: REV_ID_1,
    projectId: PROJECT_ID,
    drawingId: DRAWING_ID_1,
    revisionCode: 'REV-A',
    status: 'approved_ifc',
    isCurrent: true,
    filename: 'a-101-rev-a.pdf',
    mimeType: 'application/pdf',
    byteSize: 2048,
    sha256: 'a'.repeat(64),
    changeSummary: 'Initial IFC release',
    reviewNote: 'Checked with structural',
    approvedBy: USER_A,
    approvedByName: 'Tran Minh',
    approvedAt: '2026-12-20T09:00:00.000Z',
    supersededAt: null,
    createdBy: USER_A,
    createdByName: 'Tran Minh',
    createdAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    ...overrides,
  };
}

function makeDrawing(overrides: Partial<DrawingView> = {}): DrawingView {
  const defaultRev = makeRevision();
  return {
    id: DRAWING_ID_1,
    projectId: PROJECT_ID,
    drawingNumber: 'A-101',
    title: 'Level 1 Architectural Floor Plan',
    discipline: 'architectural',
    sheetSize: 'A1',
    scaleLabel: '1:100',
    description: 'Main ground floor layout',
    status: 'active',
    portalVisible: true,
    revisionCount: 1,
    currentRevision: defaultRev,
    latestRevision: defaultRev,
    createdBy: USER_A,
    createdByName: 'Tran Minh',
    createdAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    ...overrides,
  };
}

function makeClient(
  overrides?: Partial<DrawingsClient['projects']['drawings']>,
  analyzeFn?: DrawingsClient['projects']['drawingAdvisor']['analyze'],
): DrawingsClient {
  return {
    projects: {
      drawings: {
        list: vi.fn(async () => ({ items: [makeDrawing()], summary: makeSummary(), canManage: true })),
        get: vi.fn(async () => ({ drawing: makeDrawing(), revisions: [makeRevision()], canManage: true })),
        create: vi.fn(async () => ({ drawing: makeDrawing(), summary: makeSummary() })),
        update: vi.fn(async () => ({ drawing: makeDrawing(), summary: makeSummary() })),
        archive: vi.fn(async () => ({ drawing: makeDrawing({ status: 'archived' }), summary: makeSummary() })),
        delete: vi.fn(async () => ({ projectId: PROJECT_ID, drawingId: DRAWING_ID_1, deleted: true as const, summary: makeSummary() })),
        listRevisions: vi.fn(async () => ({ items: [makeRevision()] })),
        approveIfc: vi.fn(async () => ({ drawing: makeDrawing(), revision: makeRevision(), summary: makeSummary() })),
        supersede: vi.fn(async () => ({ drawing: makeDrawing(), revision: makeRevision({ status: 'superseded', isCurrent: false }), summary: makeSummary() })),
        deleteRevision: vi.fn(async () => ({ projectId: PROJECT_ID, drawingId: DRAWING_ID_1, revisionId: REV_ID_2, deleted: true as const, summary: makeSummary() })),
        ...overrides,
      },
      drawingAdvisor: {
        analyze:
          analyzeFn ??
          vi.fn(async (): Promise<DrawingAdvisorApiResult> => ({
            projectId: PROJECT_ID,
            projectName: 'Office Fitout Q1',
            drawingId: null,
            asOfDate: '2026-12-26',
            locale: 'vi',
            mode: 'ai',
            aiState: 'used',
            agent: 'gm',
            operation: 'projects.drawing_advisor',
            verdict: 'attention',
            summary: '1 sheet is missing an Approved IFC revision.',
            highlights: ['A-101 has Approved IFC REV-A.'],
            findings: [
              {
                id: 'f-1',
                category: 'missing_ifc',
                severity: 'critical',
                drawingId: DRAWING_ID_2,
                drawingNumber: 'S-201',
                revisionId: REV_ID_2,
                revisionCode: 'REV-A',
                discipline: 'structural',
                title: 'Structural framing lacks IFC',
                detail: 'Sheet S-201 only has a draft revision.',
              },
            ],
            checklistDraft: '1. Confirm S-201 structural load review before IFC approval.\n2. Verify MEP clashes.',
            recommendations: [
              {
                id: 'r-1',
                priority: 'high',
                drawingId: DRAWING_ID_2,
                drawingNumber: 'S-201',
                discipline: 'structural',
                title: 'Review and approve IFC for S-201',
                actionHint: 'Open S-201 REV-A and confirm IFC sign-off after structural review.',
                rationale: 'Needed before concrete pour.',
                categories: ['missing_ifc'],
                tainted: true,
                humanApprovalRequired: true,
              },
            ],
            verifiedCategories: ['missing_ifc'],
            stats: {
              totalDrawings: 2,
              activeDrawings: 2,
              archivedDrawings: 0,
              withCurrentIfc: 1,
              missingIfc: 1,
              portalVisibleCount: 1,
              portalVisibleMissingIfc: 0,
              pendingDraftRevisions: 0,
              pendingInReviewRevisions: 1,
              stalePendingRevisions: 0,
              highChurnDrawings: 0,
              disciplinesTotal: 2,
              disciplinesFullyReady: 1,
              criticalCount: 1,
              warnCount: 0,
              infoCount: 0,
            },
            disciplineCoverage: [
              {
                discipline: 'architectural',
                activeDrawings: 1,
                withCurrentIfc: 1,
                missingIfc: 0,
                pendingRevisions: 0,
                portalVisibleMissingIfc: 0,
              },
              {
                discipline: 'structural',
                activeDrawings: 1,
                withCurrentIfc: 0,
                missingIfc: 1,
                pendingRevisions: 1,
                portalVisibleMissingIfc: 0,
              },
            ],
            notice: null,
            tainted: true,
            humanApprovalRequired: true,
          })),
      },
    },
  };
}

describe('PROJECT_DRAWING_CODE_PATTERN and form validation', () => {
  it('accepts valid ASCII drawing and revision codes and rejects spaces/Unicode/empty/overlong', () => {
    expect(PROJECT_DRAWING_CODE_PATTERN.test('A-101')).toBe(true);
    expect(isValidProjectDrawingCode('S-201.1/A+01')).toBe(true);
    expect(isValidProjectDrawingCode('+MEP_01:2,3=4')).toBe(true);
    expect(isValidProjectDrawingCode('')).toBe(false);
    expect(isValidProjectDrawingCode('   ')).toBe(false);
    expect(isValidProjectDrawingCode('A 101')).toBe(false);
    expect(isValidProjectDrawingCode('Bản-101')).toBe(false);
    expect(isValidProjectDrawingCode('_A-101')).toBe(false);
    expect(isValidProjectDrawingCode('A'.repeat(65))).toBe(false);
    expect(isValidProjectDrawingCode('R'.repeat(33), 32)).toBe(false);
  });

  it('validates drawing and revision forms cleanly', () => {
    expect(
      validateDrawingFormInput({
        drawingNumber: 'A-101',
        title: 'Ground Floor Plan',
        discipline: 'architectural',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: 'North wing',
        portalVisible: true,
      }).ok,
    ).toBe(true);

    const badCode = validateDrawingFormInput({
      drawingNumber: 'Mặt bằng 1',
      title: 'Ground Floor Plan',
      discipline: 'architectural',
      portalVisible: false,
    });
    expect(badCode.ok).toBe(false);
    if (!badCode.ok) expect(badCode.field).toBe('drawingNumber');

    const badRev = validateDrawingRevisionFormInput({
      revisionCode: 'REV A',
      status: 'draft',
    });
    expect(badRev.ok).toBe(false);
  });

  it('suggests next revision code sequentially and sorts revisions newest-first by createdAt', () => {
    expect(suggestNextDrawingRevisionCode([])).toBe('REV-A');
    expect(
      suggestNextDrawingRevisionCode([
        { id: REV_ID_1, revisionCode: 'REV-A', createdAt: '2026-12-19T08:00:00.000Z' },
      ]),
    ).toBe('REV-B');
    expect(
      suggestNextDrawingRevisionCode([
        { id: REV_ID_1, revisionCode: 'REV-01', createdAt: '2026-12-19T08:00:00.000Z' },
      ]),
    ).toBe('REV-02');
    const sorted = sortDrawingRevisionsNewestFirst([
      makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', createdAt: '2026-12-19T08:00:00.000Z' }),
      makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', createdAt: '2026-12-21T08:00:00.000Z' }),
    ]);
    expect(sorted.map((r) => r.id)).toEqual([REV_ID_2, REV_ID_1]);
  });
});

describe('Revision file validation (4-MIME allowlist, magic bytes, 25 MiB cap)', () => {
  it('accepts valid PDF and PNG files and rejects SVG/HTML/oversized/mismatched files', () => {
    const okPng = validateDrawingRevisionAsset({
      uri: 'file:///var/mobile/photo.png',
      bytes: makePngBytes(),
      filename: 'plan.png',
      mimeType: 'image/png',
      sizeBytes: 12,
    });
    expect(okPng.ok).toBe(true);

    const okPdf = validateDrawingRevisionAsset({
      uri: 'file:///var/mobile/sheet.pdf',
      bytes: makePdfBytes(),
      filename: 'a-101.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 9,
    });
    expect(okPdf.ok).toBe(true);

    const svgRejected = validateDrawingRevisionAsset({
      uri: 'file:///var/mobile/evil.svg',
      filename: 'evil.svg',
      mimeType: 'image/svg+xml',
      sizeBytes: 128,
    });
    expect(svgRejected.ok).toBe(false);

    const htmlRejected = validateDrawingRevisionAsset({
      uri: 'file:///var/mobile/evil.html',
      filename: 'evil.html',
      mimeType: 'text/html',
      sizeBytes: 128,
    });
    expect(htmlRejected.ok).toBe(false);

    const tooLarge = validateDrawingRevisionAsset({
      uri: 'file:///var/mobile/big.pdf',
      filename: 'big.pdf',
      mimeType: 'application/pdf',
      sizeBytes: MAX_DRAWING_REVISION_BYTES + 1,
    });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.reason).toBe('too_large');

    const mismatch = validateDrawingRevisionAsset({
      uri: 'file:///var/mobile/fake.pdf',
      bytes: makePngBytes(),
      filename: 'fake.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 12,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.reason).toBe('mime_mismatch');

    const unsafeUri = validateDrawingRevisionAsset({
      uri: 'https://evil.example/a.pdf',
      filename: 'a.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 100,
    });
    expect(unsafeUri.ok).toBe(false);
  });
});

describe('Filtering, RBAC, and IFC safety lifecycle guards', () => {
  it('filters by discipline, IFC readiness, status, and search query', () => {
    const inReviewRev = makeRevision({
      id: REV_ID_2,
      drawingId: DRAWING_ID_2,
      revisionCode: 'REV-B',
      status: 'in_review',
      isCurrent: false,
      approvedBy: null,
      approvedByName: null,
      approvedAt: null,
    });
    const items = [
      makeDrawing({
        id: DRAWING_ID_1,
        drawingNumber: 'A-101',
        discipline: 'architectural',
        currentRevision: makeRevision(),
        latestRevision: makeRevision(),
        portalVisible: true,
      }),
      makeDrawing({
        id: DRAWING_ID_2,
        drawingNumber: 'S-201',
        title: 'Structural Beam Plan',
        discipline: 'structural',
        currentRevision: null,
        latestRevision: inReviewRev,
        portalVisible: false,
      }),
    ];
    expect(PROJECT_DRAWING_DISCIPLINES).toContain('shop_drawing');
    expect(
      filterDrawings(items, { statusFilter: 'active', disciplineFilter: 'structural', readinessFilter: 'all', search: '' }).map((d) => d.id),
    ).toEqual([DRAWING_ID_2]);
    expect(
      filterDrawings(items, { statusFilter: 'active', disciplineFilter: 'all', readinessFilter: 'approved_ifc', search: '' }).map((d) => d.id),
    ).toEqual([DRAWING_ID_1]);
    expect(
      filterDrawings(items, { statusFilter: 'active', disciplineFilter: 'all', readinessFilter: 'needs_ifc', search: '' }).map((d) => d.id),
    ).toEqual([DRAWING_ID_2]);
    expect(
      filterDrawings(items, { statusFilter: 'active', disciplineFilter: 'all', readinessFilter: 'in_review', search: '' }).map((d) => d.id),
    ).toEqual([DRAWING_ID_2]);
    expect(
      filterDrawings(items, { statusFilter: 'active', disciplineFilter: 'all', readinessFilter: 'portal_visible', search: '' }).map((d) => d.id),
    ).toEqual([DRAWING_ID_1]);
  });

  it('enforces viewer read-only, archived/template locks, immutable revisions, and portal sharing rules', () => {
    expect(effectiveCanManageDrawings({ serverCanManage: false, fallbackCanManage: true })).toBe(false);
    expect(effectiveCanManageDrawings({ serverCanManage: true, fallbackCanManage: true, projectStatus: 'archived' })).toBe(false);
    expect(effectiveCanManageDrawings({ serverCanManage: true, fallbackCanManage: true, isTemplate: true })).toBe(false);
    expect(effectiveCanManageDrawings({ serverCanManage: true, fallbackCanManage: false, projectStatus: 'active' })).toBe(true);

    const active = makeDrawing();
    const draftRev = makeRevision({ status: 'draft', isCurrent: false, approvedAt: null, approvedBy: null });
    const inReviewRev = makeRevision({ status: 'in_review', isCurrent: false, approvedAt: null, approvedBy: null });
    const ifcRev = makeRevision({ status: 'approved_ifc', isCurrent: true });
    const supersededRev = makeRevision({ status: 'superseded', isCurrent: false });

    // Viewer cannot mutate anything
    expect(canMutateDrawing(active, false)).toBe(false);
    expect(canUploadDrawingRevision(active, 1, false)).toBe(false);
    expect(canApproveIfcRevision(active, draftRev, false)).toBe(false);
    expect(canSupersedeDrawingRevision(active, ifcRev, false)).toBe(false);
    expect(canDeleteDrawingRevision(active, draftRev, false)).toBe(false);

    // Manager can approve draft/in_review, cannot re-approve IFC/superseded, cannot delete immutable revisions
    expect(canApproveIfcRevision(active, draftRev, true)).toBe(true);
    expect(canApproveIfcRevision(active, inReviewRev, true)).toBe(true);
    expect(canApproveIfcRevision(active, ifcRev, true)).toBe(false);
    expect(canApproveIfcRevision(active, supersededRev, true)).toBe(false);
    expect(canDeleteDrawingRevision(active, draftRev, true)).toBe(true);
    expect(canDeleteDrawingRevision(active, ifcRev, true)).toBe(false);
    expect(canDeleteDrawingRevision(active, supersededRev, true)).toBe(false);
    expect(canDeleteDrawing(active, [ifcRev], true)).toBe(false);
    expect(canDeleteDrawing(makeDrawing({ currentRevision: null }), [supersededRev], true)).toBe(false);
    expect(canDeleteDrawing(makeDrawing({ currentRevision: null }), [draftRev], true)).toBe(true);

    // Portal link sharing strictly requires portalVisible + active + currentRevision + online
    expect(canShareDrawingPortalLink(active, { isOfflineOrReadOnly: false })).toBe(true);
    expect(canShareDrawingPortalLink(active, { isOfflineOrReadOnly: true })).toBe(false);
    expect(canShareDrawingPortalLink(makeDrawing({ currentRevision: null }), { isOfflineOrReadOnly: false })).toBe(false);
    expect(canShareDrawingPortalLink(makeDrawing({ portalVisible: false }), { isOfflineOrReadOnly: false })).toBe(false);
  });

  it('requires explicit human confirmation before approveDrawingIfcOnServer calls kernel', async () => {
    const client = makeClient();
    const denied = await approveDrawingIfcOnServer(client, {
      projectId: PROJECT_ID,
      drawingId: DRAWING_ID_1,
      revisionId: REV_ID_1,
      confirmed: false,
      idempotencyKey: '66666666-6666-4666-8666-666666666666',
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('HUMAN_CONFIRMATION_REQUIRED');
    expect(client.projects.drawings.approveIfc).not.toHaveBeenCalled();
  });
});

describe('Encrypted per-(orgId, projectId) offline cache and strict org-switch wipe', () => {
  it('isolates cached drawings by orgId and userId and wipes on org switch and sign-out', async () => {
    const kv = createMemoryKv();
    const cache = createTeamworkDrawingsCache(kv);
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();

    await cache.saveProject(SCOPE_A, {
      projectId: PROJECT_ID,
      items: [makeDrawing()],
      summary: makeSummary(),
      canManage: true,
      savedAt: 1000,
    });
    await cache.saveDetail(SCOPE_A, {
      projectId: PROJECT_ID,
      drawing: makeDrawing(),
      revisions: [makeRevision()],
      canManage: true,
      savedAt: 1000,
    });
    await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'M-101',
        title: 'HVAC Layout',
        discipline: 'mep',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: '',
        portalVisible: false,
      },
      crypto,
    );

    // Same scope reads back; different org or different user gets null / empty
    expect((await cache.loadProject(SCOPE_A, PROJECT_ID))?.items[0]?.drawingNumber).toBe('A-101');
    expect((await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_1))?.revisions).toHaveLength(1);
    expect(await cache.loadProject(SCOPE_B, PROJECT_ID)).toBeNull();
    expect(await cache.loadProject(SCOPE_USER_B, PROJECT_ID)).toBeNull();
    expect(countDrawingsQueueItems(await queue.load(SCOPE_B))).toBe(0);

    // Session wipe on org switch & sign-out (zero-arg subscribe; null -> userId must NOT spuriously wipe)
    let state: SessionState = {
      status: 'active',
      serverUrl: 'https://api.ludy.vn',
      orgSlug: 'acme-vn',
    };
    let boundUser: string | null = null;
    const listeners = new Set<() => void>();
    const fakeSession: DrawingsSessionSource = {
      state: () => state,
      boundUserId: () => boundUser,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    bindDrawingsSessionWipe(fakeSession, cache, queue);

    // Binding userId from null -> USER_A must NOT wipe existing org cache/queue
    boundUser = USER_A;
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 10));
    expect((await cache.loadProject(SCOPE_A, PROJECT_ID))?.items[0]?.drawingNumber).toBe('A-101');

    // Switching org MUST wipe BOTH cache and queue
    state = { status: 'active', serverUrl: 'https://api.ludy.vn', orgSlug: 'beta-vn' };
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 10));

    expect(await cache.loadProject(SCOPE_A, PROJECT_ID)).toBeNull();
    expect(countDrawingsQueueItems(await queue.load(SCOPE_A))).toBe(0);

    // Also verify wipeLocalMobileData invokes clearTeamworkDrawingsCache & clearTeamworkDrawingsQueue
    const clearCacheSpy = vi.fn(async () => undefined);
    const clearQueueSpy = vi.fn(async () => undefined);
    await wipeLocalMobileData({
      clearQueryCache: () => undefined,
      clearApprovalsCache: async () => undefined,
      clearContactsCache: async () => undefined,
      clearConversationsCache: async () => undefined,
      clearMeetingsCache: async () => undefined,
      clearCaptureQueue: async () => undefined,
      clearTeamworkDrawingsCache: clearCacheSpy,
      clearTeamworkDrawingsQueue: clearQueueSpy,
      clearDeploymentAi: () => undefined,
    });
    expect(clearCacheSpy).toHaveBeenCalledTimes(1);
    expect(clearQueueSpy).toHaveBeenCalledTimes(1);
  });

  it('caches 120 drawings with current+latest revisions and Vietnamese text safely under UTF-8 limits', async () => {
    const kv = createMemoryKv();
    const cache = createTeamworkDrawingsCache(kv);

    const manyItems: DrawingView[] = [];
    for (let i = 0; i < 120; i += 1) {
      const hex = i.toString(16).padStart(12, '0');
      const dId = `22222222-2222-4222-8222-${hex}`;
      const rId1 = `44444444-4444-4444-8444-${hex}`;
      const rId2 = `55555555-5555-4555-8555-${hex}`;
      const curRev = makeRevision({
        id: rId1,
        drawingId: dId,
        revisionCode: 'REV-A',
        changeSummary: 'Bản vẽ thi công mặt bằng tầng điển hình khu vực sảnh chính và hành lang kỹ thuật',
        reviewNote: 'Đã rà soát khớp kết cấu dầm sàn và hệ thống cơ điện MEP',
      });
      const latestRev = makeRevision({
        id: rId2,
        drawingId: dId,
        revisionCode: 'REV-B',
        status: 'in_review',
        isCurrent: false,
        changeSummary: 'Cập nhật chi tiết trục cột và cao độ trần thạch cao theo yêu cầu chủ đầu tư',
        reviewNote: 'Chờ kỹ sư trưởng kiểm duyệt lần cuối trước khi phát hành IFC',
      });
      manyItems.push(
        makeDrawing({
          id: dId,
          drawingNumber: `A-${String(i + 1).padStart(3, '0')}`,
          title: `Mặt bằng kiến trúc tầng ${i + 1} - Khu vực thi công hoàn thiện nội thất`,
          description: 'Ghi chú phạm vi thi công chi tiết có dấu tiếng Việt đầy đủ cho đội công trường',
          revisionCount: 2,
          currentRevision: curRev,
          latestRevision: latestRev,
        }),
      );
    }

    await cache.saveProject(SCOPE_A, {
      projectId: PROJECT_ID,
      items: manyItems,
      summary: makeSummary({ totalDrawings: 120, activeDrawings: 120, withCurrentIfc: 120 }),
      canManage: true,
      savedAt: 5000,
    });

    const loaded = await cache.loadProject(SCOPE_A, PROJECT_ID);
    expect(loaded).not.toBeNull();
    expect(loaded!.items.length).toBeGreaterThan(0);
    expect(loaded!.summary.totalDrawings).toBe(120);
  });
});

describe('Offline field upload & action queue with FIFO flush, retry/backoff, and conflict surfacing', () => {
  it('enqueues, deduplicates, flushes FIFO, watches pending count, and enforces retry/backoff + 6-day replay window', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();

    const observedCounts: number[] = [];
    const unsub = watchDrawingsQueuePendingCount(
      queue,
      { serverUrl: SCOPE_A.serverUrl, orgSlug: SCOPE_A.orgSlug, userId: SCOPE_A.userId },
      (c) => observedCounts.push(c),
    );

    const d1 = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'E-101',
        title: 'Electrical Riser',
        discipline: 'mep',
        sheetSize: 'A1',
        scaleLabel: '1:50',
        description: '',
        portalVisible: false,
      },
      crypto,
      1000,
    );
    expect(d1.ok).toBe(true);

    // Duplicate drawing number rejected
    const dDup = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'e-101',
        title: 'Duplicate',
        discipline: 'mep',
        sheetSize: '',
        scaleLabel: '',
        description: '',
        portalVisible: false,
      },
      crypto,
      1001,
    );
    expect(dDup.ok).toBe(false);

    const r1 = await queue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-B',
        revisionStatus: 'in_review',
        changeSummary: 'Field markup update',
        reviewNote: '',
        localUri: 'file:///var/mobile/rev-b.png',
        filename: 'rev-b.png',
        mimeType: 'image/png',
        sizeBytes: 12,
        sha256: 'b'.repeat(64),
      },
      crypto,
      1002,
    );
    expect(r1.ok).toBe(true);

    const a1 = await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_2,
        revisionCode: 'REV-B',
        kind: 'approve_ifc',
        reviewNote: 'Approved on site',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: REV_ID_1,
      },
      crypto,
      1003,
    );
    expect(a1.ok).toBe(true);

    const order: string[] = [];
    const client = makeClient({
      create: vi.fn(async () => {
        order.push('create');
        return { drawing: makeDrawing({ drawingNumber: 'E-101' }), summary: makeSummary() };
      }),
      approveIfc: vi.fn(async () => {
        order.push('approveIfc');
        return { drawing: makeDrawing(), revision: makeRevision({ id: REV_ID_2 }), summary: makeSummary() };
      }),
    });

    const fetchFn = vi.fn(async () => {
      order.push('uploadRevision');
      return new Response(
        JSON.stringify({
          drawing: makeDrawing(),
          revision: makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', status: 'in_review' }),
          summary: makeSummary(),
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const flushRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client,
      getAccessToken: async () => 'token-123',
      blobPort: { readBytes: async () => makePngBytes() },
      fetchFn,
      forceRetry: false,
      nowMs: () => 2000,
    });

    expect(flushRes.syncedCount).toBe(3);
    expect(flushRes.remainingCount).toBe(0);
    expect(order).toEqual(['create', 'uploadRevision', 'approveIfc']);

    // Exponential backoff check
    expect(computeDrawingsRetryDelayMs(1)).toBe(5_000);
    expect(computeDrawingsRetryDelayMs(2)).toBe(15_000);
    expect(computeDrawingsRetryDelayMs(3)).toBe(45_000);
    expect(computeDrawingsRetryDelayMs(DRAWINGS_QUEUE_MAX_ATTEMPTS)).toBe(300_000);

    // 6-day outcomeUnknown replay guard
    expect(
      isQueuedDrawingOpAutoRetryEligible(
        {
          status: 'pending',
          retryable: true,
          attempts: 1,
          outcomeUnknown: true,
          createdAt: 1000,
        },
        1000 + DRAWINGS_IDEMPOTENCY_WINDOW_MS + 1,
      ),
    ).toBe(false);

    unsub();
    expect(observedCounts.length).toBeGreaterThan(0);
  });

  it('surfaces 409 conflicts as non-retryable failed items', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();

    await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'A-101',
        title: 'Conflicting number',
        discipline: 'architectural',
        sheetSize: '',
        scaleLabel: '',
        description: '',
        portalVisible: false,
      },
      crypto,
      1000,
    );

    const client = makeClient({
      create: vi.fn(async () => {
        const err = new Error('Drawing number taken') as Error & { status: number; code: string };
        err.status = 409;
        err.code = 'PROJECT_DRAWING_NUMBER_TAKEN';
        throw err;
      }),
    });

    const res = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client,
      getAccessToken: async () => 'token-123',
      forceRetry: true,
      nowMs: () => 2000,
    });

    expect(res.syncedCount).toBe(0);
    expect(res.failedCount).toBe(1);
    expect(res.state.drawings[0]?.status).toBe('failed');
    expect(res.state.drawings[0]?.retryable).toBe(false);
    expect(res.state.drawings[0]?.lastErrorCode).toBe('PROJECT_DRAWING_NUMBER_TAKEN');
  });

  it('preserves mid-flush enqueues, skips mid-flush discards, and never revives items after mid-flush wipe', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();

    const first = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'A-201',
        title: 'First queued drawing',
        discipline: 'architectural',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: '',
        portalVisible: false,
      },
      crypto,
      1000,
    );
    expect(first.ok).toBe(true);

    const secondAction = await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_2,
        revisionCode: 'REV-B',
        kind: 'approve_ifc',
        reviewNote: 'Will be discarded mid-flush',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
      },
      crypto,
      1001,
    );
    expect(secondAction.ok).toBe(true);
    const discardedActionId = secondAction.ok ? secondAction.item.localId : '';

    const approveSpy = vi.fn(async () => ({
      drawing: makeDrawing(),
      revision: makeRevision({ id: REV_ID_2 }),
      summary: makeSummary(),
    }));

    const client = makeClient({
      create: vi.fn(async () => {
        // While A-201 is in flight: user enqueues A-202 AND discards the pending approve_ifc action!
        await queue.enqueueDrawing(
          SCOPE_A,
          {
            projectId: PROJECT_ID,
            drawingNumber: 'A-202',
            title: 'Enqueued mid-flush',
            discipline: 'structural',
            sheetSize: 'A1',
            scaleLabel: '1:50',
            description: '',
            portalVisible: false,
          },
          crypto,
          1002,
        );
        await queue.removeItem(SCOPE_A, 'actions', discardedActionId);
        return { drawing: makeDrawing({ drawingNumber: 'A-201' }), summary: makeSummary() };
      }),
      approveIfc: approveSpy,
    });

    const res = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 2000,
    });
    expect(res.syncedCount).toBe(1);
    // Discarded approve_ifc MUST NOT be called!
    expect(approveSpy).not.toHaveBeenCalled();
    // Mid-flush enqueued A-202 MUST still be in the queue (not overwritten)!
    const after = await queue.load(SCOPE_A);
    expect(after.drawings.map((d) => d.drawingNumber)).toEqual(['A-202']);

    // Now test mid-flush wipe (org switch / sign-out): must NOT write old org state back!
    const wipeClient = makeClient({
      create: vi.fn(async () => {
        await queue.wipe();
        return { drawing: makeDrawing({ drawingNumber: 'A-202' }), summary: makeSummary() };
      }),
    });
    const wipeRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: wipeClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 3000,
    });
    expect(wipeRes.stoppedReason).toBe('scope_changed');
    expect(countDrawingsQueueItems(await queue.load(SCOPE_A))).toBe(0);
  });

  it('reuses caller idempotencyKey and marks outcomeUnknown on online-to-offline fallback', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();
    const createKey = '99999999-9999-4999-8999-999999999991';
    const actionKey = '99999999-9999-4999-8999-999999999992';

    const enqDrawing = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'A-301',
        title: 'Lost response create',
        discipline: 'architectural',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: '',
        portalVisible: false,
        idempotencyKey: createKey,
        outcomeUnknown: true,
      },
      crypto,
      1000,
    );
    expect(enqDrawing.ok).toBe(true);
    if (enqDrawing.ok) {
      expect(enqDrawing.item.idempotencyKey).toBe(createKey);
      expect(enqDrawing.item.outcomeUnknown).toBe(true);
    }

    const enqAction = await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_2,
        revisionCode: 'REV-B',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: REV_ID_1,
        idempotencyKey: actionKey,
        outcomeUnknown: true,
      },
      crypto,
      1001,
    );
    expect(enqAction.ok).toBe(true);
    if (enqAction.ok) {
      expect(enqAction.item.idempotencyKey).toBe(actionKey);
      expect(enqAction.item.outcomeUnknown).toBe(true);
    }

    const seenCreateKeys: string[] = [];
    const seenApproveKeys: string[] = [];
    const client = makeClient({
      create: vi.fn(async (input) => {
        seenCreateKeys.push(input.idempotencyKey);
        return { drawing: makeDrawing({ drawingNumber: input.drawingNumber }), summary: makeSummary() };
      }),
      approveIfc: vi.fn(async (input) => {
        seenApproveKeys.push(input.idempotencyKey);
        return {
          drawing: makeDrawing(),
          revision: makeRevision({ id: input.revisionId }),
          summary: makeSummary(),
        };
      }),
    });

    const flushRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 2000,
    });
    expect(flushRes.syncedCount).toBe(2);
    expect(seenCreateKeys).toEqual([createKey]);
    expect(seenApproveKeys).toEqual([actionKey]);
  });

  it('reconciles lost-response revision upload on REVISION_CODE_TAKEN when sha256 matches server', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();
    const bytes = makePngBytes();
    const sha = await computeBytesSha256Hex(bytes);
    expect(sha).toBeTruthy();

    await queue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-C',
        revisionStatus: 'in_review',
        changeSummary: 'Lost response upload',
        reviewNote: '',
        localUri: 'file:///tmp/rev-c.png',
        filename: 'rev-c.png',
        mimeType: 'image/png',
        sizeBytes: bytes.byteLength,
        sha256: sha,
      },
      crypto,
      1000,
    );

    const conflictFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ code: 'PROJECT_DRAWING_REVISION_CODE_TAKEN', message: 'Revision exists' }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing(),
        revisions: [makeRevision({ revisionCode: 'REV-C', sha256: sha ?? '' })],
        canManage: true,
      })),
    });

    const res = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client,
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => bytes },
      fetchFn: conflictFetch,
      forceRetry: true,
      nowMs: () => 2000,
    });
    expect(res.syncedCount).toBe(1);
    expect(res.remainingCount).toBe(0);
  });

  it('reconciles lost-response camera image upload even when server EXIF stripping changes sha256, and rejects other users', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();
    const rawCameraBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const rawSha = await computeBytesSha256Hex(rawCameraBytes);
    const strippedServerSha = 'f'.repeat(64); // Different hash after server strips EXIF metadata
    expect(rawSha).not.toBe(strippedServerSha);

    const enqTime = Date.parse('2026-12-26T10:00:00.000Z');
    await queue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-D',
        revisionStatus: 'in_review',
        changeSummary: 'Field camera photo',
        reviewNote: '',
        localUri: 'file:///tmp/photo.jpg',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawCameraBytes.byteLength,
        sha256: rawSha,
        outcomeUnknown: true,
      },
      crypto,
      enqTime,
    );

    const conflictFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ code: 'PROJECT_DRAWING_REVISION_CODE_TAKEN', message: 'Revision exists' }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const matchingClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing(),
        revisions: [
          makeRevision({
            revisionCode: 'REV-D',
            status: 'in_review',
            filename: 'photo.jpg',
            mimeType: 'image/jpeg',
            byteSize: rawCameraBytes.byteLength - 4,
            sha256: strippedServerSha,
            changeSummary: 'Field camera photo',
            reviewNote: '',
            createdBy: USER_A,
            createdAt: '2026-12-26T10:00:03.000Z',
          }),
        ],
        canManage: true,
      })),
    });

    const reconciled = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: matchingClient,
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawCameraBytes },
      fetchFn: conflictFetch,
      forceRetry: true,
      nowMs: () => enqTime + 5_000,
    });
    expect(reconciled.syncedCount).toBe(1);
    expect(reconciled.remainingCount).toBe(0);

    // Must NOT reconcile when the existing revision was uploaded by another user or was never sent (outcomeUnknown: false)
    expect(
      matchesReconciledServerRevision(
        {
          revisionCode: 'REV-D',
          revisionStatus: 'in_review',
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 100,
          sha256: rawSha,
          changeSummary: 'Field camera photo',
          reviewNote: '',
          outcomeUnknown: true,
          createdAt: enqTime,
        },
        makeRevision({
          revisionCode: 'REV-D',
          status: 'in_review',
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          byteSize: 90,
          sha256: strippedServerSha,
          changeSummary: 'Field camera photo',
          reviewNote: '',
          createdBy: USER_B,
          createdAt: '2026-12-26T10:00:03.000Z',
        }),
        { userId: USER_A, nowMs: enqTime + 5_000 },
      ),
    ).toBe(false);

    expect(
      matchesReconciledServerRevision(
        {
          revisionCode: 'REV-D',
          revisionStatus: 'in_review',
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 100,
          sha256: rawSha,
          changeSummary: 'Field camera photo',
          reviewNote: '',
          outcomeUnknown: false,
          createdAt: enqTime,
        },
        makeRevision({
          revisionCode: 'REV-D',
          status: 'in_review',
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          byteSize: 90,
          sha256: strippedServerSha,
          changeSummary: 'Field camera photo',
          reviewNote: '',
          createdBy: USER_A,
          createdAt: '2026-12-26T10:00:03.000Z',
        }),
        { userId: USER_A, nowMs: enqTime + 5_000 },
      ),
    ).toBe(false);
  });

  it('never downgrades live drawing list or detail to truncated cache on refresh and applies busy/storage_error flush cooldowns', () => {
    expect(shouldApplyCachedDrawingDetail({ drawingId: DRAWING_ID_1, source: 'live' }, DRAWING_ID_1)).toBe(false);
    expect(shouldApplyCachedDrawingDetail({ drawingId: DRAWING_ID_1, source: 'cache' }, DRAWING_ID_1)).toBe(true);
    expect(shouldApplyCachedDrawingDetail({ drawingId: DRAWING_ID_1, source: 'live' }, DRAWING_ID_2)).toBe(true);
    expect(shouldApplyCachedDrawingDetail({ drawingId: null, source: 'none' }, DRAWING_ID_1)).toBe(true);

    expect(shouldApplyCachedProjectList({ projectId: PROJECT_ID, source: 'live' }, PROJECT_ID)).toBe(false);
    expect(shouldApplyCachedProjectList({ projectId: PROJECT_ID, source: 'cache' }, PROJECT_ID)).toBe(true);
    expect(shouldApplyCachedProjectList({ projectId: PROJECT_ID, source: 'live' }, DRAWING_ID_2)).toBe(true);
    expect(shouldApplyCachedProjectList({ projectId: null, source: 'none' }, PROJECT_ID)).toBe(true);

    expect(computeDrawingsFlushCooldownMs('busy')).toBe(2_000);
    expect(computeDrawingsFlushCooldownMs('storage_error')).toBe(10_000);
    expect(computeDrawingsFlushCooldownMs('offline')).toBe(10_000);
    expect(computeDrawingsFlushCooldownMs('done')).toBe(0);
    expect(computeDrawingsFlushCooldownMs('mfa')).toBe(0);

    // Project status gating: archived is read-only, while done remains editable matching server
    expect(effectiveCanManageDrawings({ fallbackCanManage: true, projectStatus: 'archived' })).toBe(false);
    expect(effectiveCanManageDrawings({ fallbackCanManage: true, projectStatus: 'done' })).toBe(true);
  });

  it('prechecks every queued IFC approval (including outcomeUnknown), reconciles already-approved/superseded revisions, and replays unchanged targets with the original key', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();

    // Case 1: Never-sent offline REV-A approval while office approved REV-B -> blocked
    const queuedOffline = await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'approve_ifc',
        reviewNote: 'Offline approval',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
      },
      crypto,
      1000,
    );
    expect(queuedOffline.ok).toBe(true);

    const approveSpy = vi.fn(async () => ({
      drawing: makeDrawing(),
      revision: makeRevision({ id: REV_ID_1 }),
      summary: makeSummary(),
    }));
    const officeAdvancedClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({
          currentRevision: makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', status: 'approved_ifc', isCurrent: true }),
        }),
        revisions: [
          makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', status: 'approved_ifc', isCurrent: true }),
          makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'in_review', isCurrent: false }),
        ],
        canManage: true,
      })),
      approveIfc: approveSpy,
    });

    const blockedRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: officeAdvancedClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 2000,
    });
    expect(blockedRes.syncedCount).toBe(0);
    expect(blockedRes.failedCount).toBe(1);
    expect(approveSpy).not.toHaveBeenCalled();
    expect(blockedRes.state.actions[0]?.status).toBe('failed');
    expect(blockedRes.state.actions[0]?.retryable).toBe(false);
    expect(blockedRes.state.actions[0]?.lastErrorCode).toBe('PROJECT_DRAWING_IFC_CHANGED');

    // Case 2: outcomeUnknown REV-A approval when server has REV-B as current IFC and REV-A still in_review
    // MUST STILL block with PROJECT_DRAWING_IFC_CHANGED (request may never have left the phone).
    await queue.wipe();
    const replayKey = '99999999-9999-4999-8999-999999999998';
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
        idempotencyKey: replayKey,
        outcomeUnknown: true,
      },
      crypto,
      3000,
    );
    const blockedUnknownRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: officeAdvancedClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 4000,
    });
    expect(blockedUnknownRes.syncedCount).toBe(0);
    expect(blockedUnknownRes.failedCount).toBe(1);
    expect(approveSpy).not.toHaveBeenCalled();
    expect(blockedUnknownRes.state.actions[0]?.lastErrorCode).toBe('PROJECT_DRAWING_IFC_CHANGED');

    // Case 3: Target revision is already approved_ifc on server -> reconciled and dropped with zero resend.
    await queue.wipe();
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
        idempotencyKey: replayKey,
        outcomeUnknown: true,
      },
      crypto,
      5000,
    );
    const alreadyApprovedClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({
          currentRevision: makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'approved_ifc', isCurrent: true }),
        }),
        revisions: [
          makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'approved_ifc', isCurrent: true }),
        ],
        canManage: true,
      })),
      approveIfc: approveSpy,
    });
    const reconciledRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: alreadyApprovedClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 6000,
    });
    expect(reconciledRes.syncedCount).toBe(1);
    expect(reconciledRes.remainingCount).toBe(0);
    expect(approveSpy).not.toHaveBeenCalled();

    // Case 4: Current IFC revision is unchanged on server -> replayed with original idempotency key.
    await queue.wipe();
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
        idempotencyKey: replayKey,
        outcomeUnknown: true,
      },
      crypto,
      7000,
    );
    const unchangedClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({ currentRevision: null }),
        revisions: [
          makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'in_review', isCurrent: false }),
        ],
        canManage: true,
      })),
      approveIfc: approveSpy,
    });
    const replayRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: unchangedClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 8000,
    });
    expect(replayRes.syncedCount).toBe(1);
    expect(replayRes.remainingCount).toBe(0);
    expect(approveSpy).toHaveBeenCalledTimes(1);
    expect(approveSpy).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: replayKey }));
  });

  it('preserves outcomeUnknown across later 429 errors and chains expectedCurrentRevisionId across queued supersede + approve_ifc', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();

    // 1. A later 429 must NOT erase outcomeUnknown on queued creates or actions
    await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'A-429',
        title: 'Rate limited create',
        discipline: 'architectural',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: '',
        portalVisible: false,
        outcomeUnknown: true,
      },
      crypto,
      1000,
    );
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'supersede',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        outcomeUnknown: true,
      },
      crypto,
      1000,
    );
    const rateLimitedClient = makeClient({
      create: vi.fn(async () => {
        const err = new Error('Too many requests') as Error & { status: number };
        err.status = 429;
        throw err;
      }),
      supersede: vi.fn(async () => {
        const err = new Error('Too many requests') as Error & { status: number };
        err.status = 429;
        throw err;
      }),
    });
    const rlRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: rateLimitedClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 2000,
    });
    expect(rlRes.state.drawings[0]?.outcomeUnknown).toBe(true);
    expect(rlRes.state.actions[0]?.outcomeUnknown).toBe(true);

    // 2. Offline supersede(REV-A) followed by approve_ifc(REV-B, expectedCurrentRevisionId: REV-A)
    await queue.wipe();
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'supersede',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
      },
      crypto,
      3000,
    );
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_2,
        revisionCode: 'REV-B',
        kind: 'approve_ifc',
        reviewNote: 'Approve B after superseding A',
        expectedUpdatedAt: '2026-12-20T09:05:00.000Z',
        expectedCurrentRevisionId: REV_ID_1,
      },
      crypto,
      3001,
    );

    let currentRev: DrawingRevisionItem | null = makeRevision({
      id: REV_ID_1,
      revisionCode: 'REV-A',
      status: 'approved_ifc',
      isCurrent: true,
    });
    const approveSpy = vi.fn(async () => {
      currentRev = makeRevision({
        id: REV_ID_2,
        revisionCode: 'REV-B',
        status: 'approved_ifc',
        isCurrent: true,
      });
      return { drawing: makeDrawing({ currentRevision: currentRev }), revision: currentRev, summary: makeSummary() };
    });
    const chainedClient = makeClient({
      supersede: vi.fn(async () => {
        currentRev = null;
        return {
          drawing: makeDrawing({ currentRevision: null }),
          revision: makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'superseded', isCurrent: false }),
          summary: makeSummary(),
        };
      }),
      get: vi.fn(async () => ({
        drawing: makeDrawing({ currentRevision: currentRev }),
        revisions: [
          makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'superseded', isCurrent: false }),
          makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', status: 'in_review', isCurrent: false }),
        ],
        canManage: true,
      })),
      approveIfc: approveSpy,
    });

    const chainRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: chainedClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 4000,
    });
    expect(chainRes.syncedCount).toBe(2);
    expect(chainRes.remainingCount).toBe(0);
    expect(approveSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks online IFC confirmation opened on stale cached detail and prevents forceRetry from resending permanently failed approvals/uploads', async () => {
    const revCId = '66666666-6666-4666-8666-666666666666';
    const approveSpy = vi.fn(async () => ({
      drawing: makeDrawing(),
      revision: makeRevision({ id: REV_ID_2 }),
      summary: makeSummary(),
    }));

    // 1. Modal opened offline/cached showing REV-A as current; office approves REV-C; user confirms REV-B online
    const staleOnlineClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({
          currentRevision: makeRevision({ id: revCId, revisionCode: 'REV-C', status: 'approved_ifc', isCurrent: true }),
        }),
        revisions: [
          makeRevision({ id: revCId, revisionCode: 'REV-C', status: 'approved_ifc', isCurrent: true }),
          makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', status: 'in_review', isCurrent: false }),
          makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'superseded', isCurrent: false }),
        ],
        canManage: true,
      })),
      approveIfc: approveSpy,
    });

    const onlineBlocked = await approveDrawingIfcWithPrecheckOnServer(staleOnlineClient, {
      projectId: PROJECT_ID,
      drawingId: DRAWING_ID_1,
      revisionId: REV_ID_2,
      expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
      expectedCurrentRevisionId: REV_ID_1,
      confirmed: true,
      idempotencyKey: '99999999-9999-4999-8999-999999999997',
    });
    expect(onlineBlocked.ok).toBe(false);
    if (!onlineBlocked.ok) {
      expect(onlineBlocked.code).toBe('PROJECT_DRAWING_IFC_CHANGED');
      expect(onlineBlocked.sentAttempt).toBe(false);
    }
    expect(approveSpy).not.toHaveBeenCalled();

    // 2. forceRetry must skip permanently failed items (retryable: false) even if current later reverts to null,
    //    while STILL retrying transient items that only exhausted DRAWINGS_QUEUE_MAX_ATTEMPTS.
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();

    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_2,
        revisionCode: 'REV-B',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
      },
      crypto,
      1000,
    );
    // First flush sees REV-C as current -> fails permanently with PROJECT_DRAWING_IFC_CHANGED (retryable: false)
    const firstFlush = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: staleOnlineClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 2000,
    });
    expect(firstFlush.state.actions[0]?.lastErrorCode).toBe('PROJECT_DRAWING_IFC_CHANGED');
    expect(firstFlush.state.actions[0]?.retryable).toBe(false);

    // Even if office later supersedes REV-C so currentRevision is null again, forceRetry MUST NOT auto-resend it
    const nullCurrentClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({ currentRevision: null }),
        revisions: [
          makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', status: 'in_review', isCurrent: false }),
        ],
        canManage: true,
      })),
      approveIfc: approveSpy,
    });
    const secondFlush = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: nullCurrentClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 3000,
    });
    expect(secondFlush.syncedCount).toBe(0);
    expect(approveSpy).not.toHaveBeenCalled();

    // Transient 429 that exhausts attempts keeps retryable: true so forceRetry CAN retry it once recovered
    await queue.wipe();
    await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'A-500',
        title: 'Exhausted transient item',
        discipline: 'architectural',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: '',
        portalVisible: false,
      },
      crypto,
      4000,
    );
    const busyClient = makeClient({
      create: vi.fn(async () => {
        const err = new Error('Busy') as Error & { status: number };
        err.status = 429;
        throw err;
      }),
    });
    let st = await queue.load(SCOPE_A);
    for (let i = 0; i < DRAWINGS_QUEUE_MAX_ATTEMPTS; i += 1) {
      const r = await flushDrawingsQueue({
        queue,
        scope: SCOPE_A,
        client: busyClient,
        getAccessToken: async () => 'tok',
        forceRetry: true,
        nowMs: () => 5000 + i * 1000,
      });
      st = r.state;
    }
    expect(st.drawings[0]?.status).toBe('failed');
    expect(st.drawings[0]?.attempts).toBe(DRAWINGS_QUEUE_MAX_ATTEMPTS);
    expect(st.drawings[0]?.retryable).toBe(true);

    // Now server recovers: forceRetry succeeds without needing per-item reset
    const createOkSpy = vi.fn(async () => ({
      drawing: makeDrawing({ drawingNumber: 'A-500' }),
      summary: makeSummary(),
    }));
    const recoveredFlush = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: makeClient({ create: createOkSpy }),
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 20_000,
    });
    expect(recoveredFlush.syncedCount).toBe(1);
    expect(recoveredFlush.remainingCount).toBe(0);
    expect(createOkSpy).toHaveBeenCalledTimes(1);
  });

  it('distinguishes superseded approval targets that never took effect from user-approved ones, backs off on precheck 5xx, and suggests unused offline revision codes', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();
    const approveSpy = vi.fn(async () => ({
      drawing: makeDrawing(),
      revision: makeRevision({ id: REV_ID_2 }),
      summary: makeSummary(),
    }));

    // 1a. Offline approval queued for REV-B; office supersedes REV-B without approving -> fails permanently (NOT synced)
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_2,
        revisionCode: 'REV-B',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
      },
      crypto,
      1000,
    );
    const supersededNeverApprovedClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({ currentRevision: null }),
        revisions: [
          makeRevision({
            id: REV_ID_2,
            revisionCode: 'REV-B',
            status: 'superseded',
            isCurrent: false,
            approvedBy: null,
          }),
        ],
        canManage: true,
      })),
      approveIfc: approveSpy,
    });
    const failedSuperseded = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: supersededNeverApprovedClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 2000,
    });
    expect(failedSuperseded.syncedCount).toBe(0);
    expect(failedSuperseded.failedCount).toBe(1);
    expect(failedSuperseded.state.actions[0]?.status).toBe('failed');
    expect(failedSuperseded.state.actions[0]?.retryable).toBe(false);
    expect(failedSuperseded.state.actions[0]?.lastErrorCode).toBe(
      'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED',
    );
    expect(approveSpy).not.toHaveBeenCalled();

    // 1b. outcomeUnknown approval where server confirms USER_A approved REV-B and it was later superseded -> reconciled
    await queue.wipe();
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_2,
        revisionCode: 'REV-B',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
        outcomeUnknown: true,
      },
      crypto,
      3000,
    );
    const supersededAfterOwnApprovalClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({ currentRevision: null }),
        revisions: [
          makeRevision({
            id: REV_ID_2,
            revisionCode: 'REV-B',
            status: 'superseded',
            isCurrent: false,
            approvedBy: USER_A,
          }),
        ],
        canManage: true,
      })),
      approveIfc: approveSpy,
    });
    const reconciledSuperseded = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: supersededAfterOwnApprovalClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 4000,
    });
    expect(reconciledSuperseded.syncedCount).toBe(1);
    expect(reconciledSuperseded.remainingCount).toBe(0);
    expect(approveSpy).not.toHaveBeenCalled();

    // 2. HTTP 503 on precheck for drawing 1 records attempts/backoff and continues to flush drawing 2's action
    await queue.wipe();
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
      },
      crypto,
      5000,
    );
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_2,
        drawingNumber: 'A-102',
        revisionId: REV_ID_2,
        revisionCode: 'REV-A',
        kind: 'supersede',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
      },
      crypto,
      5001,
    );
    const supersedeOkSpy = vi.fn(async () => ({
      drawing: makeDrawing({ id: DRAWING_ID_2, currentRevision: null }),
      revision: makeRevision({ id: REV_ID_2, status: 'superseded', isCurrent: false }),
      summary: makeSummary(),
    }));
    const precheck503Client = makeClient({
      get: vi.fn(async () => {
        const err = new Error('Service Unavailable') as Error & { status: number };
        err.status = 503;
        throw err;
      }),
      supersede: supersedeOkSpy,
    });
    const res503 = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: precheck503Client,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 6000,
    });
    expect(res503.stoppedReason).toBe('done');
    expect(res503.syncedCount).toBe(1);
    expect(res503.failedCount).toBe(1);
    expect(res503.state.actions).toHaveLength(1);
    expect(res503.state.actions[0]?.attempts).toBe(1);
    expect(res503.state.actions[0]?.nextRetryAt).toBeGreaterThan(6000);
    expect(supersedeOkSpy).toHaveBeenCalledTimes(1);

    // 3. Two queued approvals on the SAME drawing: REV-A gets transient 503 on precheck and backs off,
    //    REV-B succeeds as current IFC -> REV-A MUST NOT have its expectedCurrentRevisionId rebased to REV-B,
    //    so when REV-A retries it fails with PROJECT_DRAWING_IFC_CHANGED and never calls approveIfc for REV-A.
    await queue.wipe();
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'approve_ifc',
        reviewNote: 'Approve A',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
      },
      crypto,
      7000,
    );
    await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_2,
        revisionCode: 'REV-B',
        kind: 'approve_ifc',
        reviewNote: 'Approve B',
        expectedUpdatedAt: '2026-12-20T09:05:00.000Z',
        expectedCurrentRevisionId: null,
      },
      crypto,
      7001,
    );
    let getCalls = 0;
    let sameDrawingCurrent: DrawingRevisionItem | null = null;
    const approvedIds: string[] = [];
    const sameDrawingApproveSpy = vi.fn(async (input: { revisionId: string }) => {
      approvedIds.push(input.revisionId);
      sameDrawingCurrent = makeRevision({
        id: input.revisionId,
        revisionCode: input.revisionId === REV_ID_2 ? 'REV-B' : 'REV-A',
        status: 'approved_ifc',
        isCurrent: true,
      });
      return {
        drawing: makeDrawing({ currentRevision: sameDrawingCurrent }),
        revision: sameDrawingCurrent,
        summary: makeSummary(),
      };
    });
    const sameDrawingClient = makeClient({
      get: vi.fn(async () => {
        getCalls += 1;
        if (getCalls === 1) {
          const err = new Error('Service Unavailable') as Error & { status: number };
          err.status = 503;
          throw err;
        }
        return {
          drawing: makeDrawing({ currentRevision: sameDrawingCurrent }),
          revisions: [
            makeRevision({
              id: REV_ID_1,
              revisionCode: 'REV-A',
              status: 'in_review',
              isCurrent: false,
            }),
            makeRevision({
              id: REV_ID_2,
              revisionCode: 'REV-B',
              status: sameDrawingCurrent?.id === REV_ID_2 ? 'approved_ifc' : 'in_review',
              isCurrent: sameDrawingCurrent?.id === REV_ID_2,
            }),
          ],
          canManage: true,
        };
      }),
      approveIfc: sameDrawingApproveSpy,
    });

    // Pass 1: REV-A precheck fails with 503 (backs off), REV-B succeeds as current IFC
    const pass1 = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: sameDrawingClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 8000,
    });
    expect(pass1.syncedCount).toBe(1);
    expect(pass1.failedCount).toBe(1);
    expect(approvedIds).toEqual([REV_ID_2]);
    // Earlier REV-A MUST still expect null (never rebased backward to REV-B)
    expect(pass1.state.actions[0]?.revisionId).toBe(REV_ID_1);
    expect(pass1.state.actions[0]?.expectedCurrentRevisionId).toBe(null);

    // Pass 2: REV-A retries -> sees REV-B as current IFC -> blocked permanently, never calls approveIfc for REV-A
    const pass2 = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: sameDrawingClient,
      getAccessToken: async () => 'tok',
      forceRetry: true,
      nowMs: () => 20_000,
    });
    expect(pass2.syncedCount).toBe(0);
    expect(pass2.failedCount).toBe(1);
    expect(pass2.state.actions[0]?.lastErrorCode).toBe('PROJECT_DRAWING_IFC_CHANGED');
    expect(pass2.state.actions[0]?.retryable).toBe(false);
    expect(approvedIds).toEqual([REV_ID_2]);

    // 4. Offline revision code suggestion falls back to latestRevision and skips queued codes
    expect(
      suggestNextDrawingRevisionCode([], {
        fallbackRevisions: [makeRevision({ revisionCode: 'REV-A' })],
        queuedRevisionCodes: ['REV-B'],
      }),
    ).toBe('REV-C');
    expect(
      suggestNextDrawingRevisionCode([], {
        fallbackRevisions: [null],
        queuedRevisionCodes: ['REV-A'],
      }),
    ).toBe('REV-B');
  });

  it('rejects stale-epoch enqueueRevision after mid-flight org wipe', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();

    const epochBeforeWipe = queue.epoch();
    await queue.wipe();

    const res = await queue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-Z',
        revisionStatus: 'draft',
        changeSummary: '',
        reviewNote: '',
        localUri: 'file:///tmp/rev-z.png',
        filename: 'rev-z.png',
        mimeType: 'image/png',
        sizeBytes: 12,
        sha256: null,
      },
      crypto,
      1000,
      { expectedEpoch: epochBeforeWipe },
    );
    expect(res).toEqual({ ok: false, reason: 'stale_scope' });
    expect(countDrawingsQueueItems(await queue.load(SCOPE_A))).toBe(0);
  });

  it('preserves untouched long text on partial update, schedules open-sheet auto-retry, and prefers localized errors', () => {
    const longDesc = 'D'.repeat(2000);
    const original = makeDrawing({ description: longDesc, title: 'Original title' });
    const partial = buildDrawingUpdatePayload(original, {
      drawingNumber: original.drawingNumber,
      title: 'Updated title',
      discipline: original.discipline,
      sheetSize: original.sheetSize,
      scaleLabel: original.scaleLabel,
      description: longDesc,
      portalVisible: original.portalVisible,
    });
    expect(partial.changed).toBe(true);
    expect(partial.patch).toEqual({ title: 'Updated title' });
    expect('description' in partial.patch).toBe(false);

    const unchanged = buildDrawingUpdatePayload(original, {
      drawingNumber: original.drawingNumber,
      title: original.title,
      discipline: original.discipline,
      sheetSize: original.sheetSize,
      scaleLabel: original.scaleLabel,
      description: longDesc,
      portalVisible: original.portalVisible,
    });
    expect(unchanged.changed).toBe(false);

    const scheduleFuture = computeNextDrawingsQueueRetryAt(
      {
        drawings: [
          {
            localId: 'l1',
            projectId: PROJECT_ID,
            drawingNumber: 'A-101',
            title: 'Test',
            discipline: 'architectural',
            sheetSize: '',
            scaleLabel: '',
            description: '',
            portalVisible: false,
            idempotencyKey: '99999999-9999-4999-8999-999999999993',
            status: 'pending',
            attempts: 1,
            nextRetryAt: 15_000,
            lastErrorCode: null,
            lastError: null,
            retryable: true,
            outcomeUnknown: false,
            createdAt: 1_000,
          },
        ],
        revisions: [],
        actions: [],
      },
      { projectId: PROJECT_ID, nowMs: 5_000 },
    );
    expect(scheduleFuture).toEqual({ eligibleNow: false, earliestRetryAt: 15_000 });

    const scheduleOtherProject = computeNextDrawingsQueueRetryAt(
      {
        drawings: [
          {
            localId: 'l1',
            projectId: PROJECT_ID,
            drawingNumber: 'A-101',
            title: 'Test',
            discipline: 'architectural',
            sheetSize: '',
            scaleLabel: '',
            description: '',
            portalVisible: false,
            idempotencyKey: '99999999-9999-4999-8999-999999999993',
            status: 'pending',
            attempts: 0,
            nextRetryAt: null,
            lastErrorCode: null,
            lastError: null,
            retryable: true,
            outcomeUnknown: false,
            createdAt: 1_000,
          },
        ],
        revisions: [],
        actions: [],
      },
      { projectId: DRAWING_ID_2, nowMs: 5_000 },
    );
    expect(scheduleOtherProject).toEqual({ eligibleNow: false, earliestRetryAt: null });

    const localized = formatDrawingOutcomeError(
      { kind: 'conflict', code: 'PROJECT_DRAWING_NUMBER_TAKEN', message: 'Raw English error' },
      (key, params) => `${key}:${params?.['gm'] ?? ''}`,
      'Vy',
    );
    expect(localized).toBe('teamwork.drawings.error.numberTaken:');

    const localizedBusy = formatDrawingOutcomeError(
      { kind: 'busy', code: 'AI_BUSY', message: 'Rate limited' },
      (key, params) => `${key}:${params?.['gm'] ?? ''}`,
      'Vy',
    );
    expect(localizedBusy).toBe('teamwork.drawings.advisor.aiState.busy:Vy');

    const localizedRateLimited = formatDrawingOutcomeError(
      { kind: 'busy', code: 'RATE_LIMITED', message: 'Too many requests' },
      (key, params) => `${key}:${params?.['gm'] ?? ''}`,
      'Vy',
    );
    expect(localizedRateLimited).toBe('teamwork.drawings.error.rateLimited:');

    const localizedInvalidFile = formatDrawingOutcomeError(
      { kind: 'unknown', code: 'INVALID_FILE', message: null },
      (key, params) => `${key}:${params?.['gm'] ?? ''}`,
      'Vy',
    );
    expect(localizedInvalidFile).toBe('teamwork.drawings.error.invalidFile:');
  });
});

describe('Authenticated HTTP revision upload and header-only preview fetch', () => {
  it('uploads via multipart FormData with Bearer + x-org-slug and zero URL tokens', async () => {
    let seenUrl = '';
    let seenHeaders: HeadersInit | undefined;
    let seenFileField: unknown = null;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenHeaders = init?.headers;
      if (init?.body instanceof FormData) {
        seenFileField = init.body.get('file');
      }
      return new Response(
        JSON.stringify({
          drawing: makeDrawing(),
          revision: makeRevision({ revisionCode: 'REV-B', status: 'in_review', isCurrent: false }),
          summary: makeSummary(),
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const outcome = await uploadSingleDrawingRevisionOnServer(
      {
        serverUrl: 'https://api.ludy.vn',
        orgSlug: 'acme-vn',
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        revisionCode: 'REV-B',
        status: 'in_review',
        changeSummary: 'Added wall detail',
        asset: {
          uri: null,
          bytes: makePngBytes(),
          filename: 'rev-b.png',
          mimeType: 'image/png',
          sizeBytes: 12,
        },
      },
      { fetchFn, getAccessToken: async () => 'secret-token' },
    );

    expect(outcome.ok).toBe(true);
    expect(seenFileField instanceof Blob).toBe(true);
    expect(seenUrl).toBe(
      `https://api.ludy.vn/api/projects/${PROJECT_ID}/drawings/${DRAWING_ID_1}/revisions`,
    );
    expect(seenUrl).not.toContain('secret-token');
    const hdr = seenHeaders as Record<string, string>;
    expect(hdr['authorization'] ?? hdr['Authorization']).toContain('secret-token');
  });

  it('fetches authenticated image/PDF preview with zero query tokens and rejects SVG', async () => {
    const pngFetch = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(`https://api.ludy.vn/api/projects/drawings/revisions/${REV_ID_1}`);
      return new Response(makePngBytes().buffer, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '12' },
      });
    }) as unknown as typeof fetch;

    const imgOutcome = await fetchDrawingRevisionFileOnServer(
      { serverUrl: 'https://api.ludy.vn', orgSlug: 'acme-vn', revisionId: REV_ID_1 },
      { fetchFn: pngFetch, getAccessToken: async () => 'tok' },
    );
    expect(imgOutcome.ok).toBe(true);
    if (imgOutcome.ok && imgOutcome.value.kind === 'image') {
      expect(imgOutcome.value.dataUri.startsWith('data:image/png;base64,')).toBe(true);
    }

    const pdfFetch = vi.fn(async () => {
      return new Response(makePdfBytes().buffer, {
        status: 200,
        headers: { 'content-type': 'application/pdf', 'content-length': '9' },
      });
    }) as unknown as typeof fetch;

    const pdfOutcome = await fetchDrawingRevisionFileOnServer(
      { serverUrl: 'https://api.ludy.vn', orgSlug: 'acme-vn', revisionId: REV_ID_1 },
      { fetchFn: pdfFetch, getAccessToken: async () => 'tok' },
    );
    expect(pdfOutcome.ok).toBe(true);
    if (pdfOutcome.ok) expect(pdfOutcome.value.kind).toBe('pdf');

    const svgFetch = vi.fn(async () => {
      return new Response('<svg/>', {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      });
    }) as unknown as typeof fetch;

    const svgOutcome = await fetchDrawingRevisionFileOnServer(
      { serverUrl: 'https://api.ludy.vn', orgSlug: 'acme-vn', revisionId: REV_ID_1 },
      { fetchFn: svgFetch, getAccessToken: async () => 'tok' },
    );
    expect(svgOutcome.ok).toBe(false);

    const webTarget = buildProjectDrawingWebUrl('https://api.ludy.vn', 'acme-vn', PROJECT_ID);
    expect(webTarget?.url).toContain(`/acme-vn/projects/${PROJECT_ID}?view=drawings`);
  });
});

describe('Click-only @Vy (gm) IFC Readiness Advisor & DESIGN.md 1.1 compliance', () => {
  it('handles 402 budget_exhausted, 429 busy, and ai_off/ai_paused deterministic fallbacks cleanly', async () => {
    const budgetClient = makeClient(undefined, vi.fn(async () => {
      const err = new Error('Budget exhausted') as Error & { status: number; code: string };
      err.status = 402;
      err.code = 'AI_BUDGET_EXHAUSTED';
      throw err;
    }));
    const r402 = await runDrawingAdvisorOnServer(budgetClient, { projectId: PROJECT_ID, locale: 'vi' });
    expect(r402.ok).toBe(false);
    if (!r402.ok) expect(r402.kind).toBe('budget_exhausted');

    const busyClient = makeClient(undefined, vi.fn(async () => {
      const err = new Error('Busy') as Error & { status: number; code: string };
      err.status = 429;
      err.code = 'AI_BUSY';
      throw err;
    }));
    const rBusy = await runDrawingAdvisorOnServer(busyClient, { projectId: PROJECT_ID, locale: 'vi' });
    expect(rBusy.ok).toBe(false);
    if (!rBusy.ok) expect(rBusy.kind).toBe('busy');

    const aiOffClient = makeClient(
      undefined,
      vi.fn(async () => ({
        ...(await makeClient().projects.drawingAdvisor.analyze({ projectId: PROJECT_ID, locale: 'vi' })),
        mode: 'deterministic_fallback' as const,
        aiState: 'ai_off' as const,
      })),
    );
    const rOff = await runDrawingAdvisorOnServer(aiOffClient, { projectId: PROJECT_ID, locale: 'vi' });
    expect(rOff.ok).toBe(true);
    if (rOff.ok) {
      expect(rOff.value.aiState).toBe('ai_off');
      expect(rOff.value.mode).toBe('deterministic_fallback');
    }
  });

  it('guarantees zero auto-run on mount/filter/project change and zero coworker chat buttons (DESIGN.md 1.1)', () => {
    const advisorSrc = readFileSync(
      resolve(__dirname, '../src/screens/teamwork/DrawingsAdvisorCard.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      resolve(__dirname, '../src/screens/teamwork/ProjectDrawingsSheet.tsx'),
      'utf8',
    );

    // Every useEffect in DrawingsAdvisorCard must NOT call runDrawingAdvisorOnServer or handleRunAdvisor
    const effects = advisorSrc.match(/useEffect\s*\([\s\S]*?\}\s*,/g) ?? [];
    for (const eff of effects) {
      expect(eff).not.toContain('runDrawingAdvisorOnServer');
      expect(eff).not.toContain('handleRunAdvisor');
      expect(eff).not.toContain('drawingAdvisor');
    }

    // Must wire tap-to-focus drawing from advisor and preserve metered results across list <-> detail
    expect(advisorSrc).toContain('onSelectDrawing');
    expect(advisorSrc).toContain('cachedResultsByKey');
    expect(sheetSrc).toContain('handleFocusDrawingFromAdvisor');
    expect(sheetSrc).toContain('advisorResultsByKey');

    // Open-sheet auto-retry, modal error visibility, partial update diff, live-detail protection, stable refs, and cooldowns
    expect(sheetSrc).toContain('computeNextDrawingsQueueRetryAt');
    expect(sheetSrc).toContain('computeDrawingsFlushCooldownMs');
    expect(sheetSrc).toContain('shouldApplyCachedDrawingDetail');
    expect(sheetSrc).toContain('shouldApplyCachedProjectList');
    expect(sheetSrc).toContain('approveDrawingIfcWithPrecheckOnServer');
    expect(sheetSrc).toContain('reloadCurrentList');
    expect(sheetSrc).toContain('clearRevokedProjectState');
    expect(sheetSrc).toContain('purgeDrawingsCacheOnError');
    expect(sheetSrc).toContain('isDrawingsProjectAccessRevokedKind');
    expect(sheetSrc).toContain('isQueuedDrawingIdempotencyExpired');
    expect(sheetSrc).toContain('teamwork.drawings.queue.idempotencyExpired');
    expect(sheetSrc).toContain('resolveOfflinePreviewState');
    expect(sheetSrc).toContain("listSource === 'cache' || detailSource === 'cache'");
    expect(sheetSrc).toContain("outcome.code === 'PROJECT_NOT_FOUND'");
    expect(advisorSrc).toContain('rec.drawingNumber ? `${rec.drawingNumber} · ${rec.title}` : rec.title');
    expect(sheetSrc).toContain('if (isOfflineOrReadOnly && lastServerQueryRef.current)');
    expect(sheetSrc).toContain('fallbackRevisions');
    expect(sheetSrc).toContain('summary?.totalDrawings ?? snapshot?.items.length');
    expect(sheetSrc).toContain('DRAWINGS_LIST_LIMIT');
    expect(sheetSrc).toContain('onKernelErrorRef');
    expect(sheetSrc).toContain('expectedCurrentRevisionId');
    expect(sheetSrc).toContain('expectedEpoch: startEpoch');
    expect(sheetSrc).toContain('teamwork.drawings.list.truncatedOnline');
    expect(sheetSrc).toContain('prevOfflineRef');
    expect(sheetSrc).toContain('approveError');
    expect(sheetSrc).toContain("setApproveNote('')");
    expect(sheetSrc).toContain('buildDrawingUpdatePayload');
    expect(sheetSrc).toContain("detailSource !== 'live'");
    expect(sheetSrc).toContain('outcomeUnknown: true');

    // DESIGN.md 1.1: no "Hỏi <coworker>" buttons or separate coworker chat drawers
    for (const src of [advisorSrc, sheetSrc]) {
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src).not.toContain('CoworkerChatDrawer');
    }
  });
});

describe('Bilingual i18n parity and app wiring checks', () => {
  it('maintains 1:1 VI/EN keys, identical placeholders, zero em dashes, and full Vietnamese diacritics', () => {
    const viKeys = Object.keys(DRAWINGS_MESSAGES_VI).sort();
    const enKeys = Object.keys(DRAWINGS_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);

    const placeholderRe = /\{[a-zA-Z0-9_]+\}/g;
    for (const key of viKeys) {
      const viVal = DRAWINGS_MESSAGES_VI[key as keyof typeof DRAWINGS_MESSAGES_VI];
      const enVal = DRAWINGS_MESSAGES_EN[key as keyof typeof DRAWINGS_MESSAGES_EN];
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      // Zero em dashes
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2014');
      // Identical placeholder sets
      const viPh = [...(viVal.match(placeholderRe) ?? [])].sort();
      const enPh = [...(enVal.match(placeholderRe) ?? [])].sort();
      expect(viPh).toEqual(enPh);
    }

    // Verify Vietnamese diacritics are present across VI strings
    const allVi = Object.values(DRAWINGS_MESSAGES_VI).join(' ');
    expect(allVi).toMatch(/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i);
  });

  it('wires drawings cache, queue, session wipe, privacy disconnect, Pulse triggers, and workspace sheet', () => {
    const runtimeSrc = readFileSync(resolve(__dirname, '../src/runtime.ts'), 'utf8');
    const appSrc = readFileSync(resolve(__dirname, '../src/App.tsx'), 'utf8');
    const privacySrc = readFileSync(resolve(__dirname, '../src/screens/account/AccountPrivacyScreen.tsx'), 'utf8');
    const pulseSrc = readFileSync(resolve(__dirname, '../src/screens/teamwork/ProjectsPulseView.tsx'), 'utf8');
    const workspaceSrc = readFileSync(resolve(__dirname, '../src/screens/teamwork/TeamworkWorkspaceScreen.tsx'), 'utf8');

    expect(runtimeSrc).toContain('teamworkDrawingsCache');
    expect(runtimeSrc).toContain('teamworkDrawingsQueue');
    expect(runtimeSrc).toContain('bindDrawingsSessionWipe');

    expect(appSrc).toContain('teamworkDrawingsCache.clear()');
    expect(appSrc).toContain('teamworkDrawingsQueue.clear()');
    expect(appSrc).toContain('clearTeamworkDrawingsCache');
    expect(appSrc).toContain('clearTeamworkDrawingsQueue');

    expect(privacySrc).toContain('watchDrawingsQueuePendingCount');
    expect(privacySrc).toContain('clearTeamworkDrawingsCache');
    expect(privacySrc).toContain('clearTeamworkDrawingsQueue');

    expect(pulseSrc).toContain('onOpenDrawings');
    expect(workspaceSrc).toContain('ProjectDrawingsSheet');
    expect(workspaceSrc).toContain('flushDrawingsQueue');
  });
});

describe('Round 10 reliability & security regressions (atomic chunk writes, revocation purge, upload crash reconciliation, offline preview)', () => {
  it('preserves existing offline queue intact when kv.set throws mid-write across chunks', async () => {
    const backing = new Map<string, string>();
    let failOnChunkKey: string | null = null;
    const flakyKv: KeyValue = {
      get: async (k) => backing.get(k) ?? null,
      set: async (k, v) => {
        if (failOnChunkKey && k.includes(failOnChunkKey)) {
          throw new Error('SecureStore write interrupted');
        }
        backing.set(k, v);
      },
      remove: async (k) => {
        backing.delete(k);
      },
    };

    const queue = createTeamworkDrawingsQueue(flakyKv);
    const crypto = createFakeCrypto();

    // Seed two large queued items so the queue spans multiple KV chunks (>1600 bytes)
    const longDesc = 'Field markup detail '.repeat(60);
    const first = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'A-101',
        title: 'Ground Floor Plan',
        discipline: 'architectural',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: longDesc,
        portalVisible: false,
      },
      crypto,
      1_000,
    );
    expect(first.ok).toBe(true);

    const second = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'S-201',
        title: 'Foundation Layout',
        discipline: 'structural',
        sheetSize: 'A1',
        scaleLabel: '1:50',
        description: longDesc,
        portalVisible: false,
      },
      crypto,
      2_000,
    );
    expect(second.ok).toBe(true);

    // Force mid-write failure on chunk 1 of the next generation
    failOnChunkKey = '.c1';
    const third = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'M-301',
        title: 'Chilled Water Loop',
        discipline: 'mep',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: longDesc,
        portalVisible: false,
      },
      crypto,
      3_000,
    );
    expect(third.ok).toBe(false);

    // Earlier queue MUST still load completely intact (zero data loss, zero staged leftovers)
    failOnChunkKey = null;
    const loaded = await queue.load(SCOPE_A);
    expect(loaded.drawings.map((d) => d.drawingNumber)).toEqual(['A-101', 'S-201']);
    expect(Array.from(backing.keys()).some((k) => k.endsWith('.stage'))).toBe(false);

    // A subsequent write after recovery succeeds cleanly
    const recovered = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'M-301',
        title: 'Chilled Water Loop',
        discipline: 'mep',
        sheetSize: 'A1',
        scaleLabel: '1:100',
        description: longDesc,
        portalVisible: false,
      },
      crypto,
      4_000,
    );
    expect(recovered.ok).toBe(true);
    const afterRecovery = await queue.load(SCOPE_A);
    expect(afterRecovery.drawings.map((d) => d.drawingNumber)).toEqual(['A-101', 'S-201', 'M-301']);
  });

  it('evicts cached drawings on forbidden, not-found, and module-disabled responses (list and detail)', async () => {
    const cache = createTeamworkDrawingsCache(createMemoryKv());
    const d1 = makeDrawing({ id: DRAWING_ID_1, drawingNumber: 'A-101' });
    const d2 = makeDrawing({ id: DRAWING_ID_2, drawingNumber: 'A-102' });
    const seed = async () => {
      await cache.saveProject(SCOPE_A, {
        projectId: PROJECT_ID,
        items: [d1, d2],
        summary: makeSummary({ totalDrawings: 2 }),
        canManage: true,
        savedAt: 1000,
      });
      await cache.saveDetail(SCOPE_A, {
        projectId: PROJECT_ID,
        drawing: d1,
        revisions: [makeRevision({ id: REV_ID_1, drawingId: DRAWING_ID_1 })],
        canManage: true,
        savedAt: 1000,
      });
      await cache.saveDetail(SCOPE_A, {
        projectId: PROJECT_ID,
        drawing: d2,
        revisions: [makeRevision({ id: REV_ID_2, drawingId: DRAWING_ID_2 })],
        canManage: true,
        savedAt: 1000,
      });
    };

    expect(isDrawingsProjectAccessRevokedKind('forbidden')).toBe(true);
    expect(isDrawingsProjectAccessRevokedKind('not-found')).toBe(true);
    expect(isDrawingsProjectAccessRevokedKind('module-disabled')).toBe(true);
    expect(isDrawingsProjectAccessRevokedKind('offline')).toBe(false);
    expect(isDrawingsProjectAccessRevokedKind('mfa')).toBe(false);

    // 1. List forbidden / not-found / module-disabled evicts entire project + all cached details
    for (const kind of ['forbidden', 'not-found', 'module-disabled'] as const) {
      await seed();
      const purged = await purgeDrawingsCacheOnError({
        kind,
        cache,
        scope: SCOPE_A,
        projectId: PROJECT_ID,
      });
      expect(purged).toBe(true);
      expect(await cache.loadProject(SCOPE_A, PROJECT_ID)).toBeNull();
      expect(await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_1)).toBeNull();
      expect(await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_2)).toBeNull();
    }

    // 2. Detail forbidden / module-disabled also evicts entire project
    for (const kind of ['forbidden', 'module-disabled'] as const) {
      await seed();
      const purged = await purgeDrawingsCacheOnError({
        kind,
        cache,
        scope: SCOPE_A,
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
      });
      expect(purged).toBe(true);
      expect(await cache.loadProject(SCOPE_A, PROJECT_ID)).toBeNull();
      expect(await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_1)).toBeNull();
      expect(await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_2)).toBeNull();
    }

    // 3. Detail not-found evicts only that drawing and keeps sibling drawing intact
    await seed();
    const purgedSingle = await purgeDrawingsCacheOnError({
      kind: 'not-found',
      cache,
      scope: SCOPE_A,
      projectId: PROJECT_ID,
      drawingId: DRAWING_ID_1,
    });
    expect(purgedSingle).toBe(true);
    expect(await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_1)).toBeNull();
    expect(await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_2)).not.toBeNull();
    const remainingProj = await cache.loadProject(SCOPE_A, PROJECT_ID);
    expect(remainingProj?.items.map((it) => it.id)).toEqual([DRAWING_ID_2]);

    // 4. Offline error does NOT evict cached drawings
    const purgedOffline = await purgeDrawingsCacheOnError({
      kind: 'offline',
      cache,
      scope: SCOPE_A,
      projectId: PROJECT_ID,
    });
    expect(purgedOffline).toBe(false);
    expect(await cache.loadProject(SCOPE_A, PROJECT_ID)).not.toBeNull();
  });

  it('persists outcomeUnknown before photo upload POST so crash-after-commit reconciles EXIF-stripped retries, while restoring false on definitive 409/401', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x01, 0x02, 0x03, 0x04]);
    const localSha = await computeBytesSha256Hex(rawBytes);

    await queue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-B',
        revisionStatus: 'draft',
        changeSummary: 'Site slab markup',
        reviewNote: '',
        localUri: 'file:///cache/slab-photo.jpg',
        filename: 'slab-photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawBytes.byteLength,
        sha256: localSha,
      },
      crypto,
      10_000,
    );

    // Verify outcomeUnknown is persisted to KV BEFORE the POST fires (simulating app kill mid-POST)
    let persistedBeforePost = false;
    const crashFetch = vi.fn(async () => {
      const snap = await queue.load(SCOPE_A);
      persistedBeforePost = snap.revisions[0]?.outcomeUnknown === true;
      throw new Error('process killed mid-flight');
    });

    await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: makeClient(),
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn: crashFetch as unknown as typeof fetch,
      nowMs: () => 11_000,
    });
    expect(persistedBeforePost).toBe(true);
    const afterCrash = await queue.load(SCOPE_A);
    expect(afterCrash.revisions[0]?.outcomeUnknown).toBe(true);

    // Retry after restart: server committed the photo and stripped EXIF (different sha256),
    // so retry gets 409 PROJECT_DRAWING_REVISION_CODE_TAKEN -> must reconcile cleanly as synced!
    const strippedServerRev = makeRevision({
      id: REV_ID_2,
      drawingId: DRAWING_ID_1,
      revisionCode: 'REV-B',
      status: 'draft',
      filename: 'slab-photo.jpg',
      mimeType: 'image/jpeg',
      byteSize: rawBytes.byteLength - 2,
      sha256: 'f'.repeat(64),
      changeSummary: 'Site slab markup',
      reviewNote: '',
      createdBy: USER_A,
      createdAt: new Date(11_500).toISOString(),
    });
    const conflictFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ code: 'PROJECT_DRAWING_REVISION_CODE_TAKEN', message: 'Code taken' }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
    );
    const reconcileClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({ id: DRAWING_ID_1 }),
        revisions: [strippedServerRev],
        canManage: true,
      })),
    });

    const retryRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: reconcileClient,
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn: conflictFetch as unknown as typeof fetch,
      forceRetry: true,
      nowMs: () => 20_000,
    });
    expect(retryRes.syncedCount).toBe(1);
    expect((await queue.load(SCOPE_A)).revisions).toHaveLength(0);

    // Separate check: first-attempt definitive 409 (teammate uploaded REV-C while we were offline)
    // must restore outcomeUnknown=false and NOT falsely reconcile a different photo
    await queue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-C',
        revisionStatus: 'draft',
        changeSummary: 'My draft',
        reviewNote: '',
        localUri: 'file:///cache/rev-c.jpg',
        filename: 'rev-c.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawBytes.byteLength,
        sha256: localSha,
      },
      crypto,
      30_000,
    );
    const sameUserDifferentRev = makeRevision({
      id: REV_ID_2,
      drawingId: DRAWING_ID_1,
      revisionCode: 'REV-C',
      status: 'draft',
      filename: 'rev-c.jpg',
      mimeType: 'image/jpeg',
      byteSize: rawBytes.byteLength - 1,
      sha256: 'e'.repeat(64),
      changeSummary: 'My draft',
      reviewNote: '',
      createdBy: USER_A,
      createdAt: new Date(30_500).toISOString(),
    });
    const firstAttemptConflictClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({ id: DRAWING_ID_1 }),
        revisions: [sameUserDifferentRev],
        canManage: true,
      })),
    });
    const defConflictRes = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: firstAttemptConflictClient,
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn: conflictFetch as unknown as typeof fetch,
      nowMs: () => 31_000,
    });
    expect(defConflictRes.syncedCount).toBe(0);
    expect(defConflictRes.failedCount).toBe(1);
    const afterDefConflict = await queue.load(SCOPE_A);
    expect(afterDefConflict.revisions[0]?.outcomeUnknown).toBe(false);
    expect(afterDefConflict.revisions[0]?.status).toBe('failed');

    // Separate check: first-attempt 401 auth stops flush and restores outcomeUnknown=false
    const kvAuth = createMemoryKv();
    const queueAuth = createTeamworkDrawingsQueue(kvAuth);
    await queueAuth.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-D',
        revisionStatus: 'draft',
        changeSummary: 'Auth test',
        reviewNote: '',
        localUri: 'file:///cache/rev-d.jpg',
        filename: 'rev-d.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawBytes.byteLength,
        sha256: localSha,
      },
      crypto,
      40_000,
    );
    const unauthFetch = vi.fn(
      async () => new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status: 401 }),
    );
    const authRes = await flushDrawingsQueue({
      queue: queueAuth,
      scope: SCOPE_A,
      client: makeClient(),
      getAccessToken: async () => 'expired',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn: unauthFetch as unknown as typeof fetch,
      nowMs: () => 41_000,
    });
    expect(authRes.stoppedReason).toBe('auth');
    expect((await queueAuth.load(SCOPE_A)).revisions[0]?.outcomeUnknown).toBe(false);

    // 100th-revision lost-response reconciliation: server returns PROJECT_DRAWING_REVISION_LIMIT
    // before checking code uniqueness when the 100th revision already landed before timeout.
    const kvLimit = createMemoryKv();
    const queueLimit = createTeamworkDrawingsQueue(kvLimit);
    await queueLimit.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-100',
        revisionStatus: 'draft',
        changeSummary: 'Hundredth revision',
        reviewNote: '',
        localUri: 'file:///cache/rev-100.jpg',
        filename: 'rev-100.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawBytes.byteLength,
        sha256: localSha,
        outcomeUnknown: true,
      },
      crypto,
      50_000,
    );
    const limitFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ code: 'PROJECT_DRAWING_REVISION_LIMIT', message: 'Max 100 revisions' }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
    );
    const limitServerRev = makeRevision({
      id: REV_ID_2,
      drawingId: DRAWING_ID_1,
      revisionCode: 'REV-100',
      status: 'draft',
      filename: 'rev-100.jpg',
      mimeType: 'image/jpeg',
      byteSize: rawBytes.byteLength - 2,
      sha256: 'd'.repeat(64),
      changeSummary: 'Hundredth revision',
      reviewNote: '',
      createdBy: USER_A,
      createdAt: new Date(50_500).toISOString(),
    });
    const limitClient = makeClient({
      get: vi.fn(async () => ({
        drawing: makeDrawing({ id: DRAWING_ID_1 }),
        revisions: [limitServerRev],
        canManage: true,
      })),
    });
    const limitRes = await flushDrawingsQueue({
      queue: queueLimit,
      scope: SCOPE_A,
      client: limitClient,
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn: limitFetch as unknown as typeof fetch,
      forceRetry: true,
      nowMs: () => 55_000,
    });
    expect(limitRes.syncedCount).toBe(1);
    expect((await queueLimit.load(SCOPE_A)).revisions).toHaveLength(0);
  });

  it('preserves an already-loaded drawing preview in memory when going offline', () => {
    const loadedData = {
      kind: 'image' as const,
      dataUri: 'data:image/jpeg;base64,AAAA',
      mimeType: 'image/jpeg' as const,
      sizeBytes: 1234,
    };
    const preserved = resolveOfflinePreviewState(
      { revisionId: REV_ID_1, loading: false, data: loadedData, error: null },
      REV_ID_1,
      'Offline unavailable',
    );
    expect(preserved).toEqual({
      revisionId: REV_ID_1,
      loading: false,
      data: loadedData,
      error: null,
    });

    const missing = resolveOfflinePreviewState(
      { revisionId: REV_ID_1, loading: false, data: loadedData, error: null },
      REV_ID_2,
      'Offline unavailable',
    );
    expect(missing).toEqual({
      revisionId: REV_ID_2,
      loading: false,
      data: null,
      error: 'Offline unavailable',
    });

    const unloaded = resolveOfflinePreviewState(
      { revisionId: REV_ID_1, loading: true, data: null, error: null },
      REV_ID_1,
      'Offline unavailable',
    );
    expect(unloaded).toEqual({
      revisionId: REV_ID_1,
      loading: false,
      data: null,
      error: 'Offline unavailable',
    });
  });

  it('invalidates stale cached drawing detail when saveProject caches a newer IFC revision (including beyond 120-item trim)', async () => {
    const cache = createTeamworkDrawingsCache(createMemoryKv());
    const revA = makeRevision({
      id: REV_ID_1,
      drawingId: DRAWING_ID_1,
      revisionCode: 'REV-A',
      status: 'approved_ifc',
      isCurrent: true,
    });
    const drawingWithRevA = makeDrawing({
      id: DRAWING_ID_1,
      drawingNumber: 'A-101',
      currentRevision: revA,
      revisionCount: 1,
      updatedAt: '2026-12-20T09:00:00.000Z',
    });
    const unchangedDrawing = makeDrawing({
      id: DRAWING_ID_2,
      drawingNumber: 'A-102',
      updatedAt: '2026-12-20T09:00:00.000Z',
    });

    // 1. User opens register online, then opens A-101 and A-102 online -> both details cached (A-101 has REV-A as IFC)
    await cache.saveProject(SCOPE_A, {
      projectId: PROJECT_ID,
      items: [drawingWithRevA, unchangedDrawing],
      summary: makeSummary({ totalDrawings: 2 }),
      canManage: true,
      savedAt: 900,
    });
    await cache.saveDetail(SCOPE_A, {
      projectId: PROJECT_ID,
      drawing: drawingWithRevA,
      revisions: [revA],
      canManage: true,
      savedAt: 1000,
    });
    await cache.saveDetail(SCOPE_A, {
      projectId: PROJECT_ID,
      drawing: unchangedDrawing,
      revisions: [makeRevision({ id: REV_ID_2, drawingId: DRAWING_ID_2 })],
      canManage: true,
      savedAt: 1000,
    });
    expect((await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_1))?.drawing.currentRevision?.revisionCode).toBe(
      'REV-A',
    );

    // 2. Office approves REV-B; user refreshes register online (even if A-101 is past index 120!)
    const revB = makeRevision({
      id: REV_ID_2,
      drawingId: DRAWING_ID_1,
      revisionCode: 'REV-B',
      status: 'approved_ifc',
      isCurrent: true,
    });
    const drawingWithRevB = makeDrawing({
      id: DRAWING_ID_1,
      drawingNumber: 'A-101',
      currentRevision: revB,
      revisionCount: 2,
      updatedAt: '2026-12-21T10:00:00.000Z',
    });
    const filler = Array.from({ length: 121 }, (_, idx) =>
      makeDrawing({
        id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        drawingNumber: `F-${idx + 1}`,
        title: `Sheet ${idx + 1}`,
        description: '',
        currentRevision: null,
        latestRevision: null,
        updatedAt: '2026-12-19T08:00:00.000Z',
      }),
    );
    await cache.saveProject(SCOPE_A, {
      projectId: PROJECT_ID,
      items: [...filler, unchangedDrawing, drawingWithRevB],
      summary: makeSummary({ totalDrawings: 123 }),
      canManage: true,
      savedAt: 2000,
    });

    // 3. Offline: stale detail for A-101 (REV-A) MUST be evicted so it cannot display REV-A as IFC,
    // while unchanged A-102 detail stays cached.
    expect(await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_1)).toBeNull();
    expect((await cache.loadDetail(SCOPE_A, PROJECT_ID, DRAWING_ID_2))?.drawing.drawingNumber).toBe('A-102');
  });

  it('marks expired (>6d) outcomeUnknown queued creates and actions permanently failed with DRAWING_IDEMPOTENCY_EXPIRED_CODE', async () => {
    const queue = createTeamworkDrawingsQueue(createMemoryKv());
    const crypto = createFakeCrypto();
    const createdAt = 1_000_000;
    const afterExpiry = createdAt + DRAWINGS_IDEMPOTENCY_WINDOW_MS + 60_000;

    const dEnq = await queue.enqueueDrawing(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingNumber: 'A-901',
        title: 'Roof Details',
        discipline: 'architectural',
        sheetSize: 'A1',
        scaleLabel: '1:50',
        description: '',
        portalVisible: false,
        outcomeUnknown: true,
      },
      crypto,
      createdAt,
    );
    expect(dEnq.ok).toBe(true);

    const aEnq = await queue.enqueueAction(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionId: REV_ID_1,
        revisionCode: 'REV-A',
        kind: 'approve_ifc',
        reviewNote: '',
        expectedUpdatedAt: '2026-12-20T09:00:00.000Z',
        expectedCurrentRevisionId: null,
        outcomeUnknown: true,
      },
      crypto,
      createdAt,
    );
    expect(aEnq.ok).toBe(true);

    const createSpy = vi.fn();
    const approveSpy = vi.fn();
    const client = makeClient({ create: createSpy, approveIfc: approveSpy });

    const res = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client,
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => new Uint8Array() },
      forceRetry: true,
      nowMs: () => afterExpiry,
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(approveSpy).not.toHaveBeenCalled();
    expect(res.failedCount).toBe(2);

    const loaded = await queue.load(SCOPE_A);
    expect(loaded.drawings[0]?.status).toBe('failed');
    expect(loaded.drawings[0]?.retryable).toBe(false);
    expect(loaded.drawings[0]?.lastErrorCode).toBe(DRAWING_IDEMPOTENCY_EXPIRED_CODE);
    expect(isQueuedDrawingIdempotencyExpired(loaded.drawings[0]!, afterExpiry)).toBe(true);

    expect(loaded.actions[0]?.status).toBe('failed');
    expect(loaded.actions[0]?.retryable).toBe(false);
    expect(loaded.actions[0]?.lastErrorCode).toBe(DRAWING_IDEMPOTENCY_EXPIRED_CODE);
    expect(isQueuedDrawingIdempotencyExpired(loaded.actions[0]!, afterExpiry)).toBe(true);

    // resetItemForRetry must refuse to re-arm an expired outcomeUnknown item
    if (dEnq.ok && aEnq.ok) {
      const afterResetD = await queue.resetItemForRetry(SCOPE_A, 'drawings', dEnq.item.localId);
      expect(afterResetD.drawings[0]?.status).toBe('failed');
      expect(afterResetD.drawings[0]?.retryable).toBe(false);
      expect(afterResetD.drawings[0]?.lastErrorCode).toBe(DRAWING_IDEMPOTENCY_EXPIRED_CODE);

      const afterResetA = await queue.resetItemForRetry(SCOPE_A, 'actions', aEnq.item.localId);
      expect(afterResetA.actions[0]?.status).toBe('failed');
      expect(afterResetA.actions[0]?.retryable).toBe(false);
      expect(afterResetA.actions[0]?.lastErrorCode).toBe(DRAWING_IDEMPOTENCY_EXPIRED_CODE);
    }
  });

  it('syncs in-memory register snapshot and summary counts when detail refreshes (#13152)', () => {
    const revA = makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'in_review', isCurrent: false });
    const revB = makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', status: 'approved_ifc', isCurrent: true });
    const initial = {
      projectId: PROJECT_ID,
      items: [
        makeDrawing({
          id: DRAWING_ID_1,
          status: 'active',
          portalVisible: false,
          revisionCount: 1,
          currentRevision: null,
          latestRevision: revA,
          updatedAt: '2026-12-20T09:00:00.000Z',
        }),
      ],
      summary: makeSummary({
        totalDrawings: 1,
        activeDrawings: 1,
        archivedDrawings: 0,
        withCurrentIfc: 0,
        missingIfc: 1,
        portalVisibleCount: 0,
        totalRevisions: 1,
      }),
      canManage: true,
      savedAt: 1000,
    };

    // Approved newer detail immediately updates list badge and summary counters
    const refreshed = makeDrawing({
      id: DRAWING_ID_1,
      status: 'active',
      portalVisible: true,
      revisionCount: 2,
      currentRevision: revB,
      latestRevision: revB,
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    const synced = syncDrawingInSnapshot(initial, refreshed);
    expect(synced?.items[0]?.currentRevision?.revisionCode).toBe('REV-B');
    expect(synced?.items[0]?.portalVisible).toBe(true);
    expect(synced?.summary.withCurrentIfc).toBe(1);
    expect(synced?.summary.missingIfc).toBe(0);
    expect(synced?.summary.portalVisibleCount).toBe(1);
    expect(synced?.summary.totalRevisions).toBe(2);
    // Approving a new revision only supersedes the prior IFC row on the server;
    // revA remains in_review until superseded or approved itself.
    expect(synced?.summary.pendingReviewRevisions).toBe(1);

    // Older out-of-order response must not roll back newer snapshot state
    const stale = makeDrawing({
      id: DRAWING_ID_1,
      currentRevision: null,
      latestRevision: revA,
      revisionCount: 1,
      updatedAt: '2026-12-20T08:00:00.000Z',
    });
    expect(syncDrawingInSnapshot(synced, stale)).toBe(synced);

    // Unmatched drawing ID or mismatched projectId leaves snapshot untouched
    expect(syncDrawingInSnapshot(synced, makeDrawing({ id: DRAWING_ID_2 }))).toBe(synced);
    expect(syncDrawingInSnapshot(synced, makeDrawing({ projectId: DRAWING_ID_2 }))).toBe(synced);
    expect(syncDrawingInSnapshot(null, refreshed)).toBeNull();
  });

  it('recomputes pendingReviewRevisions across revision transitions (#14406)', () => {
    const revAInReview = makeRevision({
      id: REV_ID_1,
      revisionCode: 'REV-A',
      status: 'in_review',
      isCurrent: false,
    });
    const revAApproved = makeRevision({
      id: REV_ID_1,
      revisionCode: 'REV-A',
      status: 'approved_ifc',
      isCurrent: true,
    });
    const revADraft = makeRevision({
      id: REV_ID_1,
      revisionCode: 'REV-A',
      status: 'draft',
      isCurrent: false,
    });
    const revASuperseded = makeRevision({
      id: REV_ID_1,
      revisionCode: 'REV-A',
      status: 'superseded',
      isCurrent: false,
    });
    const revBInReview = makeRevision({
      id: REV_ID_2,
      revisionCode: 'REV-B',
      status: 'in_review',
      isCurrent: false,
    });
    const revBDraft = makeRevision({
      id: REV_ID_2,
      revisionCode: 'REV-B',
      status: 'draft',
      isCurrent: false,
    });
    const revBApproved = makeRevision({
      id: REV_ID_2,
      revisionCode: 'REV-B',
      status: 'approved_ifc',
      isCurrent: true,
    });
    const revCId = '33333333-3333-4333-8333-333333333333';
    const revCInReview = makeRevision({
      id: revCId,
      revisionCode: 'REV-C',
      status: 'in_review',
      isCurrent: false,
    });

    const baseSnap = (
      drawing: ReturnType<typeof makeDrawing>,
      totalRevisions: number,
      pendingReviewRevisions: number,
    ) => ({
      projectId: PROJECT_ID,
      items: [drawing],
      summary: makeSummary({
        totalDrawings: 1,
        activeDrawings: drawing.status === 'active' ? 1 : 0,
        archivedDrawings: drawing.status === 'archived' ? 1 : 0,
        withCurrentIfc: drawing.status === 'active' && drawing.currentRevision ? 1 : 0,
        missingIfc: drawing.status === 'active' && !drawing.currentRevision ? 1 : 0,
        portalVisibleCount: drawing.status === 'active' && drawing.portalVisible ? 1 : 0,
        totalRevisions,
        pendingReviewRevisions,
      }),
      canManage: true,
      savedAt: 1000,
    });

    // in_review -> approved_ifc decrements pendingReviewRevisions
    const s1 = baseSnap(
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: null,
        latestRevision: revAInReview,
        updatedAt: '2026-12-20T09:00:00.000Z',
      }),
      1,
      1,
    );
    const afterApprove = syncDrawingInSnapshot(
      s1,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: revAApproved,
        latestRevision: revAApproved,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(afterApprove?.summary.pendingReviewRevisions).toBe(0);
    expect(afterApprove?.summary.withCurrentIfc).toBe(1);
    expect(afterApprove?.summary.missingIfc).toBe(0);

    // draft -> in_review increments pendingReviewRevisions
    const s2 = baseSnap(
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: null,
        latestRevision: revADraft,
        updatedAt: '2026-12-20T09:00:00.000Z',
      }),
      1,
      0,
    );
    const afterSubmit = syncDrawingInSnapshot(
      s2,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: null,
        latestRevision: revAInReview,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(afterSubmit?.summary.pendingReviewRevisions).toBe(1);

    // in_review -> superseded decrements pendingReviewRevisions
    const afterSupersede = syncDrawingInSnapshot(
      s1,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: null,
        latestRevision: revASuperseded,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(afterSupersede?.summary.pendingReviewRevisions).toBe(0);

    // Adding a draft on top of an in_review revision preserves pendingReviewRevisions
    const afterAddDraft = syncDrawingInSnapshot(
      s1,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 2,
        currentRevision: null,
        latestRevision: revBDraft,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(afterAddDraft?.summary.totalRevisions).toBe(2);
    expect(afterAddDraft?.summary.pendingReviewRevisions).toBe(1);

    // Adding an in_review revision on top of an in_review revision increments by 1
    const afterAddInReview = syncDrawingInSnapshot(
      s1,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 2,
        currentRevision: null,
        latestRevision: revBInReview,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(afterAddInReview?.summary.totalRevisions).toBe(2);
    expect(afterAddInReview?.summary.pendingReviewRevisions).toBe(2);

    // Removing the head in_review revision decrements pendingReviewRevisions
    const afterDeleteHead = syncDrawingInSnapshot(
      baseSnap(
        makeDrawing({
          id: DRAWING_ID_1,
          revisionCount: 2,
          currentRevision: revAApproved,
          latestRevision: revBInReview,
          updatedAt: '2026-12-20T10:00:00.000Z',
        }),
        2,
        1,
      ),
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: revAApproved,
        latestRevision: revAApproved,
        updatedAt: '2026-12-20T11:00:00.000Z',
      }),
    );
    expect(afterDeleteHead?.summary.totalRevisions).toBe(1);
    expect(afterDeleteHead?.summary.pendingReviewRevisions).toBe(0);

    // Deleting the sole in_review revision drops count to 0
    const afterDeleteOnly = syncDrawingInSnapshot(
      s1,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 0,
        currentRevision: null,
        latestRevision: null,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(afterDeleteOnly?.summary.totalRevisions).toBe(0);
    expect(afterDeleteOnly?.summary.pendingReviewRevisions).toBe(0);

    // Approving revB while revA stays in_review (2 -> 1 pending) with revisionCount >= 2
    const afterApproveSecond = syncDrawingInSnapshot(
      baseSnap(
        makeDrawing({
          id: DRAWING_ID_1,
          revisionCount: 2,
          currentRevision: null,
          latestRevision: revBInReview,
          updatedAt: '2026-12-20T10:00:00.000Z',
        }),
        2,
        2,
      ),
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 2,
        currentRevision: revBApproved,
        latestRevision: revBApproved,
        updatedAt: '2026-12-20T11:00:00.000Z',
      }),
    );
    expect(afterApproveSecond?.summary.pendingReviewRevisions).toBe(1);

    // Archiving a drawing does NOT exclude its in_review revisions (matches server SQL)
    const afterArchive = syncDrawingInSnapshot(
      s1,
      makeDrawing({
        id: DRAWING_ID_1,
        status: 'archived',
        revisionCount: 1,
        currentRevision: null,
        latestRevision: revAInReview,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(afterArchive?.summary.activeDrawings).toBe(0);
    expect(afterArchive?.summary.archivedDrawings).toBe(1);
    expect(afterArchive?.summary.pendingReviewRevisions).toBe(1);

    // Exact revision counts handle non-latest revision transitions (e.g., older revA superseded)
    const olderRevSnapshot = baseSnap(
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 3,
        currentRevision: revBApproved,
        latestRevision: revCInReview,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
      3,
      2,
    );
    const afterSupersedeOlder = syncDrawingInSnapshot(
      olderRevSnapshot,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 3,
        currentRevision: revBApproved,
        latestRevision: revCInReview,
        updatedAt: '2026-12-20T11:00:00.000Z',
      }),
      {
        existingPendingReviewCount: 2,
        updatedRevisions: [revASuperseded, revBApproved, revCInReview],
      },
    );
    expect(afterSupersedeOlder?.summary.pendingReviewRevisions).toBe(1);
    expect(countPendingReviewRevisions([revASuperseded, revBApproved, revCInReview])).toBe(1);

    // Also propagates through mergeNewerDrawingsIntoSnapshot when an older list response arrives
    const merged = mergeNewerDrawingsIntoSnapshot(
      s1,
      new Map([
        [
          DRAWING_ID_1,
          makeDrawing({
            id: DRAWING_ID_1,
            revisionCount: 1,
            currentRevision: revAApproved,
            latestRevision: revAApproved,
            updatedAt: '2026-12-20T10:00:00.000Z',
          }),
        ],
      ]),
    );
    expect(merged.summary.pendingReviewRevisions).toBe(0);

    // mergeNewerDrawingsIntoSnapshot uses exact fresherPendingReviewCounts when timestamps match
    const revCDraft = makeRevision({
      id: revCId,
      revisionCode: 'REV-C',
      status: 'draft',
      isCurrent: false,
    });
    const fresherThreeRevs = makeDrawing({
      id: DRAWING_ID_1,
      revisionCount: 3,
      currentRevision: revAApproved,
      latestRevision: revCDraft,
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    const mergedWithExact = mergeNewerDrawingsIntoSnapshot(
      s1,
      new Map([[DRAWING_ID_1, fresherThreeRevs]]),
      new Map([[DRAWING_ID_1, { updatedAt: '2026-12-20T10:00:00.000Z', count: 0 }]]),
    );
    expect(mergedWithExact.summary.pendingReviewRevisions).toBe(0);
    expect(mergedWithExact.summary.totalRevisions).toBe(3);

    // Mismatched updatedAt entry in fresherPendingReviewCounts is ignored
    const mergedWithStaleMeta = mergeNewerDrawingsIntoSnapshot(
      s1,
      new Map([[DRAWING_ID_1, fresherThreeRevs]]),
      new Map([[DRAWING_ID_1, { updatedAt: '2026-12-20T09:30:00.000Z', count: 0 }]]),
    );
    expect(mergedWithStaleMeta.summary.pendingReviewRevisions).toBe(1);

    // hasExactPendingReviewCount identifies whether DrawingView alone pins the count
    expect(hasExactPendingReviewCount(makeDrawing({ revisionCount: 0, currentRevision: null, latestRevision: null }))).toBe(true);
    expect(hasExactPendingReviewCount(makeDrawing({ revisionCount: 1, currentRevision: null, latestRevision: revAInReview }))).toBe(true);
    expect(hasExactPendingReviewCount(makeDrawing({ revisionCount: 2, currentRevision: revAApproved, latestRevision: revBInReview }))).toBe(true);
    expect(hasExactPendingReviewCount(makeDrawing({ revisionCount: 2, currentRevision: null, latestRevision: revBInReview }))).toBe(false);
    expect(hasExactPendingReviewCount(fresherThreeRevs)).toBe(false);

    // findAmbiguousMergedDrawingKey fires once per id:updatedAt only for non-exact candidates
    const olderThreeRevs = makeDrawing({
      id: DRAWING_ID_1,
      revisionCount: 3,
      currentRevision: revAApproved,
      latestRevision: revCDraft,
      updatedAt: '2026-12-20T09:00:00.000Z',
    });
    const reconciled = new Set<string>();
    const ambKey = findAmbiguousMergedDrawingKey(
      [olderThreeRevs],
      new Map([[DRAWING_ID_1, fresherThreeRevs]]),
      reconciled,
    );
    expect(ambKey).toBe(`${DRAWING_ID_1}:2026-12-20T10:00:00.000Z`);
    reconciled.add(ambKey!);
    expect(
      findAmbiguousMergedDrawingKey(
        [olderThreeRevs],
        new Map([[DRAWING_ID_1, fresherThreeRevs]]),
        reconciled,
      ),
    ).toBeNull();
    // Exact candidate (1 revision) never requires a follow-up reload
    expect(
      findAmbiguousMergedDrawingKey(
        s1.items,
        new Map([[DRAWING_ID_1, fresherThreeRevs]]),
        new Set(),
      ),
    ).toBeNull();

    // shouldReloadListAfterDrawingDetail reloads on unknown prior count with >= 2 revisions,
    // and skips redundant reloads for metadata-only edits when count is unchanged/known
    expect(
      shouldReloadListAfterDrawingDetail(olderThreeRevs, fresherThreeRevs, undefined, 0),
    ).toBe(true);
    expect(shouldReloadListAfterDrawingDetail(olderThreeRevs, fresherThreeRevs, 1, 1)).toBe(false);
    expect(shouldReloadListAfterDrawingDetail(olderThreeRevs, fresherThreeRevs, 1, 0)).toBe(true);
    expect(
      shouldReloadListAfterDrawingDetail(
        s1.items[0],
        makeDrawing({
          id: DRAWING_ID_1,
          revisionCount: 1,
          currentRevision: null,
          latestRevision: revAInReview,
          updatedAt: '2026-12-20T10:00:00.000Z',
        }),
        undefined,
        1,
      ),
    ).toBe(false);

    // Preserves other drawings' pending counts and clamps to [0, totalRevisions]
    const multiDrawingSnap = {
      ...s1,
      summary: { ...s1.summary, totalDrawings: 2, activeDrawings: 2, totalRevisions: 2, pendingReviewRevisions: 2 },
    };
    const afterApproveOneOfTwo = syncDrawingInSnapshot(
      multiDrawingSnap,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: revAApproved,
        latestRevision: revAApproved,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(afterApproveOneOfTwo?.summary.pendingReviewRevisions).toBe(1);

    const clampedLow = syncDrawingInSnapshot(
      baseSnap(
        makeDrawing({
          id: DRAWING_ID_1,
          revisionCount: 1,
          currentRevision: null,
          latestRevision: revAInReview,
          updatedAt: '2026-12-20T09:00:00.000Z',
        }),
        1,
        0,
      ),
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: revAApproved,
        latestRevision: revAApproved,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
    );
    expect(clampedLow?.summary.pendingReviewRevisions).toBe(0);

    // NaN optional count falls back safely instead of corrupting the summary
    const nanFallback = syncDrawingInSnapshot(
      s1,
      makeDrawing({
        id: DRAWING_ID_1,
        revisionCount: 1,
        currentRevision: revAApproved,
        latestRevision: revAApproved,
        updatedAt: '2026-12-20T10:00:00.000Z',
      }),
      { existingPendingReviewCount: Number.NaN, updatedPendingReviewCount: Number.NaN },
    );
    expect(nanFallback?.summary.pendingReviewRevisions).toBe(0);
  });

  it('sends stable clientUploadToken across upload retries and reconciles 200 OK after EXIF strip + mid-flight approval (#13152)', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x01, 0x02, 0x03, 0x04]);
    const token = '88888888-8888-4888-8888-888888888888';

    const enq = await queue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-E',
        revisionStatus: 'draft',
        changeSummary: 'Camera photo before mid-flight approval',
        reviewNote: '',
        localUri: 'file:///cache/rev-e.jpg',
        filename: 'rev-e.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawBytes.byteLength,
        sha256: 'e'.repeat(64),
        clientUploadToken: token,
        outcomeUnknown: true,
      },
      crypto,
      5_000,
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    expect(enq.item.clientUploadToken).toBe(token);

    let seenHeaderToken = '';
    let seenHeaderRevCode = '';
    let seenFormToken = '';
    const approvedAfterStrip = makeRevision({
      id: REV_ID_2,
      revisionCode: 'REV-E',
      status: 'approved_ifc',
      isCurrent: true,
      mimeType: 'image/jpeg',
      sha256: 'f'.repeat(64),
      reviewNote: 'Approved by PM before retry',
      approvedBy: USER_B,
      approvedAt: '2026-12-20T10:00:00.000Z',
      createdBy: USER_A,
    });
    const replayFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const hdr = (init?.headers ?? {}) as Record<string, string>;
      seenHeaderToken = hdr['x-drawing-upload-token'] ?? '';
      seenHeaderRevCode = hdr['x-drawing-revision-code'] ?? '';
      if (init?.body instanceof FormData) {
        seenFormToken = String(init.body.get('clientUploadToken') ?? '');
      }
      return new Response(
        JSON.stringify({
          drawing: makeDrawing({
            currentRevision: approvedAfterStrip,
            latestRevision: approvedAfterStrip,
            revisionCount: 2,
          }),
          revision: approvedAfterStrip,
          summary: makeSummary({ totalRevisions: 2 }),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const flushed = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: makeClient(),
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn: replayFetch,
      forceRetry: true,
      nowMs: () => 10_000,
    });
    expect(seenHeaderToken).toBe(token);
    expect(seenHeaderRevCode).toBe('REV-E');
    expect(seenFormToken).toBe(token);
    expect(flushed.syncedCount).toBe(1);
    expect(flushed.remainingCount).toBe(0);
  });

  it('falls back to localId as clientUploadToken for legacy queued revision items (#13152)', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x01, 0x02, 0x03, 0x04]);
    const legacyLocalId = '99999999-9999-4999-8999-999999999999';

    await queue.save(SCOPE_A, {
      drawings: [],
      revisions: [
        {
          localId: legacyLocalId,
          projectId: PROJECT_ID,
          drawingId: DRAWING_ID_1,
          drawingNumber: 'A-101',
          revisionCode: 'REV-LEGACY',
          revisionStatus: 'draft',
          changeSummary: '',
          reviewNote: '',
          localUri: 'file:///cache/legacy.jpg',
          filename: 'legacy.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: rawBytes.byteLength,
          sha256: null,
          status: 'pending',
          attempts: 0,
          nextRetryAt: null,
          lastErrorCode: null,
          lastError: null,
          retryable: true,
          outcomeUnknown: true,
          createdAt: 1_000,
        },
      ],
      actions: [],
    });

    let seenHeaderToken = '';
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const hdr = (init?.headers ?? {}) as Record<string, string>;
      seenHeaderToken = hdr['x-drawing-upload-token'] ?? '';
      return new Response(
        JSON.stringify({
          drawing: makeDrawing(),
          revision: makeRevision({ revisionCode: 'REV-LEGACY', status: 'approved_ifc' }),
          summary: makeSummary(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const res = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: makeClient(),
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn,
      forceRetry: true,
      nowMs: () => 2_000,
    });
    expect(seenHeaderToken).toBe(legacyLocalId);
    expect(res.syncedCount).toBe(1);
    expect(res.remainingCount).toBe(0);
  });

  it('does not fuzzy-reconcile a different photo when a server reports x-drawing-upload-token-checked: 1, while still matching exact sha256 (#13152)', async () => {
    const kv = createMemoryKv();
    const queue = createTeamworkDrawingsQueue(kv);
    const crypto = createFakeCrypto();
    const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x01, 0x02, 0x03, 0x04]);
    const token = '77777777-7777-4777-8777-777777777777';
    const enqTime = Date.parse('2026-12-26T10:00:00.000Z');

    await queue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-DUP',
        revisionStatus: 'draft',
        changeSummary: 'Same metadata',
        reviewNote: '',
        localUri: 'file:///cache/photo-2.jpg',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawBytes.byteLength,
        sha256: 'a'.repeat(64),
        clientUploadToken: token,
        outcomeUnknown: true,
      },
      crypto,
      enqTime,
    );

    const conflictFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ code: 'PROJECT_DRAWING_REVISION_CODE_TAKEN', message: 'Code taken' }),
          {
            status: 409,
            headers: {
              'content-type': 'application/json',
              'x-drawing-upload-token-checked': '1',
            },
          },
        ),
    ) as unknown as typeof fetch;

    const getSpy = vi.fn(async () => ({
      drawing: makeDrawing({ id: DRAWING_ID_1 }),
      revisions: [
        makeRevision({
          id: REV_ID_2,
          drawingId: DRAWING_ID_1,
          revisionCode: 'REV-DUP',
          status: 'draft',
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          byteSize: rawBytes.byteLength - 2,
          sha256: 'f'.repeat(64),
          changeSummary: 'Same metadata',
          reviewNote: '',
          createdBy: USER_A,
          createdAt: new Date(enqTime + 1_000).toISOString(),
        }),
      ],
      canManage: true,
    }));

    const res = await flushDrawingsQueue({
      queue,
      scope: SCOPE_A,
      client: makeClient({ get: getSpy }),
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn: conflictFetch,
      forceRetry: true,
      nowMs: () => enqTime + 5_000,
    });
    // Server checked clientUploadToken and found no match; sha256 differs -> must NOT drop queued photo.
    expect(res.syncedCount).toBe(0);
    expect(res.remainingCount).toBe(1);
    expect(res.state.revisions[0]?.status).toBe('failed');

    // When exact sha256 + revisionCode matches (e.g. uploaded pre-deploy with NULL token), still reconcile safely.
    const exactShaKv = createMemoryKv();
    const exactShaQueue = createTeamworkDrawingsQueue(exactShaKv);
    await exactShaQueue.enqueueRevision(
      SCOPE_A,
      {
        projectId: PROJECT_ID,
        drawingId: DRAWING_ID_1,
        drawingNumber: 'A-101',
        revisionCode: 'REV-PREDEPLOY',
        revisionStatus: 'draft',
        changeSummary: '',
        reviewNote: '',
        localUri: 'file:///cache/predeploy.jpg',
        filename: 'predeploy.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawBytes.byteLength,
        sha256: 'a'.repeat(64),
        clientUploadToken: token,
        outcomeUnknown: true,
      },
      crypto,
      enqTime,
    );
    const exactRes = await flushDrawingsQueue({
      queue: exactShaQueue,
      scope: SCOPE_A,
      client: makeClient({
        get: vi.fn(async () => ({
          drawing: makeDrawing({ id: DRAWING_ID_1 }),
          revisions: [
            makeRevision({
              id: REV_ID_2,
              drawingId: DRAWING_ID_1,
              revisionCode: 'REV-PREDEPLOY',
              sha256: 'a'.repeat(64),
            }),
          ],
          canManage: true,
        })),
      }),
      getAccessToken: async () => 'tok',
      blobPort: { readBytes: async () => rawBytes },
      fetchFn: conflictFetch,
      forceRetry: true,
      nowMs: () => enqTime + 5_000,
    });
    expect(exactRes.syncedCount).toBe(1);
    expect(exactRes.remainingCount).toBe(0);
  });

  it('prevents older concurrent list responses from rolling back fresher live detail (#13152)', () => {
    const revA = makeRevision({ id: REV_ID_1, revisionCode: 'REV-A', status: 'in_review', isCurrent: false });
    const revB = makeRevision({ id: REV_ID_2, revisionCode: 'REV-B', status: 'approved_ifc', isCurrent: true });
    const staleList = {
      projectId: PROJECT_ID,
      items: [
        makeDrawing({
          id: DRAWING_ID_1,
          currentRevision: null,
          latestRevision: revA,
          revisionCount: 1,
          updatedAt: '2026-12-20T09:00:00.000Z',
        }),
      ],
      summary: makeSummary({
        totalDrawings: 1,
        activeDrawings: 1,
        withCurrentIfc: 0,
        missingIfc: 1,
        totalRevisions: 1,
      }),
      canManage: true,
      savedAt: 1000,
    };
    const fresherDetail = makeDrawing({
      id: DRAWING_ID_1,
      currentRevision: revB,
      latestRevision: revB,
      revisionCount: 2,
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    const merged = mergeNewerDrawingsIntoSnapshot(
      staleList,
      new Map([[DRAWING_ID_1, fresherDetail]]),
    );
    expect(merged.items[0]?.currentRevision?.revisionCode).toBe('REV-B');
    expect(merged.summary.withCurrentIfc).toBe(1);
    expect(merged.summary.missingIfc).toBe(0);
    expect(merged.summary.totalRevisions).toBe(2);
  });
});
