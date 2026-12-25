// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 2 (#12776): Unit tests for client-side file pre-validation,
// HTTP photo upload & verified blob download wrappers, RBAC/lifecycle guards,
// allowed punch transitions, open-critical handover gates, error extractors,
// all 16 oRPC wrappers, route view parsing, 1:1 VI/EN i18n parity, and Vy-only policy.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES,
  PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM,
  type ProjectHandoverDeleteResult,
  type ProjectHandoverDetail,
  type ProjectHandoverListResult,
  type ProjectHandoverMutateResult,
  type ProjectHandoverView,
  type ProjectPunchItemDeleteResult,
  type ProjectPunchItemDetail,
  type ProjectPunchItemListResult,
  type ProjectPunchItemMutateResult,
  type ProjectPunchItemPhotoDeleteResult,
  type ProjectPunchItemPhotoItem,
  type ProjectPunchItemView,
  type ProjectPunchListSummary,
  type ProjectPunchListSummaryResult,
} from '@ludy/kernel-contract';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  ALLOWED_PUNCH_ITEM_TRANSITIONS,
  allowedPunchTransitionsForRole,
  canDeleteHandover,
  canDeletePunchItem,
  canDeletePunchPhoto,
  canDowngradeCriticalSeverity,
  canEditHandover,
  canEditPunchItem,
  canManagePunchHandover,
  canMarkHandoverReady,
  canMutatePunchItems,
  canSignHandover,
  canUploadPunchPhoto,
  canVoidHandover,
  countTotalPunchPhotos,
  createProjectHandover,
  createProjectPunchItem,
  deleteProjectHandover,
  deleteProjectPunchItem,
  deleteProjectPunchItemPhoto,
  extractPunchHandoverErrorCode,
  fetchProjectPunchPhotoBlob,
  filterPunchItemsByLocation,
  getProjectHandover,
  getProjectPunchItem,
  getProjectPunchListSummary,
  handoverStatusBadgeVariant,
  isHandoverNumberExistsError,
  isHandoverSignedImmutable,
  isHandoverSignedImmutableError,
  isHandoverStaleError,
  isInvalidSignEnvelopeError,
  isOpenCriticalHandoverError,
  isPunchItemCodeExistsError,
  isPunchItemLocked,
  isPunchItemLockedError,
  isPunchItemStaleError,
  isPunchPhotoLimitError,
  isSafePunchPhotoMime,
  listProjectHandovers,
  listProjectPunchItems,
  markProjectHandoverReady,
  projectPunchPhotoDownloadPath,
  projectPunchPhotoUploadPath,
  punchPhotoKindBadgeVariant,
  punchSeverityBadgeVariant,
  punchStatusBadgeVariant,
  requiresOpenCriticalAck,
  signProjectHandover,
  transitionProjectPunchItem,
  updateProjectHandover,
  updateProjectPunchItem,
  uploadProjectPunchPhoto,
  validateProjectPunchPhotoFile,
  voidProjectHandover,
  type ProjectHandoversRpcClient,
  type ProjectPunchItemsRpcClient,
} from '../src/lib/project-punch-handover.ts';
import { parseProjectViewParam } from '../src/lib/projects.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ID = '01900000-0000-7000-8000-000000042b01';
const PUNCH_ID = '01900000-0000-7000-8000-000000042b11';
const PHOTO_ID = '01900000-0000-7000-8000-000000042b21';
const HANDOVER_ID = '01900000-0000-7000-8000-000000042b31';
const USER_ID = '01900000-0000-7000-8000-000000042b51';
const OTHER_USER_ID = '01900000-0000-7000-8000-000000042b52';

function sampleSummary(
  overrides: Partial<ProjectPunchListSummary> = {},
): ProjectPunchListSummary {
  return {
    projectId: PROJECT_ID,
    total: 2,
    openCount: 1,
    inProgressCount: 0,
    readyForVerifyCount: 0,
    verifiedCount: 1,
    waivedCount: 0,
    openCriticalCount: 1,
    openMajorCount: 0,
    openMinorCount: 0,
    overdueCount: 0,
    readyForHandover: false,
    ...overrides,
  };
}

function samplePunchItem(
  overrides: Partial<ProjectPunchItemView> = {},
): ProjectPunchItemView {
  return {
    id: PUNCH_ID,
    projectId: PROJECT_ID,
    code: 'PL-001',
    title: 'Thấm nước góc tường tầng 2',
    description: 'Cần xử lý chống thấm và sơn lại',
    location: 'Tầng 2 - WC chính',
    severity: 'critical',
    status: 'open',
    assigneeMemberId: USER_ID,
    assigneeMemberName: 'Kỹ sư Minh',
    subcontractId: null,
    subcontractCode: null,
    subcontractTitle: null,
    taskId: null,
    dueDate: '2026-12-30',
    verifiedBy: null,
    verifiedByName: null,
    verifiedAt: null,
    resolutionNote: '',
    tainted: false,
    photoCount: 1,
    createdBy: USER_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-25T02:00:00.000Z',
    updatedAt: '2026-12-25T02:00:00.000Z',
    ...overrides,
  };
}

function samplePhoto(
  overrides: Partial<ProjectPunchItemPhotoItem> = {},
): ProjectPunchItemPhotoItem {
  return {
    id: PHOTO_ID,
    projectId: PROJECT_ID,
    punchItemId: PUNCH_ID,
    kind: 'before',
    storageKey: `projects/${PROJECT_ID}/${PHOTO_ID}`,
    caption: 'Ảnh hiện trạng trước sửa',
    filename: 'before-wc.png',
    contentType: 'image/png',
    sizeBytes: 2048,
    sha256: 'a'.repeat(64),
    createdBy: USER_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-25T02:05:00.000Z',
    ...overrides,
  };
}

function sampleHandover(
  overrides: Partial<ProjectHandoverView> = {},
): ProjectHandoverView {
  return {
    id: HANDOVER_ID,
    projectId: PROJECT_ID,
    handoverNumber: 'HO-001',
    title: 'Biên bản bàn giao đợt 1',
    handoverDate: '2026-12-25',
    status: 'draft',
    scopeSummary: 'Hoàn thiện toàn bộ khu vực tầng 1 và tầng 2',
    clientName: 'Công ty TNHH Minh An',
    clientContact: 'client@example.com',
    signedByClientName: null,
    signedAt: null,
    signEnvelopeId: null,
    portalVisible: false,
    openCriticalAcknowledged: false,
    createdBy: USER_ID,
    createdByName: 'Quản lý Lan',
    createdAt: '2026-12-25T03:00:00.000Z',
    updatedAt: '2026-12-25T03:00:00.000Z',
    ...overrides,
  };
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return prefix ? [prefix] : [];
  }
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('project-punch-handover photo validation & HTTP paths', () => {
  it('accepts valid JPEG/PNG/WebP files up to 10 MiB and rejects unsafe or oversized files', () => {
    expect(
      validateProjectPunchPhotoFile({ name: 'before.jpg', type: 'image/jpeg', size: 1024 }),
    ).toEqual({ ok: true });
    expect(
      validateProjectPunchPhotoFile({ name: 'after.png', type: 'image/png', size: PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES }),
    ).toEqual({ ok: true });
    expect(
      validateProjectPunchPhotoFile({ name: 'verify.webp', type: 'image/webp', size: 4096 }),
    ).toEqual({ ok: true });

    expect(
      validateProjectPunchPhotoFile({ name: 'empty.png', type: 'image/png', size: 0 }),
    ).toEqual({ ok: false, reason: 'empty' });
    expect(
      validateProjectPunchPhotoFile({
        name: 'huge.png',
        type: 'image/png',
        size: PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES + 1,
      }),
    ).toEqual({ ok: false, reason: 'tooLarge' });
    expect(
      validateProjectPunchPhotoFile({ name: 'evil.svg', type: 'image/svg+xml', size: 120 }),
    ).toEqual({ ok: false, reason: 'blockedExtension' });
    expect(
      validateProjectPunchPhotoFile({ name: 'page.html', type: 'text/html', size: 120 }),
    ).toEqual({ ok: false, reason: 'blockedExtension' });
    expect(
      validateProjectPunchPhotoFile({ name: 'doc.pdf', type: 'application/pdf', size: 512 }),
    ).toEqual({ ok: false, reason: 'unsupportedType' });
  });

  it('validates safe MIME types and encodes upload/download endpoints', () => {
    expect(isSafePunchPhotoMime('image/jpeg')).toBe(true);
    expect(isSafePunchPhotoMime('image/png; charset=binary')).toBe(true);
    expect(isSafePunchPhotoMime('image/svg+xml')).toBe(false);
    expect(isSafePunchPhotoMime('application/pdf')).toBe(false);

    expect(projectPunchPhotoUploadPath(PROJECT_ID, PUNCH_ID)).toBe(
      `/api/projects/${PROJECT_ID}/punch-items/${PUNCH_ID}/photos`,
    );
    expect(projectPunchPhotoDownloadPath(PHOTO_ID)).toBe(
      `/api/projects/punch-items/photos/${PHOTO_ID}`,
    );
  });

  it('uploads multipart photo via authenticated apiFetch and verifies download MIME', async () => {
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'before.png', {
      type: 'image/png',
    });
    const photo = samplePhoto();
    const doApiFetch = vi.fn(async (path: string, init?: RequestInit & { orgSlug?: string | null }) => {
      expect(path).toBe(`/api/projects/${PROJECT_ID}/punch-items/${PUNCH_ID}/photos`);
      expect(init?.method).toBe('POST');
      expect(init?.orgSlug).toBe('acme');
      const form = init?.body as FormData;
      expect(form.get('kind')).toBe('before');
      expect(form.get('caption')).toBe('Góc tường');
      return new Response(JSON.stringify({ photo }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    });

    const uploaded = await uploadProjectPunchPhoto({
      projectId: PROJECT_ID,
      punchItemId: PUNCH_ID,
      file,
      kind: 'before',
      caption: '  Góc tường  ',
      orgSlug: 'acme',
      doApiFetch,
    });
    expect(uploaded.photo.id).toBe(PHOTO_ID);

    const safeDownloadFetch = vi.fn(async (path: string) => {
      expect(path).toBe(`/api/projects/punch-items/photos/${PHOTO_ID}`);
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });
    const blob = await fetchProjectPunchPhotoBlob({
      photoId: PHOTO_ID,
      orgSlug: 'acme',
      doApiFetch: safeDownloadFetch,
    });
    expect(blob.size).toBe(3);

    const unsafeDownloadFetch = vi.fn(async () =>
      new Response('<svg/>', {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      }),
    );
    await expect(
      fetchProjectPunchPhotoBlob({
        photoId: PHOTO_ID,
        doApiFetch: unsafeDownloadFetch,
      }),
    ).rejects.toThrow('UNSUPPORTED_FILE_TYPE');

    // Missing Content-Type must fail closed
    const missingMimeFetch = vi.fn(async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
      }),
    );
    await expect(
      fetchProjectPunchPhotoBlob({
        photoId: PHOTO_ID,
        doApiFetch: missingMimeFetch,
      }),
    ).rejects.toThrow('UNSUPPORTED_FILE_TYPE');
  });
});

describe('project-punch-handover RBAC, transitions & handover lifecycle guards', () => {
  it('enforces allowed transitions strictly by role and project status', () => {
    expect(ALLOWED_PUNCH_ITEM_TRANSITIONS.open).toEqual(['in_progress', 'ready_for_verify', 'waived']);

    // Viewer: zero transitions
    expect(
      allowedPunchTransitionsForRole('open', {
        canWrite: false,
        canManage: false,
        projectStatus: 'active',
      }),
    ).toEqual([]);

    // Non-manager writer: can progress open/in_progress/ready_for_verify, cannot verify/waive/reopen
    expect(
      allowedPunchTransitionsForRole('open', {
        canWrite: true,
        canManage: false,
        projectStatus: 'active',
      }),
    ).toEqual(['in_progress', 'ready_for_verify']);
    expect(
      allowedPunchTransitionsForRole('ready_for_verify', {
        canWrite: true,
        canManage: false,
        projectStatus: 'active',
      }),
    ).toEqual(['in_progress']);
    expect(
      allowedPunchTransitionsForRole('verified', {
        canWrite: true,
        canManage: false,
        projectStatus: 'active',
      }),
    ).toEqual([]);

    // Manager: full workflow including verified, waived, reopen
    expect(
      allowedPunchTransitionsForRole('ready_for_verify', {
        canWrite: true,
        canManage: true,
        projectStatus: 'active',
      }),
    ).toEqual(['in_progress', 'verified', 'waived']);
    expect(
      allowedPunchTransitionsForRole('verified', {
        canWrite: true,
        canManage: true,
        projectStatus: 'active',
      }),
    ).toEqual(['open']);

    // Archived project: zero transitions even for manager
    expect(
      allowedPunchTransitionsForRole('open', {
        canWrite: true,
        canManage: true,
        projectStatus: 'archived',
      }),
    ).toEqual([]);
  });

  it('enforces punch item edit, severity downgrade, photo cap/delete, and delete guards', () => {
    expect(canMutatePunchItems(true, 'active')).toBe(true);
    expect(canMutatePunchItems(true, 'archived')).toBe(false);
    expect(canManagePunchHandover(true, 'active')).toBe(true);
    expect(canManagePunchHandover(false, 'active')).toBe(false);

    const openCritical = samplePunchItem({ status: 'open', severity: 'critical' });
    const verifiedItem = samplePunchItem({ status: 'verified' });
    const waivedItem = samplePunchItem({ status: 'waived' });

    expect(isPunchItemLocked(openCritical)).toBe(false);
    expect(isPunchItemLocked(verifiedItem)).toBe(true);
    expect(isPunchItemLocked(waivedItem)).toBe(true);

    expect(canEditPunchItem(openCritical, { canWrite: true, projectStatus: 'active' })).toBe(true);
    expect(canEditPunchItem(verifiedItem, { canWrite: true, projectStatus: 'active' })).toBe(false);

    expect(
      canDowngradeCriticalSeverity(openCritical, { canManage: false, projectStatus: 'active' }),
    ).toBe(false);
    expect(
      canDowngradeCriticalSeverity(openCritical, { canManage: true, projectStatus: 'active' }),
    ).toBe(true);

    expect(canDeletePunchItem(openCritical, { canManage: false, projectStatus: 'active' })).toBe(
      false,
    );
    expect(canDeletePunchItem(openCritical, { canManage: true, projectStatus: 'active' })).toBe(
      true,
    );
    expect(canDeletePunchItem(verifiedItem, { canManage: true, projectStatus: 'active' })).toBe(
      false,
    );

    expect(
      canUploadPunchPhoto(openCritical, PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM - 1, {
        canWrite: true,
        projectStatus: 'active',
      }),
    ).toBe(true);
    expect(
      canUploadPunchPhoto(openCritical, PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM, {
        canWrite: true,
        projectStatus: 'active',
      }),
    ).toBe(false);

    const ownPhoto = samplePhoto({ createdBy: USER_ID });
    const otherPhoto = samplePhoto({ createdBy: OTHER_USER_ID });
    expect(
      canDeletePunchPhoto(openCritical, ownPhoto, {
        canWrite: true,
        canManage: false,
        currentUserId: USER_ID,
        projectStatus: 'active',
      }),
    ).toBe(true);
    expect(
      canDeletePunchPhoto(openCritical, otherPhoto, {
        canWrite: true,
        canManage: false,
        currentUserId: USER_ID,
        projectStatus: 'active',
      }),
    ).toBe(false);
    expect(
      canDeletePunchPhoto(openCritical, otherPhoto, {
        canWrite: true,
        canManage: true,
        currentUserId: USER_ID,
        projectStatus: 'active',
      }),
    ).toBe(true);
  });

  it('enforces handover lifecycle rules, signed immutability, and open-critical gate', () => {
    const draft = sampleHandover({ status: 'draft' });
    const ready = sampleHandover({ status: 'ready' });
    const signed = sampleHandover({ status: 'signed', signedByClientName: 'Anh Nam' });
    const voided = sampleHandover({ status: 'voided' });

    expect(isHandoverSignedImmutable(signed)).toBe(true);
    expect(isHandoverSignedImmutable(ready)).toBe(false);

    expect(canEditHandover(draft, true)).toBe(true);
    expect(canEditHandover(ready, true)).toBe(true);
    expect(canEditHandover(signed, true)).toBe(false);
    expect(canEditHandover(voided, true)).toBe(false);
    expect(canEditHandover(draft, false)).toBe(false);

    expect(canMarkHandoverReady(draft, true)).toBe(true);
    expect(canMarkHandoverReady(ready, true)).toBe(false);

    expect(canSignHandover(ready, true)).toBe(true);
    expect(canSignHandover(draft, true)).toBe(false);
    expect(canSignHandover(signed, true)).toBe(false);

    expect(canVoidHandover(draft, true)).toBe(true);
    expect(canVoidHandover(ready, true)).toBe(true);
    expect(canVoidHandover(signed, true)).toBe(false);
    expect(canVoidHandover(voided, true)).toBe(false);

    // Backend allows deleting draft handovers only.
    expect(canDeleteHandover(draft, true)).toBe(true);
    expect(canDeleteHandover(ready, true)).toBe(false);
    expect(canDeleteHandover(signed, true)).toBe(false);
    expect(canDeleteHandover(voided, true)).toBe(false);

    expect(requiresOpenCriticalAck(sampleSummary({ openCriticalCount: 2 }))).toBe(true);
    expect(requiresOpenCriticalAck(sampleSummary({ openCriticalCount: 0 }))).toBe(false);
  });

  it('filters by location, counts photos, maps badge variants, and classifies error codes', () => {
    const items = [
      samplePunchItem({ id: '1', location: 'Tầng 2 - WC chính', photoCount: 2 }),
      samplePunchItem({ id: '2', location: 'Sảnh lễ tân', photoCount: 3 }),
    ];
    expect(filterPunchItemsByLocation(items, 'wc')).toHaveLength(1);
    expect(filterPunchItemsByLocation(items, '   ')).toHaveLength(2);
    expect(countTotalPunchPhotos(items)).toBe(5);

    expect(punchStatusBadgeVariant('verified')).toBe('success');
    expect(punchSeverityBadgeVariant('critical')).toBe('destructive');
    expect(punchPhotoKindBadgeVariant('verification')).toBe('success');
    expect(handoverStatusBadgeVariant('signed')).toBe('success');

    expect(extractPunchHandoverErrorCode({ data: { code: 'PROJECT_PUNCH_ITEM_STALE' } })).toBe(
      'PROJECT_PUNCH_ITEM_STALE',
    );
    expect(isPunchItemStaleError({ code: 'PROJECT_PUNCH_ITEM_STALE' })).toBe(true);
    expect(isHandoverStaleError({ code: 'PROJECT_HANDOVER_STALE' })).toBe(true);
    expect(
      isOpenCriticalHandoverError({ code: 'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS' }),
    ).toBe(true);
    expect(isHandoverSignedImmutableError({ code: 'PROJECT_HANDOVER_SIGNED_IMMUTABLE' })).toBe(
      true,
    );
    expect(isPunchItemLockedError({ code: 'PROJECT_PUNCH_ITEM_LOCKED' })).toBe(true);
    expect(isPunchItemCodeExistsError({ code: 'PROJECT_PUNCH_ITEM_CODE_EXISTS' })).toBe(true);
    expect(isHandoverNumberExistsError({ code: 'PROJECT_HANDOVER_NUMBER_EXISTS' })).toBe(true);
    expect(isPunchPhotoLimitError({ code: 'PROJECT_PUNCH_ITEM_PHOTO_LIMIT' })).toBe(true);
    expect(isInvalidSignEnvelopeError({ code: 'PROJECT_HANDOVER_SIGN_ENVELOPE_INVALID' })).toBe(
      true,
    );
  });
});

describe('project-punch-handover oRPC wrappers, route view & 1:1 VI/EN i18n parity', () => {
  it('invokes all 16 punchItems.* and handovers.* RPC methods with idempotency keys on writes', async () => {
    const item = samplePunchItem();
    const summary = sampleSummary();
    const handover = sampleHandover();

    const punchRpc: ProjectPunchItemsRpcClient = {
      list: vi.fn(async (): Promise<ProjectPunchItemListResult> => ({
        projectId: PROJECT_ID,
        items: [item],
        summary,
        canManage: true,
      })),
      get: vi.fn(async (): Promise<ProjectPunchItemDetail> => ({
        item,
        photos: [samplePhoto()],
        canEdit: true,
        canManage: true,
      })),
      summary: vi.fn(async (): Promise<ProjectPunchListSummaryResult> => ({
        summary,
        canManage: true,
      })),
      create: vi.fn(async (): Promise<ProjectPunchItemMutateResult> => ({ item, summary })),
      update: vi.fn(async (): Promise<ProjectPunchItemMutateResult> => ({ item, summary })),
      transition: vi.fn(async (): Promise<ProjectPunchItemMutateResult> => ({ item, summary })),
      delete: vi.fn(async (): Promise<ProjectPunchItemDeleteResult> => ({
        projectId: PROJECT_ID,
        punchItemId: PUNCH_ID,
        deleted: true,
        storageKeys: [],
        summary,
      })),
      deletePhoto: vi.fn(async (): Promise<ProjectPunchItemPhotoDeleteResult> => ({
        projectId: PROJECT_ID,
        punchItemId: PUNCH_ID,
        photoId: PHOTO_ID,
        deleted: true,
        storageKey: `projects/${PROJECT_ID}/${PHOTO_ID}`,
      })),
    };

    const handoverRpc: ProjectHandoversRpcClient = {
      list: vi.fn(async (): Promise<ProjectHandoverListResult> => ({
        projectId: PROJECT_ID,
        items: [handover],
        punchSummary: summary,
        canManage: true,
      })),
      get: vi.fn(async (): Promise<ProjectHandoverDetail> => ({
        handover,
        punchSummary: summary,
        canManage: true,
      })),
      create: vi.fn(async (): Promise<ProjectHandoverMutateResult> => ({
        handover,
        punchSummary: summary,
      })),
      update: vi.fn(async (): Promise<ProjectHandoverMutateResult> => ({
        handover,
        punchSummary: summary,
      })),
      markReady: vi.fn(async (): Promise<ProjectHandoverMutateResult> => ({
        handover: { ...handover, status: 'ready' },
        punchSummary: summary,
      })),
      sign: vi.fn(async (): Promise<ProjectHandoverMutateResult> => ({
        handover: { ...handover, status: 'signed', signedByClientName: 'Anh Nam' },
        punchSummary: summary,
      })),
      void: vi.fn(async (): Promise<ProjectHandoverMutateResult> => ({
        handover: { ...handover, status: 'voided' },
        punchSummary: summary,
      })),
      delete: vi.fn(async (): Promise<ProjectHandoverDeleteResult> => ({
        projectId: PROJECT_ID,
        handoverId: HANDOVER_ID,
        deleted: true,
      })),
    };

    await listProjectPunchItems({ projectId: PROJECT_ID }, punchRpc);
    await getProjectPunchItem({ projectId: PROJECT_ID, punchItemId: PUNCH_ID }, punchRpc);
    await getProjectPunchListSummary({ projectId: PROJECT_ID }, punchRpc);
    await createProjectPunchItem({ projectId: PROJECT_ID, title: 'Lỗi gạch' }, punchRpc);
    await updateProjectPunchItem({ projectId: PROJECT_ID, punchItemId: PUNCH_ID, title: 'Lỗi gạch 2' }, punchRpc);
    await transitionProjectPunchItem({ projectId: PROJECT_ID, punchItemId: PUNCH_ID, status: 'in_progress' }, punchRpc);
    await deleteProjectPunchItem({ projectId: PROJECT_ID, punchItemId: PUNCH_ID }, punchRpc);
    await deleteProjectPunchItemPhoto({ projectId: PROJECT_ID, punchItemId: PUNCH_ID, photoId: PHOTO_ID }, punchRpc);

    await listProjectHandovers({ projectId: PROJECT_ID }, handoverRpc);
    await getProjectHandover({ projectId: PROJECT_ID, handoverId: HANDOVER_ID }, handoverRpc);
    await createProjectHandover({ projectId: PROJECT_ID, title: 'Bàn giao', handoverDate: '2026-12-25' }, handoverRpc);
    await updateProjectHandover({ projectId: PROJECT_ID, handoverId: HANDOVER_ID, title: 'Bàn giao 2' }, handoverRpc);
    await markProjectHandoverReady({ projectId: PROJECT_ID, handoverId: HANDOVER_ID, acknowledgeOpenCritical: true }, handoverRpc);
    await signProjectHandover({ projectId: PROJECT_ID, handoverId: HANDOVER_ID, signedByClientName: 'Anh Nam', acknowledgeOpenCritical: true }, handoverRpc);
    await voidProjectHandover({ projectId: PROJECT_ID, handoverId: HANDOVER_ID }, handoverRpc);
    await deleteProjectHandover({ projectId: PROJECT_ID, handoverId: HANDOVER_ID }, handoverRpc);

    expect(punchRpc.create).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(handoverRpc.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        signedByClientName: 'Anh Nam',
        acknowledgeOpenCritical: true,
        idempotencyKey: expect.any(String),
      }),
    );
    expect(parseProjectViewParam('punch_handover')).toBe('punch_handover');
  });

  it('maintains 1:1 VI/EN i18n key parity and zero coworker chat buttons', () => {
    const viPunchKeys = collectLeafKeys(viMessages.projects.punchHandover);
    const enPunchKeys = collectLeafKeys(en.projects.punchHandover);
    expect(viPunchKeys.length).toBeGreaterThan(80);
    expect(viPunchKeys).toEqual(enPunchKeys);

    const viPortalKeys = collectLeafKeys(viMessages.projects.portal.public.punchHandover);
    const enPortalKeys = collectLeafKeys(en.projects.portal.public.punchHandover);
    expect(viPortalKeys.length).toBeGreaterThan(10);
    expect(viPortalKeys).toEqual(enPortalKeys);

    expect(viMessages.projects.detail.viewPunchHandover).toBeTruthy();
    expect(en.projects.detail.viewPunchHandover).toBeTruthy();

    const panelSrc = readFileSync(
      resolve(HERE, '../src/components/projects/project-punch-handover-panel.tsx'),
      'utf8',
    );
    expect(panelSrc).toContain('data-testid="punch-handover-advisor-slot"');
    expect(panelSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
  });
});
