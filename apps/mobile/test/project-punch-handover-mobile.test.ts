// SPDX-License-Identifier: AGPL-3.0-only
// Unit and static-contract tests for Mobile Project Punch List, Site Photo Verification,
// Offline Field Snag Queue, Client Handover Sign-Off, and Click-Only @Vy Advisor
// (issue #12882, Wave 43A S1).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { CryptoPort } from '../src/auth/pkce.ts';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import { MESSAGES } from '../src/i18n.ts';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  PUNCH_HANDOVER_MESSAGES_EN,
  PUNCH_HANDOVER_MESSAGES_VI,
} from '../src/screens/teamwork/i18n-punch-handover.ts';
import { computeBytesSha256Hex } from '../src/screens/teamwork/photo-queue.ts';
import {
  MAX_PUNCH_IDEMPOTENCY_REPLAY_AGE_MS,
  MAX_PUNCH_PHOTO_PREVIEW_CACHE,
  PUNCH_PHOTO_MAX_BYTES,
  PUNCH_PHOTOS_MAX_PER_ITEM,
  allowedPunchTransitionsForRole,
  applyMutatedHandoverToList,
  applyMutatedPunchItemToList,
  applyProjectPunchHandoverProposalOnServer,
  bindPunchHandoverQueueSessionWipe,
  buildPunchHandoverProposalSignature,
  buildPunchPhotoUploadHeaderFilename,
  canApplyPunchHandoverProposal,
  canDeleteHandover,
  canDeletePunchItem,
  canDeletePunchPhoto,
  canDowngradeCriticalSeverity,
  canEditHandover,
  canEditPunchItem,
  canLoadMorePunchItems,
  canManagePunchHandover,
  canMarkHandoverReady,
  canMutatePunchItems,
  canSignHandover,
  canUploadPunchPhoto,
  canUsePunchHandoverAdvisor,
  canVoidHandover,
  classifyPunchHandoverError,
  computePunchSyncBackoffMs,
  countTotalPunchPhotos,
  createProjectHandoverOnServer,
  createProjectPunchItemOnServer,
  createPunchHandoverActionLock,
  createPunchHandoverRequestFence,
  createTeamworkPunchHandoverQueue,
  deleteProjectHandoverOnServer,
  deleteProjectPunchItemOnServer,
  deleteProjectPunchPhotoOnServer,
  evictPunchPhotoPreviewsOverBudget,
  fetchProjectPunchPhotoPreviewOnServer,
  flushPunchHandoverQueue,
  getProjectHandoverOnServer,
  getProjectPunchItemOnServer,
  getProjectPunchListSummaryOnServer,
  handoverStatusLabelKey,
  handoverStatusTone,
  isHandoverSignedImmutable,
  isPunchItemLocked,
  isPunchQueueIdempotencyExpired,
  isQueuedPunchDraftAutoRetryEligible,
  isQueuedPunchPhotoAutoRetryEligible,
  isValidPunchCode,
  isValidPunchLocalDate,
  listProjectHandoversOnServer,
  listProjectPunchItemsOnServer,
  loadPunchPickersOnServer,
  markProjectHandoverReadyOnServer,
  punchAdvisorAiStateLabelKey,
  punchAdvisorFlagLabelKey,
  punchAdvisorFlagTone,
  punchAdvisorPriorityLabelKey,
  punchAdvisorPriorityTone,
  punchAdvisorProposalKindLabelKey,
  punchAdvisorSeverityLabelKey,
  punchAdvisorSeverityTone,
  punchAdvisorVerdictLabelKey,
  punchAdvisorVerdictTone,
  punchPhotoKindLabelKey,
  punchPhotoKindTone,
  punchSeverityLabelKey,
  punchSeverityTone,
  punchStatusLabelKey,
  punchStatusTone,
  removeDeletedHandoverFromList,
  removeDeletedPunchItemFromList,
  requiresOpenCriticalAck,
  runProjectPunchHandoverAdvisorOnServer,
  sharedPunchHandoverIdempotencyStore,
  shouldRetainPunchIdempotencyKeyAfterError,
  signProjectHandoverOnServer,
  transitionProjectPunchItemOnServer,
  updateProjectHandoverOnServer,
  updateProjectPunchItemOnServer,
  uploadSinglePunchPhoto,
  validateHandoverFormInput,
  validatePunchItemFormInput,
  validatePunchPhotoAsset,
  voidProjectHandoverOnServer,
  watchPunchHandoverQueuePendingCount,
  type HandoverView,
  type PunchHandoverAdvisorApiResult,
  type PunchHandoverAdvisorFlagCode,
  type PunchHandoverAdvisorProposal,
  type PunchHandoverClient,
  type PunchHandoverQueueScope,
  type PunchHandoverSessionSource,
  type PunchItemPhotoItem,
  type PunchItemView,
  type PunchListSummary,
  type PunchPhotoPreviewCacheEntry,
} from '../src/screens/teamwork/punch-handover-model.ts';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../src');

const TEST_PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TEST_PUNCH_ID = '22222222-2222-4222-8222-222222222222';
const TEST_HANDOVER_ID = '33333333-3333-4333-8333-333333333333';
const TEST_PHOTO_ID = '44444444-4444-4444-8444-444444444444';
const TEST_USER_ID = '55555555-5555-4555-8555-555555555555';
const TEST_OTHER_USER_ID = '66666666-6666-4666-8666-666666666666';

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

function fakeCrypto(seed = 1): CryptoPort {
  let n = seed;
  return {
    randomBytes(len: number): Uint8Array {
      n += 1;
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = (n * 37 + i * 19) & 0xff;
      }
      return out;
    },
    async sha256(bytes: Uint8Array): Promise<Uint8Array> {
      const digest = createHash('sha256').update(bytes).digest();
      return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
    },
  };
}

function makeMemoryKv(): KeyValue & {
  dump: () => Map<string, string>;
  setFailGets: (fail: boolean) => void;
} {
  const store = new Map<string, string>();
  let failGets = false;
  return {
    async get(key: string): Promise<string | null> {
      if (failGets) throw new Error('Keychain unavailable');
      return store.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async remove(key: string): Promise<void> {
      store.delete(key);
    },
    dump: () => store,
    setFailGets: (fail: boolean) => {
      failGets = fail;
    },
  };
}

function makeBlobPort(map: Record<string, Uint8Array> = {}): ReceiptBlobPort {
  return {
    async readBytes(uri: string): Promise<Uint8Array> {
      const found = map[uri];
      if (!found) throw new Error(`Missing local file: ${uri}`);
      return found;
    },
  };
}

function makeKernelError(code: string, status = 409, message = code): Error & {
  code: string;
  status: number;
} {
  return Object.assign(new Error(message), { code, status });
}

function makeScope(overrides: Partial<PunchHandoverQueueScope> = {}): PunchHandoverQueueScope {
  return {
    serverUrl: overrides.serverUrl ?? 'https://app.ludy.vn',
    orgId: overrides.orgId ?? 'org-1',
    orgSlug: overrides.orgSlug ?? 'cong-ty-a',
    userId: overrides.userId ?? TEST_USER_ID,
  };
}

function makeSummary(overrides: Partial<PunchListSummary> = {}): PunchListSummary {
  return {
    projectId: overrides.projectId ?? TEST_PROJECT_ID,
    total: overrides.total ?? 4,
    openCount: overrides.openCount ?? 1,
    inProgressCount: overrides.inProgressCount ?? 1,
    readyForVerifyCount: overrides.readyForVerifyCount ?? 1,
    verifiedCount: overrides.verifiedCount ?? 1,
    waivedCount: overrides.waivedCount ?? 0,
    openCriticalCount: overrides.openCriticalCount ?? 1,
    openMajorCount: overrides.openMajorCount ?? 1,
    openMinorCount: overrides.openMinorCount ?? 1,
    overdueCount: overrides.overdueCount ?? 1,
    readyForHandover: overrides.readyForHandover ?? false,
  };
}

function makePunchItem(overrides: Partial<PunchItemView> = {}): PunchItemView {
  return {
    id: overrides.id ?? TEST_PUNCH_ID,
    projectId: overrides.projectId ?? TEST_PROJECT_ID,
    code: overrides.code ?? 'PL-001',
    title: overrides.title ?? 'Cracked hallway tile near elevator B',
    description: overrides.description ?? 'Replace two cracked porcelain tiles before client walkthrough',
    location: overrides.location ?? 'Floor 3 - Corridor B',
    severity: overrides.severity ?? 'critical',
    status: overrides.status ?? 'open',
    assigneeMemberId: overrides.assigneeMemberId === undefined ? TEST_USER_ID : overrides.assigneeMemberId,
    assigneeMemberName:
      overrides.assigneeMemberName === undefined ? 'Nguyen Van A' : overrides.assigneeMemberName,
    subcontractId: overrides.subcontractId === undefined ? null : overrides.subcontractId,
    subcontractCode: overrides.subcontractCode === undefined ? null : overrides.subcontractCode,
    subcontractTitle: overrides.subcontractTitle === undefined ? null : overrides.subcontractTitle,
    taskId: overrides.taskId === undefined ? null : overrides.taskId,
    dueDate: overrides.dueDate === undefined ? '2026-05-15' : overrides.dueDate,
    resolutionNote: overrides.resolutionNote ?? '',
    verifiedBy: overrides.verifiedBy === undefined ? null : overrides.verifiedBy,
    verifiedByName: overrides.verifiedByName === undefined ? null : overrides.verifiedByName,
    verifiedAt: overrides.verifiedAt === undefined ? null : overrides.verifiedAt,
    tainted: overrides.tainted ?? false,
    photoCount: overrides.photoCount ?? 1,
    createdBy: overrides.createdBy ?? TEST_USER_ID,
    createdByName: overrides.createdByName ?? 'Nguyen Van A',
    createdAt: overrides.createdAt ?? '2026-05-01T08:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-05-01T09:00:00.000Z',
  };
}

function makePunchPhoto(overrides: Partial<PunchItemPhotoItem> = {}): PunchItemPhotoItem {
  return {
    id: overrides.id ?? TEST_PHOTO_ID,
    projectId: overrides.projectId ?? TEST_PROJECT_ID,
    punchItemId: overrides.punchItemId ?? TEST_PUNCH_ID,
    kind: overrides.kind ?? 'before',
    storageKey: overrides.storageKey ?? 'punch-photos/photo-1.jpg',
    caption: overrides.caption ?? 'Initial crack inspection',
    filename: overrides.filename ?? 'crack-001.jpg',
    contentType: overrides.contentType ?? 'image/jpeg',
    sizeBytes: overrides.sizeBytes ?? JPEG_BYTES.byteLength,
    sha256: overrides.sha256 ?? null,
    createdBy: overrides.createdBy ?? TEST_USER_ID,
    createdByName: overrides.createdByName ?? 'Nguyen Van A',
    createdAt: overrides.createdAt ?? '2026-05-01T08:15:00.000Z',
  };
}

function makeHandover(overrides: Partial<HandoverView> = {}): HandoverView {
  return {
    id: overrides.id ?? TEST_HANDOVER_ID,
    projectId: overrides.projectId ?? TEST_PROJECT_ID,
    handoverNumber: overrides.handoverNumber ?? 'HO-2026-01',
    title: overrides.title ?? 'Floor 3 Interior Fit-Out Handover',
    handoverDate: overrides.handoverDate ?? '2026-05-20',
    scopeSummary: overrides.scopeSummary ?? 'Tiling, ceiling, lighting and MEP testing',
    clientName: overrides.clientName ?? 'Minh Duc Retail JSC',
    clientContact: overrides.clientContact ?? 'client@example.com',
    status: overrides.status ?? 'draft',
    portalVisible: overrides.portalVisible ?? false,
    openCriticalAcknowledged: overrides.openCriticalAcknowledged ?? false,
    signedByClientName:
      overrides.signedByClientName === undefined ? null : overrides.signedByClientName,
    signedAt: overrides.signedAt === undefined ? null : overrides.signedAt,
    signEnvelopeId: overrides.signEnvelopeId === undefined ? null : overrides.signEnvelopeId,
    createdBy: overrides.createdBy ?? TEST_USER_ID,
    createdByName: overrides.createdByName ?? 'Nguyen Van A',
    createdAt: overrides.createdAt ?? '2026-05-02T07:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-05-02T08:00:00.000Z',
  };
}

function makeProposal(
  overrides: Partial<PunchHandoverAdvisorProposal> = {},
): PunchHandoverAdvisorProposal {
  return {
    id: overrides.id ?? 'prop-1',
    kind: overrides.kind ?? 'create_remediation_task',
    priority: overrides.priority ?? 'high',
    punchItemId: overrides.punchItemId === undefined ? TEST_PUNCH_ID : overrides.punchItemId,
    punchItemCode: overrides.punchItemCode === undefined ? 'PL-001' : overrides.punchItemCode,
    handoverId: overrides.handoverId === undefined ? null : overrides.handoverId,
    handoverNumber: overrides.handoverNumber === undefined ? null : overrides.handoverNumber,
    title: overrides.title ?? 'Remediate cracked Floor 3 hallway tile before sign-off',
    description: overrides.description ?? 'Replace tiles and upload verification photo',
    rationale: overrides.rationale ?? 'Open critical snag blocks clean handover sign-off',
    location: overrides.location ?? 'Floor 3 - Corridor B',
    severity: overrides.severity ?? 'critical',
    flagCodes: overrides.flagCodes ?? ['OPEN_CRITICAL_SNAGS'],
    tainted: true,
    humanApprovalRequired: true,
  };
}

function makeAdvisorResult(
  overrides: Partial<PunchHandoverAdvisorApiResult> = {},
): PunchHandoverAdvisorApiResult {
  return {
    projectId: overrides.projectId ?? TEST_PROJECT_ID,
    projectName: overrides.projectName ?? 'Tower A',
    punchItemId: overrides.punchItemId === undefined ? null : overrides.punchItemId,
    handoverId: overrides.handoverId === undefined ? null : overrides.handoverId,
    asOfDate: overrides.asOfDate ?? '2026-05-15',
    locale: overrides.locale ?? 'vi',
    agent: 'gm',
    operation: 'projects.punch_handover_advisor',
    verdict: overrides.verdict ?? 'blocked',
    mode: overrides.mode ?? 'deterministic',
    aiState: overrides.aiState ?? 'off',
    summary: overrides.summary ?? '1 open critical snag blocks clean client sign-off.',
    stats: overrides.stats ?? {
      totalPunchItems: 4,
      openPunchCount: 2,
      openCriticalCount: 1,
      openMajorCount: 1,
      openMinorCount: 1,
      readyForVerifyCount: 1,
      verifiedCount: 1,
      waivedCount: 0,
      missingVerificationPhotoCount: 1,
      overdueSnagCount: 1,
      unassignedOpenCount: 0,
      totalHandoverCount: 1,
      draftHandoverCount: 0,
      unsignedReadyHandoverCount: 1,
      signedHandoverCount: 0,
      criticalCount: 1,
      warnCount: 1,
      infoCount: 0,
    },
    highlights: overrides.highlights ?? ['Resolve PL-001 before scheduling final sign-off'],
    findings: overrides.findings ?? [
      {
        id: 'find-1',
        severity: 'critical',
        flagCode: 'OPEN_CRITICAL_SNAGS',
        punchItemId: TEST_PUNCH_ID,
        punchItemCode: 'PL-001',
        handoverId: null,
        handoverNumber: null,
        title: 'Open critical snag PL-001',
        detail: 'Cracked hallway tile near elevator B has not been verified.',
      },
    ],
    handoverChecklistDraft:
      overrides.handoverChecklistDraft ?? '1. Verify PL-001 with after/verification photos.',
    proposals: overrides.proposals ?? [makeProposal()],
    verifiedFlagCodes: overrides.verifiedFlagCodes ?? ['OPEN_CRITICAL_SNAGS'],
    notice: overrides.notice ?? 'Review and confirm before applying any proposal.',
    tainted: true,
    humanApprovalRequired: true,
  };
}

function makeMockClient(): PunchHandoverClient {
  return {
    projects: {
      punchItems: {
        list: vi.fn(),
        get: vi.fn(),
        summary: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        transition: vi.fn(),
        delete: vi.fn(),
        deletePhoto: vi.fn(),
      },
      handovers: {
        list: vi.fn(),
        get: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        markReady: vi.fn(),
        sign: vi.fn(),
        void: vi.fn(),
        delete: vi.fn(),
      },
      punchHandover: {
        advisor: vi.fn(),
        applyProposal: vi.fn(),
      },
      board: vi.fn(),
      subcontracts: {
        list: vi.fn(),
      },
    },
  };
}

describe('punch-handover-model validation and photo security checks', () => {
  it('validates punch codes, local YYYY-MM-DD dates, and punch/handover forms', () => {
    expect(isValidPunchCode('PL-001')).toBe(true);
    expect(isValidPunchCode('HO_2026.01')).toBe(true);
    expect(isValidPunchCode('invalid space')).toBe(false);
    expect(isValidPunchCode('-leading-dash')).toBe(false);

    expect(isValidPunchLocalDate('2026-05-15')).toBe(true);
    expect(isValidPunchLocalDate('2024-02-29')).toBe(true);
    expect(isValidPunchLocalDate('2026-02-29')).toBe(false);
    expect(isValidPunchLocalDate('2026-13-01')).toBe(false);
    expect(isValidPunchLocalDate('15/05/2026')).toBe(false);

    expect(validatePunchItemFormInput({ title: 'Loose handrail', code: 'PL-02', dueDate: '2026-05-15' })).toEqual({
      ok: true,
    });
    expect(validatePunchItemFormInput({ title: '   ' })).toEqual({
      ok: false,
      reason: 'titleRequired',
    });
    expect(validatePunchItemFormInput({ title: 'Loose handrail', code: 'PL 02' })).toEqual({
      ok: false,
      reason: 'codeInvalid',
    });
    expect(validatePunchItemFormInput({ title: 'Loose handrail', dueDate: '2026-02-30' })).toEqual({
      ok: false,
      reason: 'dateInvalid',
    });

    expect(
      validateHandoverFormInput({
        handoverNumber: 'HO-01',
        title: 'Phase 1 Handover',
        handoverDate: '2026-05-20',
      }),
    ).toEqual({ ok: true });
    expect(
      validateHandoverFormInput({ title: '', handoverDate: '2026-05-20' }),
    ).toEqual({ ok: false, reason: 'titleRequired' });
    expect(
      validateHandoverFormInput({
        handoverNumber: 'BAD CODE!',
        title: 'Phase 1',
        handoverDate: '2026-05-20',
      }),
    ).toEqual({ ok: false, reason: 'codeInvalid' });
    expect(
      validateHandoverFormInput({ title: 'Phase 1', handoverDate: 'bad-date' }),
    ).toEqual({ ok: false, reason: 'dateInvalid' });
  });

  it('enforces JPEG/PNG/WebP magic-byte, size, and safe local URI validation for site photos', () => {
    const okJpeg = validatePunchPhotoAsset({
      uri: 'file:///var/mobile/photo-1.jpg',
      bytes: JPEG_BYTES,
      filename: 'site 01.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: JPEG_BYTES.byteLength,
    });
    expect(okJpeg.ok).toBe(true);

    const okPng = validatePunchPhotoAsset({
      uri: null,
      bytes: PNG_BYTES,
      filename: 'verify.png',
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.byteLength,
    });
    expect(okPng.ok).toBe(true);

    const okWebp = validatePunchPhotoAsset({
      uri: 'content://media/external/images/1',
      bytes: WEBP_BYTES,
      filename: 'after.webp',
      mimeType: 'image/webp',
      sizeBytes: WEBP_BYTES.byteLength,
    });
    expect(okWebp.ok).toBe(true);

    // Reject SVG, PDF, mismatched magic bytes, empty, oversized, and remote/traversal URIs
    expect(
      validatePunchPhotoAsset({
        uri: null,
        bytes: SVG_BYTES,
        filename: 'evil.svg',
        mimeType: 'image/svg+xml',
        sizeBytes: SVG_BYTES.byteLength,
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    expect(
      validatePunchPhotoAsset({
        uri: null,
        bytes: PDF_BYTES,
        filename: 'doc.pdf',
        mimeType: 'application/pdf',
        sizeBytes: PDF_BYTES.byteLength,
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    expect(
      validatePunchPhotoAsset({
        uri: null,
        bytes: PNG_BYTES,
        filename: 'spoof.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: PNG_BYTES.byteLength,
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    expect(
      validatePunchPhotoAsset({
        uri: 'file:///tmp/empty.jpg',
        bytes: new Uint8Array(0),
        filename: 'empty.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 0,
      }),
    ).toEqual({ ok: false, reason: 'empty' });

    expect(
      validatePunchPhotoAsset({
        uri: 'file:///tmp/huge.jpg',
        bytes: null,
        filename: 'huge.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: PUNCH_PHOTO_MAX_BYTES + 1,
      }),
    ).toEqual({ ok: false, reason: 'too_large' });

    expect(
      validatePunchPhotoAsset({
        uri: 'https://evil.example/photo.jpg',
        bytes: null,
        filename: 'remote.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1024,
      }),
    ).toEqual({ ok: false, reason: 'invalid_source' });

    expect(
      validatePunchPhotoAsset({
        uri: 'file:///var/mobile/../etc/passwd',
        bytes: null,
        filename: 'traversal.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1024,
      }),
    ).toEqual({ ok: false, reason: 'invalid_source' });

    expect(countTotalPunchPhotos([makePunchItem({ photoCount: 2 }), makePunchItem({ photoCount: 3 })])).toBe(5);
  });
});

describe('punch-handover-model RBAC, lifecycle guards, and local list transitions', () => {
  it('enforces strict viewer / member / manager / archived permissions', () => {
    // Viewer (canWrite=false, canManage=false)
    expect(canMutatePunchItems(false, 'active')).toBe(false);
    expect(canManagePunchHandover(false, 'active')).toBe(false);
    expect(canUsePunchHandoverAdvisor(false, false)).toBe(false);
    expect(canApplyPunchHandoverProposal(false, 'active')).toBe(false);
    expect(
      allowedPunchTransitionsForRole('open', {
        canWrite: false,
        canManage: false,
        projectStatus: 'active',
      }),
    ).toEqual([]);

    // Member (canWrite=true, canManage=false)
    expect(canMutatePunchItems(true, 'active')).toBe(true);
    expect(canUsePunchHandoverAdvisor(true, false)).toBe(true);
    expect(canApplyPunchHandoverProposal(false, 'active')).toBe(false);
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

    const criticalOpen = makePunchItem({ severity: 'critical', status: 'open' });
    const majorOpen = makePunchItem({ severity: 'major', status: 'open' });
    const verifiedItem = makePunchItem({ status: 'verified' });
    expect(canEditPunchItem(criticalOpen, { canWrite: true, projectStatus: 'active' })).toBe(true);
    expect(canEditPunchItem(verifiedItem, { canWrite: true, projectStatus: 'active' })).toBe(false);
    expect(isPunchItemLocked(verifiedItem)).toBe(true);
    expect(canDowngradeCriticalSeverity(criticalOpen, { canManage: false, projectStatus: 'active' })).toBe(false);
    expect(canDowngradeCriticalSeverity(majorOpen, { canManage: false, projectStatus: 'active' })).toBe(true);
    expect(canDeletePunchItem(criticalOpen, { canManage: false, projectStatus: 'active' })).toBe(false);

    // Photo delete: member can delete own photo on unlocked item only, not other user's photo
    const ownPhoto = makePunchPhoto({ createdBy: TEST_USER_ID });
    const otherPhoto = makePunchPhoto({ createdBy: TEST_OTHER_USER_ID });
    expect(
      canDeletePunchPhoto(criticalOpen, ownPhoto, {
        canWrite: true,
        canManage: false,
        currentUserId: TEST_USER_ID,
        projectStatus: 'active',
      }),
    ).toBe(true);
    expect(
      canDeletePunchPhoto(criticalOpen, otherPhoto, {
        canWrite: true,
        canManage: false,
        currentUserId: TEST_USER_ID,
        projectStatus: 'active',
      }),
    ).toBe(false);
    expect(
      canUploadPunchPhoto(criticalOpen, PUNCH_PHOTOS_MAX_PER_ITEM, {
        canWrite: true,
        projectStatus: 'active',
      }),
    ).toBe(false);

    // Manager on active project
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
    expect(canDowngradeCriticalSeverity(criticalOpen, { canManage: true, projectStatus: 'active' })).toBe(true);
    expect(canDeletePunchItem(criticalOpen, { canManage: true, projectStatus: 'active' })).toBe(true);
    expect(canDeletePunchItem(verifiedItem, { canManage: true, projectStatus: 'active' })).toBe(false);
    expect(canApplyPunchHandoverProposal(true, 'active')).toBe(true);
    expect(
      canDeletePunchPhoto(criticalOpen, otherPhoto, {
        canWrite: true,
        canManage: true,
        currentUserId: TEST_USER_ID,
        projectStatus: 'active',
      }),
    ).toBe(true);

    // Archived project locks all writes and proposal apply (read-only advisor still allowed)
    expect(canMutatePunchItems(true, 'archived')).toBe(false);
    expect(canManagePunchHandover(true, 'archived')).toBe(false);
    expect(canApplyPunchHandoverProposal(true, 'archived')).toBe(false);
    expect(canUsePunchHandoverAdvisor(true, true)).toBe(true);

    // Handover lifecycle guards
    const draftHo = makeHandover({ status: 'draft' });
    const readyHo = makeHandover({ status: 'ready' });
    const signedHo = makeHandover({ status: 'signed' });
    const voidedHo = makeHandover({ status: 'voided' });
    expect(canEditHandover(draftHo, true)).toBe(true);
    expect(canEditHandover(readyHo, true)).toBe(true);
    expect(canEditHandover(signedHo, true)).toBe(false);
    expect(isHandoverSignedImmutable(signedHo)).toBe(true);
    expect(canMarkHandoverReady(draftHo, true)).toBe(true);
    expect(canMarkHandoverReady(readyHo, true)).toBe(false);
    expect(canSignHandover(readyHo, true)).toBe(true);
    expect(canSignHandover(draftHo, true)).toBe(false);
    expect(canVoidHandover(readyHo, true)).toBe(true);
    expect(canVoidHandover(signedHo, true)).toBe(false);
    expect(canDeleteHandover(draftHo, true)).toBe(true);
    expect(canDeleteHandover(readyHo, true)).toBe(false);
    expect(canDeleteHandover(voidedHo, true)).toBe(false);

    expect(requiresOpenCriticalAck(makeSummary({ openCriticalCount: 2 }))).toBe(true);
    expect(requiresOpenCriticalAck(makeSummary({ openCriticalCount: 0 }))).toBe(false);
    expect(
      canLoadMorePunchItems({
        itemCount: 25,
        currentLimit: 25,
        loadingMore: false,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(true);
    expect(
      canLoadMorePunchItems({
        itemCount: 100,
        currentLimit: 100,
        loadingMore: false,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(false);
  });

  it('applies synchronous local list updates and removals cleanly across active filters', () => {
    const a = makePunchItem({ id: 'p-1', status: 'open', severity: 'critical' });
    const b = makePunchItem({ id: 'p-2', status: 'in_progress', severity: 'major' });
    const updatedA = { ...a, status: 'verified' as const };

    expect(
      applyMutatedPunchItemToList([a, b], updatedA, { statusFilter: 'open' }).map((i) => i.id),
    ).toEqual(['p-2']);
    expect(
      applyMutatedPunchItemToList([a, b], updatedA, { statusFilter: 'all' })[0]?.status,
    ).toBe('verified');
    expect(removeDeletedPunchItemFromList([a, b], 'p-1').map((i) => i.id)).toEqual(['p-2']);

    const ho1 = makeHandover({ id: 'h-1', status: 'draft' });
    const ho2 = makeHandover({ id: 'h-2', status: 'ready' });
    const ho1Ready = { ...ho1, status: 'ready' as const };
    expect(applyMutatedHandoverToList([ho1, ho2], ho1Ready, 'draft').map((h) => h.id)).toEqual([
      'h-2',
    ]);
    expect(applyMutatedHandoverToList([ho1, ho2], ho1Ready, 'all')[0]?.status).toBe('ready');
    expect(removeDeletedHandoverFromList([ho1, ho2], 'h-1').map((h) => h.id)).toEqual(['h-2']);
  });

  it('classifies domain, concurrency, MFA, auth, and offline errors accurately', () => {
    const onKernelError = vi.fn();
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_PUNCH_ITEM_STALE', 409)).kind,
    ).toBe('stale');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_HANDOVER_STALE', 409)).kind,
    ).toBe('stale');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_PUNCH_ITEM_LOCKED', 409)).kind,
    ).toBe('locked');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_HANDOVER_SIGNED_IMMUTABLE', 409)).kind,
    ).toBe('locked');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_HANDOVER_LOCKED', 409)).kind,
    ).toBe('locked');
    expect(
      classifyPunchHandoverError(
        makeKernelError('PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS', 409),
      ).kind,
    ).toBe('open-critical');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_PUNCH_ITEM_CODE_EXISTS', 409)).kind,
    ).toBe('duplicate-code');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_HANDOVER_NUMBER_EXISTS', 409)).kind,
    ).toBe('duplicate-code');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_PUNCH_ITEM_PHOTO_LIMIT', 409)).kind,
    ).toBe('photo-limit');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_MANAGER_REQUIRED', 403)).kind,
    ).toBe('forbidden');
    expect(
      classifyPunchHandoverError(makeKernelError('PROJECT_PUNCH_ITEM_NOT_FOUND', 404)).kind,
    ).toBe('not-found');
    expect(classifyPunchHandoverError(makeKernelError('MFA_REQUIRED', 403)).kind).toBe('mfa');
    expect(
      classifyPunchHandoverError(makeKernelError('UNAUTHENTICATED', 401), onKernelError).kind,
    ).toBe('auth');
    expect(onKernelError).toHaveBeenCalledTimes(1);
    expect(classifyPunchHandoverError(new TypeError('Network request failed')).kind).toBe('offline');

    expect(shouldRetainPunchIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainPunchIdempotencyKeyAfterError('generic', 'RETRY')).toBe(true);
    expect(shouldRetainPunchIdempotencyKeyAfterError('conflict', 'IDEMPOTENCY_MISMATCH')).toBe(
      false,
    );
    expect(shouldRetainPunchIdempotencyKeyAfterError('validation')).toBe(false);
  });
});

describe('persistent encrypted offline field snag & photo queue + authenticated upload/preview', () => {
  it('persists queued snag drafts with attached photos across restart, enforces edit lease, and rotates idempotencyKey safely', async () => {
    const kv = makeMemoryKv();
    const crypto = fakeCrypto(7);
    const scope = makeScope();
    const queue = createTeamworkPunchHandoverQueue(kv);

    const enqueued = await queue.enqueueDraft(
      scope,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Tower A',
        code: 'PL-OFF-1',
        title: 'Water stain on ceiling panel',
        description: 'Check AC condensate pipe above corridor',
        location: 'Floor 4',
        severity: 'major',
        dueDate: '2026-05-18',
        queuedPhotos: [
          {
            kind: 'before',
            caption: 'Ceiling stain before repair',
            asset: {
              uri: 'file:///var/mobile/stain.jpg',
              bytes: JPEG_BYTES,
              filename: 'stain.jpg',
              mimeType: 'image/jpeg',
              sizeBytes: JPEG_BYTES.byteLength,
            },
            sha256: await computeBytesSha256Hex(crypto, JPEG_BYTES),
          },
        ],
      },
      { crypto, now: () => 1_700_000_000_000 },
    );

    expect(enqueued.ok).toBe(true);
    if (!enqueued.ok) return;
    expect(enqueued.draft.queuedPhotos).toHaveLength(1);
    const originalIdemKey = enqueued.draft.idempotencyKey;

    // Fresh queue instance reads back persisted chunked state
    const restored = createTeamworkPunchHandoverQueue(kv);
    const loaded = await restored.loadProject(scope, TEST_PROJECT_ID);
    expect(loaded.drafts).toHaveLength(1);
    expect(loaded.drafts[0]?.idempotencyKey).toBe(originalIdemKey);
    expect(loaded.drafts[0]?.queuedPhotos).toHaveLength(1);

    // Edit lease pauses flush
    queue.beginEdit(enqueued.draft.id);
    expect(queue.isEditing(enqueued.draft.id)).toBe(true);
    const client = makeMockClient();
    const pausedFlush = await flushPunchHandoverQueue({
      queue,
      scope,
      projectId: TEST_PROJECT_ID,
      client,
    });
    expect(pausedFlush.syncedCount).toBe(0);
    expect(client.projects.punchItems.create).not.toHaveBeenCalled();
    queue.endEdit(enqueued.draft.id);

    // Simulate failed non-ambiguous attempt (attempts = 1, outcomeUnknown = false) -> edit rotates key
    await queue.update(scope, (curr) => ({
      state: {
        ...curr,
        drafts: curr.drafts.map((d) => ({ ...d, attempts: 1, outcomeUnknown: false })),
      },
      write: true,
    }));
    const edited = await queue.updateDraft(
      scope,
      enqueued.draft.id,
      { title: 'Updated ceiling stain description' },
      { crypto, now: () => 1_700_000_005_000 },
    );
    expect(edited.ok).toBe(true);
    expect(edited.draft?.idempotencyKey).not.toBe(originalIdemKey);

    // Simulate outcomeUnknown = true -> payload edits must be blocked
    await queue.update(scope, (curr) => ({
      state: {
        ...curr,
        drafts: curr.drafts.map((d) => ({
          ...d,
          outcomeUnknown: true,
          firstSentAt: 1_700_000_000_000,
        })),
      },
      write: true,
    }));
    const blockedEdit = await queue.updateDraft(
      scope,
      enqueued.draft.id,
      { title: 'Should be rejected' },
      { crypto },
    );
    expect(blockedEdit.ok).toBe(false);
    expect(blockedEdit.reason).toBe('outcome_unknown');

    // 6-day idempotency expiry check
    const expiredCheckNow = 1_700_000_000_000 + MAX_PUNCH_IDEMPOTENCY_REPLAY_AGE_MS + 1;
    expect(
      isPunchQueueIdempotencyExpired(
        { outcomeUnknown: true, firstSentAt: 1_700_000_000_000, createdAt: 1_700_000_000_000 },
        expiredCheckNow,
      ),
    ).toBe(true);
    expect(
      isQueuedPunchDraftAutoRetryEligible(
        {
          syncStatus: 'pending',
          retryable: true,
          outcomeUnknown: true,
          firstSentAt: 1_700_000_000_000,
          createdAt: 1_700_000_000_000,
        },
        expiredCheckNow,
      ),
    ).toBe(false);
  });

  it('recovers cold-start syncing drafts/photos conservatively and flushes draft -> promoted photo -> raw binary upload', async () => {
    const kv = makeMemoryKv();
    const crypto = fakeCrypto(13);
    const scope = makeScope();
    const queue = createTeamworkPunchHandoverQueue(kv);
    const jpegSha = await computeBytesSha256Hex(crypto, JPEG_BYTES);

    const enqueued = await queue.enqueueDraft(
      scope,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Tower A',
        title: 'Unsealed bathroom joint',
        severity: 'critical',
        queuedPhotos: [
          {
            kind: 'before',
            caption: 'Joint gap photo',
            asset: {
              uri: 'file:///var/mobile/joint.jpg',
              bytes: JPEG_BYTES,
              filename: 'joint.jpg',
              mimeType: 'image/jpeg',
              sizeBytes: JPEG_BYTES.byteLength,
            },
            sha256: jpegSha,
          },
        ],
      },
      { crypto, now: () => 1_700_000_000_000 },
    );
    expect(enqueued.ok).toBe(true);
    if (!enqueued.ok) return;

    // Simulate process kill mid-sync: mark syncing then load from fresh queue instance
    await queue.update(scope, (curr) => ({
      state: {
        ...curr,
        drafts: curr.drafts.map((d) => ({ ...d, syncStatus: 'syncing' })),
      },
      write: true,
    }));
    const coldRestartQueue = createTeamworkPunchHandoverQueue(kv);
    const recovered = await coldRestartQueue.load(scope);
    expect(recovered.drafts[0]?.syncStatus).toBe('pending');
    expect(recovered.drafts[0]?.outcomeUnknown).toBe(true);

    // Flush draft + promoted photo using blobPort fallback
    const client = makeMockClient();
    const createdItem = makePunchItem({ id: TEST_PUNCH_ID, title: 'Unsealed bathroom joint' });
    const summary = makeSummary();
    vi.mocked(client.projects.punchItems.create).mockResolvedValue({
      item: createdItem,
      summary,
    });

    const uploadedPhoto = makePunchPhoto({ id: TEST_PHOTO_ID, sha256: jpegSha });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ photo: uploadedPhoto }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const flushRes = await flushPunchHandoverQueue({
      queue: coldRestartQueue,
      scope,
      projectId: TEST_PROJECT_ID,
      client,
      getAccessToken: async () => 'token-secret-123',
      blobPort: makeBlobPort({ 'file:///var/mobile/joint.jpg': JPEG_BYTES }),
      crypto,
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => 1_700_000_010_000,
    });

    expect(flushRes.stoppedReason).toBe('done');
    expect(flushRes.syncedDraftCount).toBe(1);
    expect(flushRes.syncedPhotoCount).toBe(1);
    expect(flushRes.remainingCount).toBe(0);
    expect(client.projects.punchItems.create).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: TEST_PROJECT_ID,
        idempotencyKey: enqueued.draft.idempotencyKey,
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [uploadUrl, uploadInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(uploadUrl).toBe(
      `https://app.ludy.vn/api/projects/${TEST_PROJECT_ID}/punch-items/${TEST_PUNCH_ID}/photos`,
    );
    const headers = uploadInit.headers as Record<string, string>;
    expect(headers['content-type']).toBe('image/jpeg');
    expect(headers['x-punch-photo-kind']).toBe('before');
    expect(headers['x-punch-photo-caption']).toBe(encodeURIComponent('Joint gap photo'));
    expect(headers['authorization']).toBe('Bearer token-secret-123');
    expect(headers['x-ludy-org']).toBe('cong-ty-a');
  });

  it('reconciles ambiguous photo upload retries via punchItems.get without duplicating uploads', async () => {
    const crypto = fakeCrypto(21);
    const scope = makeScope();
    const sha256 = await computeBytesSha256Hex(crypto, PNG_BYTES);
    const photoItemId = '77777777-7777-4777-8777-777777777777';
    const expectedFilename = buildPunchPhotoUploadHeaderFilename(
      'verified.png',
      'image/png',
      photoItemId,
    );
    const existingPhoto = makePunchPhoto({
      id: TEST_PHOTO_ID,
      kind: 'verification',
      filename: expectedFilename,
      contentType: 'image/png',
      caption: 'Repaired and verified',
      sizeBytes: PNG_BYTES.byteLength,
      sha256,
      createdBy: TEST_USER_ID,
    });

    const client = makeMockClient();
    vi.mocked(client.projects.punchItems.get).mockResolvedValue({
      item: makePunchItem(),
      photos: [existingPhoto],
      canEdit: true,
      canManage: true,
    });
    const fetchMock = vi.fn();

    const outcome = await uploadSinglePunchPhoto(
      {
        fetchFn: fetchMock as unknown as typeof fetch,
        getAccessToken: async () => 'token-abc',
        blobPort: makeBlobPort(),
        crypto,
        client: client.projects.punchItems,
      },
      {
        scope,
        item: {
          id: photoItemId,
          projectId: TEST_PROJECT_ID,
          punchItemId: TEST_PUNCH_ID,
          kind: 'verification',
          caption: 'Repaired and verified',
          filename: 'verified.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
          uri: null,
          sha256,
          ambiguousUpload: true,
          syncStatus: 'pending',
          attempts: 1,
          serverAttempts: 1,
          nextRetryAt: null,
          retryable: true,
          lastErrorCode: 'NETWORK_ERROR',
          lastErrorMessage: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        memoryBytes: PNG_BYTES,
      },
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.reconciledDuplicate).toBe(true);
      expect(outcome.photo.id).toBe(TEST_PHOTO_ID);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(computePunchSyncBackoffMs(1)).toBe(5_000);
    expect(computePunchSyncBackoffMs(2, 12)).toBe(12_000);
    expect(isQueuedPunchPhotoAutoRetryEligible({ syncStatus: 'pending', retryable: true })).toBe(
      true,
    );
  });

  it('fetches authenticated photo previews with Bearer + org headers (zero URL tokens) and evicts LRU entries', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JPEG_BYTES, {
        status: 200,
        headers: {
          'content-type': 'image/jpeg',
          'content-length': String(JPEG_BYTES.byteLength),
        },
      }),
    );

    const preview = await fetchProjectPunchPhotoPreviewOnServer(
      {
        serverUrl: 'https://app.ludy.vn',
        orgSlug: 'cong-ty-a',
        photoId: TEST_PHOTO_ID,
      },
      {
        fetchFn: fetchMock as unknown as typeof fetch,
        getAccessToken: async () => 'token-preview',
      },
    );

    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.value.mimeType).toBe('image/jpeg');
      expect(preview.value.dataUri.startsWith('data:image/jpeg;base64,')).toBe(true);
    }
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://app.ludy.vn/api/projects/punch-items/photos/${TEST_PHOTO_ID}`);
    expect(url).not.toContain('token');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer token-preview');
    expect((init.headers as Record<string, string>)['x-ludy-org']).toBe('cong-ty-a');

    // Rejects mismatched magic bytes in preview response
    const spoofedFetch = vi.fn().mockResolvedValue(
      new Response(SVG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      }),
    );
    const spoofedRes = await fetchProjectPunchPhotoPreviewOnServer(
      {
        serverUrl: 'https://app.ludy.vn',
        orgSlug: 'cong-ty-a',
        photoId: TEST_PHOTO_ID,
      },
      {
        fetchFn: spoofedFetch as unknown as typeof fetch,
        getAccessToken: async () => 'token-preview',
      },
    );
    expect(spoofedRes.ok).toBe(false);
    if (!spoofedRes.ok) {
      expect(spoofedRes.code).toBe('UNSUPPORTED_FILE_TYPE');
    }

    // LRU eviction preserves keepIds
    const cache: Record<string, PunchPhotoPreviewCacheEntry> = {};
    for (let i = 0; i < MAX_PUNCH_PHOTO_PREVIEW_CACHE + 3; i += 1) {
      cache[`photo-${i}`] = { status: 'loaded', dataUri: 'data:image/jpeg;base64,AA==', touchedAt: i + 1 };
    }
    const evicted = evictPunchPhotoPreviewsOverBudget(cache, new Set(['photo-0']), MAX_PUNCH_PHOTO_PREVIEW_CACHE);
    expect(Object.keys(evicted)).toHaveLength(MAX_PUNCH_PHOTO_PREVIEW_CACHE);
    expect(evicted['photo-0']).toBeDefined();
    expect(evicted['photo-1']).toBeUndefined();
  });

  it('watches pending count and wipes queue on sign-out, org switch, user switch, and wipeLocalMobileData', async () => {
    const kv = makeMemoryKv();
    const crypto = fakeCrypto(31);
    const scope = makeScope();
    const queue = createTeamworkPunchHandoverQueue(kv);

    let observedCount = -1;
    const stopWatch = watchPunchHandoverQueuePendingCount(queue, scope, (c) => {
      observedCount = c;
    });

    await queue.enqueueDraft(
      scope,
      { projectId: TEST_PROJECT_ID, projectName: 'Tower A', title: 'Loose socket', severity: 'minor' },
      { crypto },
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(observedCount).toBe(1);

    let sessionState: SessionState = {
      status: 'active',
      serverUrl: scope.serverUrl,
      orgSlug: scope.orgSlug,
    };
    let boundUser: string | null = scope.userId;
    const listeners = new Set<() => void>();
    const sessionSource: PunchHandoverSessionSource = {
      state: () => sessionState,
      boundUserId: () => boundUser,
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
    const onClear = vi.fn();
    const unbind = bindPunchHandoverQueueSessionWipe(sessionSource, queue, onClear);

    // Org switch triggers wipe
    sessionState = { ...sessionState, orgSlug: 'cong-ty-b' };
    for (const l of listeners) l();
    await new Promise((r) => setTimeout(r, 10));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect((await queue.load(scope)).drafts).toHaveLength(0);

    // Re-enqueue and verify sign-out triggers wipe
    await queue.enqueueDraft(
      scope,
      { projectId: TEST_PROJECT_ID, projectName: 'Tower A', title: 'Door closer', severity: 'minor' },
      { crypto },
    );
    sessionState = { status: 'signed-out', notice: null };
    boundUser = null;
    for (const l of listeners) l();
    await new Promise((r) => setTimeout(r, 10));
    expect(onClear).toHaveBeenCalledTimes(2);
    expect((await queue.load(scope)).drafts).toHaveLength(0);

    stopWatch();
    unbind();

    // Verify wipeLocalMobileData invokes clearTeamworkPunchHandoverQueue
    const clearPunch = vi.fn(async () => undefined);
    await wipeLocalMobileData({
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearDeploymentAi: vi.fn(),
      clearTeamworkPunchHandoverQueue: clearPunch,
    });
    expect(clearPunch).toHaveBeenCalledTimes(1);
  });

  it('keeps queued drafts and photos pending & retryable when flush pauses on MFA or auth error', async () => {
    const kv = makeMemoryKv();
    const crypto = fakeCrypto(37);
    const scope = makeScope();
    const queue = createTeamworkPunchHandoverQueue(kv);

    await queue.enqueueDraft(
      scope,
      { projectId: TEST_PROJECT_ID, projectName: 'Tower A', title: 'Switch panel label', severity: 'minor' },
      { crypto },
    );
    const client = makeMockClient();
    vi.mocked(client.projects.punchItems.create).mockRejectedValue(
      makeKernelError('MFA_REQUIRED', 403),
    );

    const mfaRes = await flushPunchHandoverQueue({
      queue,
      scope,
      projectId: TEST_PROJECT_ID,
      client,
    });
    expect(mfaRes.stoppedReason).toBe('mfa');
    expect(mfaRes.state.drafts[0]?.syncStatus).toBe('pending');
    expect(mfaRes.state.drafts[0]?.retryable).toBe(true);
    expect(mfaRes.state.drafts[0]?.serverAttempts).toBe(0);

    // Committing a synced draft fails gracefully on storage write error without counting as synced
    const failingSetKv = makeMemoryKv();
    const failQueue = createTeamworkPunchHandoverQueue(failingSetKv);
    await failQueue.enqueueDraft(
      scope,
      { projectId: TEST_PROJECT_ID, projectName: 'Tower A', title: 'Storage fail test 1', severity: 'minor' },
      { crypto },
    );
    await failQueue.enqueueDraft(
      scope,
      { projectId: TEST_PROJECT_ID, projectName: 'Tower A', title: 'Storage fail test 2', severity: 'minor' },
      { crypto },
    );
    const client2 = makeMockClient();
    const origSet = failingSetKv.set;
    let failWrites = false;
    failingSetKv.set = async (k, v) => {
      if (failWrites) throw new Error('Keychain write full');
      return origSet(k, v);
    };
    vi.mocked(client2.projects.punchItems.create).mockImplementation(async () => {
      failWrites = true;
      return { item: makePunchItem({ title: 'Storage fail test 1' }), summary: makeSummary() };
    });
    let notifiedOnRelease = 0;
    const unsubFail = failQueue.subscribe(() => {
      notifiedOnRelease += 1;
    });
    const storageRes = await flushPunchHandoverQueue({
      queue: failQueue,
      scope,
      projectId: TEST_PROJECT_ID,
      client: client2,
    });
    unsubFail();
    expect(storageRes.stoppedReason).toBe('storage_error');
    expect(storageRes.syncedDraftCount).toBe(0);
    expect(notifiedOnRelease).toBeGreaterThan(0);

    // Unmounting sheet mid-flush while session scope remains active still commits cleanly
    const kvUnmount = makeMemoryKv();
    const unmountQueue = createTeamworkPunchHandoverQueue(kvUnmount);
    await unmountQueue.enqueueDraft(
      scope,
      { projectId: TEST_PROJECT_ID, projectName: 'Tower A', title: 'Unmount mid-flush snag', severity: 'minor' },
      { crypto },
    );
    const client3 = makeMockClient();
    let sheetMounted = true;
    const sessionActive = true;
    vi.mocked(client3.projects.punchItems.create).mockImplementation(async () => {
      sheetMounted = false;
      return { item: makePunchItem({ title: 'Unmount mid-flush snag' }), summary: makeSummary() };
    });
    const unmountRes = await flushPunchHandoverQueue({
      queue: unmountQueue,
      scope,
      projectId: TEST_PROJECT_ID,
      client: client3,
      isScopeStillActive: () => sessionActive,
    });
    expect(sheetMounted).toBe(false);
    expect(unmountRes.stoppedReason).toBe('done');
    expect(unmountRes.syncedDraftCount).toBe(1);
    expect((await unmountQueue.load(scope)).drafts).toHaveLength(0);
  });

  it('enforces a single combined photo budget across drafts and direct photos and handles network loss during photo flush without burning serverAttempts', async () => {
    const kv = makeMemoryKv();
    const crypto = fakeCrypto(53);
    const scope = makeScope();
    const queue = createTeamworkPunchHandoverQueue(kv);
    const jpegSha = await computeBytesSha256Hex(crypto, JPEG_BYTES);

    // Enqueue 5 drafts with 6 photos each = 30 photos (exact combined budget)
    for (let i = 0; i < 5; i += 1) {
      const photos = Array.from({ length: 6 }, (_, j) => ({
        kind: 'before' as const,
        caption: `Draft ${i} photo ${j}`,
        asset: {
          uri: `file:///var/mobile/d${i}-p${j}.jpg`,
          bytes: JPEG_BYTES,
          filename: `d${i}-p${j}.jpg`,
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
        sha256: jpegSha,
      }));
      const res = await queue.enqueueDraft(
        scope,
        {
          projectId: TEST_PROJECT_ID,
          projectName: 'Tower A',
          title: `Offline snag ${i}`,
          severity: 'minor',
          queuedPhotos: photos,
        },
        { crypto },
      );
      expect(res.ok).toBe(true);
    }

    // 31st photo via either enqueueDraft or enqueuePhoto must return queue_full
    const overflowDraft = await queue.enqueueDraft(
      scope,
      {
        projectId: TEST_PROJECT_ID,
        projectName: 'Tower A',
        title: 'Overflow snag',
        severity: 'minor',
        queuedPhotos: [
          {
            kind: 'before',
            asset: {
              uri: 'file:///var/mobile/overflow.jpg',
              bytes: JPEG_BYTES,
              filename: 'overflow.jpg',
              mimeType: 'image/jpeg',
              sizeBytes: JPEG_BYTES.byteLength,
            },
            sha256: jpegSha,
          },
        ],
      },
      { crypto },
    );
    expect(overflowDraft).toEqual({ ok: false, reason: 'queue_full' });

    const overflowPhoto = await queue.enqueuePhoto(
      scope,
      {
        projectId: TEST_PROJECT_ID,
        punchItemId: TEST_PUNCH_ID,
        kind: 'after',
        asset: {
          uri: 'file:///var/mobile/overflow-direct.jpg',
          bytes: JPEG_BYTES,
          filename: 'overflow-direct.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
        sha256: jpegSha,
      },
      { crypto },
    );
    expect(overflowPhoto).toEqual({ ok: false, reason: 'queue_full' });

    // Network drop during Phase 2 photo upload must stop with 'offline' and keep serverAttempts === 0
    const kv2 = makeMemoryKv();
    const queue2 = createTeamworkPunchHandoverQueue(kv2);
    const enq = await queue2.enqueuePhoto(
      scope,
      {
        projectId: TEST_PROJECT_ID,
        punchItemId: TEST_PUNCH_ID,
        kind: 'verification',
        asset: {
          uri: 'file:///var/mobile/net-drop.jpg',
          bytes: JPEG_BYTES,
          filename: 'net-drop.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
        sha256: jpegSha,
      },
      { crypto },
    );
    expect(enq.ok).toBe(true);

    const client = makeMockClient();
    const droppingFetch = vi.fn().mockRejectedValue(new TypeError('Network request failed'));
    const netDropRes = await flushPunchHandoverQueue({
      queue: queue2,
      scope,
      projectId: TEST_PROJECT_ID,
      client,
      getAccessToken: async () => 'token-123',
      blobPort: makeBlobPort({ 'file:///var/mobile/net-drop.jpg': JPEG_BYTES }),
      crypto,
      fetchFn: droppingFetch as unknown as typeof fetch,
      now: () => 1_700_000_000_000,
    });
    expect(netDropRes.stoppedReason).toBe('offline');
    expect(netDropRes.state.photos).toHaveLength(1);
    expect(netDropRes.state.photos[0]?.syncStatus).toBe('pending');
    expect(netDropRes.state.photos[0]?.retryable).toBe(true);
    expect(netDropRes.state.photos[0]?.serverAttempts).toBe(0);
    expect(netDropRes.state.photos[0]?.ambiguousUpload).toBe(true);

    // Network error -> queue full -> resubmit preserves the exact same idempotencyKey
    sharedPunchHandoverIdempotencyStore.clearAll();
    const retrySlot = 'punch:create';
    const retrySig = 'PL-RETRY|Broken lock|major';
    const key1 = sharedPunchHandoverIdempotencyStore.getOrCreate('s1', retrySlot, retrySig, crypto);
    expect(shouldRetainPunchIdempotencyKeyAfterError('offline', 'NETWORK')).toBe(true);
    // Simulate failed offline fallback enqueue (queue full): key must NOT be cleared
    const key2 = sharedPunchHandoverIdempotencyStore.getOrCreate('s1', retrySlot, retrySig, crypto);
    expect(key2).toBe(key1);
    sharedPunchHandoverIdempotencyStore.clearAll();
  });
});

describe('punch-handover-model RPC wrappers, fencing, locks, and label mappings', () => {
  it('invokes all punch, handover, advisor, applyProposal, and picker RPC wrappers cleanly', async () => {
    const client = makeMockClient();
    const crypto = fakeCrypto(41);
    const item = makePunchItem();
    const photo = makePunchPhoto();
    const summary = makeSummary();
    const handover = makeHandover();
    const advisor = makeAdvisorResult();
    const proposal = makeProposal();

    vi.mocked(client.projects.punchItems.list).mockResolvedValue({
      projectId: TEST_PROJECT_ID,
      items: [item],
      summary,
      canManage: true,
    });
    vi.mocked(client.projects.punchItems.get).mockResolvedValue({
      item,
      photos: [photo],
      canEdit: true,
      canManage: true,
    });
    vi.mocked(client.projects.punchItems.summary).mockResolvedValue({
      summary,
      canManage: true,
    });
    vi.mocked(client.projects.punchItems.create).mockResolvedValue({ item, summary });
    vi.mocked(client.projects.punchItems.update).mockResolvedValue({ item, summary });
    vi.mocked(client.projects.punchItems.transition).mockResolvedValue({
      item: { ...item, status: 'in_progress' },
      summary,
    });
    vi.mocked(client.projects.punchItems.delete).mockResolvedValue({
      projectId: TEST_PROJECT_ID,
      punchItemId: item.id,
      deleted: true,
      storageKeys: [],
      summary,
    });
    vi.mocked(client.projects.punchItems.deletePhoto).mockResolvedValue({
      projectId: TEST_PROJECT_ID,
      punchItemId: item.id,
      photoId: photo.id,
      deleted: true,
      storageKey: photo.storageKey,
    });
    vi.mocked(client.projects.handovers.list).mockResolvedValue({
      projectId: TEST_PROJECT_ID,
      items: [handover],
      punchSummary: summary,
      canManage: true,
    });
    vi.mocked(client.projects.handovers.get).mockResolvedValue({
      handover,
      punchSummary: summary,
      canManage: true,
    });
    vi.mocked(client.projects.handovers.create).mockResolvedValue({
      handover,
      punchSummary: summary,
    });
    vi.mocked(client.projects.handovers.update).mockResolvedValue({
      handover,
      punchSummary: summary,
    });
    vi.mocked(client.projects.handovers.markReady).mockResolvedValue({
      handover: { ...handover, status: 'ready' },
      punchSummary: summary,
    });
    vi.mocked(client.projects.handovers.sign).mockResolvedValue({
      handover: { ...handover, status: 'signed' },
      punchSummary: summary,
    });
    vi.mocked(client.projects.handovers.void).mockResolvedValue({
      handover: { ...handover, status: 'voided' },
      punchSummary: summary,
    });
    vi.mocked(client.projects.handovers.delete).mockResolvedValue({
      projectId: TEST_PROJECT_ID,
      handoverId: handover.id,
      deleted: true,
    });
    vi.mocked(client.projects.punchHandover.advisor).mockResolvedValue(advisor);
    vi.mocked(client.projects.punchHandover.applyProposal).mockResolvedValue({
      taskId: '88888888-8888-4888-8888-888888888888',
      createdPunchItemId: null,
      createdPunchItemCode: null,
      punchItemId: proposal.punchItemId,
      handoverId: proposal.handoverId,
      kind: proposal.kind,
      tainted: true,
    });
    vi.mocked(client.projects.board!).mockResolvedValue({
      project: {
        id: TEST_PROJECT_ID,
        name: 'Tower A',
        description: '',
        status: 'active',
        currency: 'VND',
        startDate: null,
        targetEndDate: null,
        canWrite: true,
        canManage: true,
        createdAt: '2026-05-01T00:00:00.000Z',
        updatedAt: '2026-05-01T00:00:00.000Z',
      },
      columns: [],
      tasks: [{ id: 'task-1', title: 'Tile rework', status: 'todo' }],
      members: [{ userId: TEST_USER_ID, displayName: 'Nguyen Van A', email: 'a@example.com' }],
    } as never);
    vi.mocked(client.projects.subcontracts!.list).mockResolvedValue({
      items: [{ id: 'sub-1', code: 'SC-01', title: 'Tiling Package' }],
    } as never);

    expect(
      (await listProjectPunchItemsOnServer({ client, projectId: TEST_PROJECT_ID, isOffline: true })).ok,
    ).toBe(false);
    expect((await listProjectPunchItemsOnServer({ client, projectId: TEST_PROJECT_ID })).ok).toBe(true);
    expect(
      (await getProjectPunchItemOnServer({ client, projectId: TEST_PROJECT_ID, punchItemId: item.id })).ok,
    ).toBe(true);
    expect(
      (await getProjectPunchListSummaryOnServer({ client, projectId: TEST_PROJECT_ID })).ok,
    ).toBe(true);
    expect(
      (
        await createProjectPunchItemOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          title: item.title,
          severity: 'critical',
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await updateProjectPunchItemOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          punchItemId: item.id,
          expectedUpdatedAt: item.updatedAt,
          title: 'Updated title',
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await transitionProjectPunchItemOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          punchItemId: item.id,
          expectedUpdatedAt: item.updatedAt,
          status: 'in_progress',
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await deleteProjectPunchItemOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          punchItemId: item.id,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await deleteProjectPunchPhotoOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          punchItemId: item.id,
          photoId: photo.id,
        })
      ).ok,
    ).toBe(true);

    expect((await listProjectHandoversOnServer({ client, projectId: TEST_PROJECT_ID })).ok).toBe(true);
    expect(
      (await getProjectHandoverOnServer({ client, projectId: TEST_PROJECT_ID, handoverId: handover.id })).ok,
    ).toBe(true);
    expect(
      (
        await createProjectHandoverOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          title: handover.title,
          handoverDate: handover.handoverDate,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await updateProjectHandoverOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          handoverId: handover.id,
          expectedUpdatedAt: handover.updatedAt,
          portalVisible: true,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await markProjectHandoverReadyOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          handoverId: handover.id,
          expectedUpdatedAt: handover.updatedAt,
          acknowledgeOpenCritical: true,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await signProjectHandoverOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          handoverId: handover.id,
          expectedUpdatedAt: handover.updatedAt,
          signedByClientName: 'Tran Client',
          acknowledgeOpenCritical: true,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await voidProjectHandoverOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          handoverId: handover.id,
          expectedUpdatedAt: handover.updatedAt,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await deleteProjectHandoverOnServer({
          client,
          crypto,
          projectId: TEST_PROJECT_ID,
          handoverId: handover.id,
        })
      ).ok,
    ).toBe(true);

    const advisorRes = await runProjectPunchHandoverAdvisorOnServer({
      client,
      projectId: TEST_PROJECT_ID,
      punchItemId: item.id,
      locale: 'vi',
    });
    expect(advisorRes.ok).toBe(true);
    if (advisorRes.ok) {
      expect(advisorRes.value.tainted).toBe(true);
      expect(advisorRes.value.humanApprovalRequired).toBe(true);
    }

    const applyRes = await applyProjectPunchHandoverProposalOnServer({
      client,
      crypto,
      projectId: TEST_PROJECT_ID,
      proposal,
      idempotencyKey: 'idem-prop-1',
    });
    expect(applyRes.ok).toBe(true);
    expect(client.projects.punchHandover.applyProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: TEST_PROJECT_ID,
        punchItemId: proposal.punchItemId,
        kind: proposal.kind,
        title: proposal.title,
        severity: proposal.severity,
        priority: proposal.priority,
        location: proposal.location,
        description: proposal.description,
        idempotencyKey: 'idem-prop-1',
      }),
    );

    const pickers = await loadPunchPickersOnServer({
      client,
      projectId: TEST_PROJECT_ID,
      canManage: true,
    });
    expect(pickers.members).toHaveLength(1);
    expect(pickers.tasks).toHaveLength(1);
    expect(pickers.subcontracts).toHaveLength(1);

    // Stable proposal signature + idempotency key reuse
    const sig1 = buildPunchHandoverProposalSignature(proposal);
    const sig2 = buildPunchHandoverProposalSignature({ ...proposal });
    expect(sig1).toBe(sig2);
    const k1 = sharedPunchHandoverIdempotencyStore.getOrCreate('s1', 'p1', sig1, crypto);
    const k2 = sharedPunchHandoverIdempotencyStore.getOrCreate('s1', 'p1', sig2, crypto);
    expect(k1).toBe(k2);
    sharedPunchHandoverIdempotencyStore.clearAll();
  });

  it('fences stale async responses and serializes single-flight actions', async () => {
    const fence = createPunchHandoverRequestFence();
    const t1 = fence.next('scope-1', TEST_PROJECT_ID);
    const t2 = fence.next('scope-1', TEST_PROJECT_ID);
    expect(fence.isCurrent(t1)).toBe(false);
    expect(fence.isCurrent(t2)).toBe(true);
    fence.invalidate();
    expect(fence.isCurrent(t2)).toBe(false);

    const lock = createPunchHandoverActionLock();
    let active = 0;
    let peak = 0;
    const run = async () => {
      if (!lock.tryAcquire('handover:sign:1')) return 'blocked';
      try {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        return 'ran';
      } finally {
        active -= 1;
        lock.release('handover:sign:1');
      }
    };
    const [r1, r2] = await Promise.all([run(), run()]);
    expect(peak).toBe(1);
    expect([r1, r2].sort()).toEqual(['blocked', 'ran']);
  });

  it('maps every status, severity, photo kind, handover status, verdict, aiState, and flag code to valid VI/EN keys', () => {
    for (const s of ['open', 'in_progress', 'ready_for_verify', 'verified', 'waived'] as const) {
      const key = punchStatusLabelKey(s);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(punchStatusTone(s)).toBeTruthy();
    }
    for (const sev of ['critical', 'major', 'minor'] as const) {
      const key = punchSeverityLabelKey(sev);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(punchSeverityTone(sev)).toBeTruthy();
    }
    for (const kind of ['before', 'after', 'verification'] as const) {
      const key = punchPhotoKindLabelKey(kind);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(punchPhotoKindTone(kind)).toBeTruthy();
    }
    for (const hs of ['draft', 'ready', 'signed', 'voided'] as const) {
      const key = handoverStatusLabelKey(hs);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(handoverStatusTone(hs)).toBeTruthy();
    }
    for (const v of ['ready', 'caution', 'blocked'] as const) {
      const key = punchAdvisorVerdictLabelKey(v);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(punchAdvisorVerdictTone(v)).toBeTruthy();
    }
    expect(punchAdvisorAiStateLabelKey('used')).toBeNull();
    for (const state of [
      'off',
      'paused',
      'forbidden',
      'budget',
      'busy',
      'refused',
      'unavailable',
    ] as const) {
      const key = punchAdvisorAiStateLabelKey(state);
      expect(key).not.toBeNull();
      if (key) {
        expect(MESSAGES.vi[key]).toBeTruthy();
        expect(MESSAGES.en[key]).toBeTruthy();
      }
    }
    for (const sev of ['critical', 'warn', 'info'] as const) {
      expect(MESSAGES.vi[punchAdvisorSeverityLabelKey(sev)]).toBeTruthy();
      expect(punchAdvisorSeverityTone(sev)).toBeTruthy();
    }
    for (const p of ['high', 'medium', 'low'] as const) {
      expect(MESSAGES.vi[punchAdvisorPriorityLabelKey(p)]).toBeTruthy();
      expect(punchAdvisorPriorityTone(p)).toBeTruthy();
    }
    for (const k of ['create_remediation_task', 'add_punch_item_draft'] as const) {
      expect(MESSAGES.vi[punchAdvisorProposalKindLabelKey(k)]).toBeTruthy();
    }
    const allFlags: readonly PunchHandoverAdvisorFlagCode[] = [
      'NO_PUNCH_OR_HANDOVERS',
      'READY_FOR_SIGN_OFF',
      'OPEN_CRITICAL_SNAGS',
      'MISSING_VERIFICATION_PHOTO',
      'OVERDUE_PUNCH_ITEMS',
      'UNASSIGNED_OPEN_SNAG',
      'READY_FOR_VERIFY_BACKLOG',
      'UNSIGNED_READY_HANDOVER',
      'HANDOVER_READY_WITH_OPEN_CRITICAL',
      'HANDOVER_MISSING_CLIENT_DETAILS',
      'STALE_READY_HANDOVER',
      'NO_HANDOVER_DRAFT',
    ];
    for (const flag of allFlags) {
      const key = punchAdvisorFlagLabelKey(flag);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
      expect(punchAdvisorFlagTone(flag)).toBeTruthy();
    }
  });
});

describe('click-only @Vy compliance, proposal preview, no post-delete get, privacy wipe, and VI/EN parity', () => {
  it('verifies PunchHandoverAdvisorCard is strictly click-only, previews full proposal details, and has zero coworker chat UI', () => {
    const advisorSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/PunchHandoverAdvisorCard.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectPunchHandoverSheet.tsx'),
      'utf8',
    );

    const useEffectBlocks: string[] = [];
    for (const match of advisorSrc.matchAll(/\buseEffect\s*\(/g)) {
      const start = match.index ?? 0;
      let depth = 0;
      let end = start;
      for (let i = start; i < advisorSrc.length; i += 1) {
        const ch = advisorSrc[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      useEffectBlocks.push(advisorSrc.slice(start, end));
    }
    expect(useEffectBlocks.length).toBeGreaterThan(0);
    for (const block of useEffectBlocks) {
      expect(block).not.toContain('runProjectPunchHandoverAdvisorOnServer');
      expect(block).not.toContain('handleRunAdvisor');
    }
    expect(advisorSrc.match(/runProjectPunchHandoverAdvisorOnServer\s*\(/g)).toHaveLength(1);
    expect(sheetSrc).not.toContain('runProjectPunchHandoverAdvisorOnServer');
    expect(advisorSrc).toContain('sharePort.copyText(');

    // Full persisted proposal fields previewed inline and in confirmation dialog before applyProposal
    expect(advisorSrc).toContain('proposalFieldTitle');
    expect(advisorSrc).toContain('proposalFieldSeverity');
    expect(advisorSrc).toContain('proposalFieldPriority');
    expect(advisorSrc).toContain('proposalFieldLocation');
    expect(advisorSrc).toContain('proposalFieldDescription');
    expect(advisorSrc).toContain('applyConfirmBody');
    expect(advisorSrc).toContain('Alert.alert(');

    // Zero "Hoi <coworker>" buttons or coworker chat drawers/switchers
    for (const src of [advisorSrc, sheetSrc]) {
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty|Vy)/i);
      expect(src).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src).not.toMatch(/coworkerChat|chatDrawer|chatSwitcher/i);
    }
  });

  it('verifies punch & handover delete handlers never refetch deleted items on success', () => {
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectPunchHandoverSheet.tsx'),
      'utf8',
    );
    const punchDelMatch = /const executeDeletePunchItem = async[\s\S]*?\n  \};/.exec(sheetSrc);
    expect(punchDelMatch).not.toBeNull();
    if (punchDelMatch) {
      const body = punchDelMatch[0];
      expect(body).not.toContain('getProjectPunchItemOnServer');
      expect(body).toContain('removeDeletedPunchItemFromList');
      const afterRemove = body.split('removeDeletedPunchItemFromList')[1] ?? '';
      expect(afterRemove).not.toContain('loadPunchDetail');
    }

    const hoDelMatch = /const executeDeleteHandover = async[\s\S]*?\n  \};/.exec(sheetSrc);
    expect(hoDelMatch).not.toBeNull();
    if (hoDelMatch) {
      const body = hoDelMatch[0];
      expect(body).not.toContain('getProjectHandoverOnServer');
      expect(body).toContain('removeDeletedHandoverFromList');
      const afterRemove = body.split('removeDeletedHandoverFromList')[1] ?? '';
      expect(afterRemove).not.toContain('loadHandoverDetail');
    }

    // Deleting a photo refreshes the parent punch item detail so bumped updatedAt prevents stale transition
    const photoDelMatch = /const executeDeletePhoto = async[\s\S]*?\n  \};/.exec(sheetSrc);
    expect(photoDelMatch).not.toBeNull();
    if (photoDelMatch) {
      expect(photoDelMatch[0]).toContain('void loadPunchDetail(photo.punchItemId)');
    }

    // Online punch:create retains idempotencyKey until enqueueLocalDraft succeeds
    expect(sheetSrc).toContain('const saved = await enqueueLocalDraft(');
    expect(sheetSrc).toContain('if (saved) {\n            idempotencyStore.clear(idemScopeKey, slotKey);');
    // Sheet runs its own nextRetryAt backoff timer while open, paused on MFA/auth, and uses session-only guard for flush
    expect(sheetSrc).toContain('const due = d.nextRetryAt ?? nowMs;');
    expect(sheetSrc).toContain('queueAutoPaused');
    expect(sheetSrc).toContain('isScopeStillActive: () => isScopeStillActiveRef.current?.() ?? true');
    expect(sheetSrc).toContain('editingQueuedDraftId,');
  });

  it('wipes teamworkPunchHandoverQueue and sharedPunchHandoverIdempotencyStore across runtime, App, and AccountPrivacyScreen', () => {
    const runtimeSrc = readFileSync(join(SRC_ROOT, 'runtime.ts'), 'utf8');
    const appSrc = readFileSync(join(SRC_ROOT, 'App.tsx'), 'utf8');
    const accountSrc = readFileSync(
      join(SRC_ROOT, 'screens/account/AccountPrivacyScreen.tsx'),
      'utf8',
    );
    const accountModelSrc = readFileSync(join(SRC_ROOT, 'screens/account/model.ts'), 'utf8');

    expect(runtimeSrc).toContain('teamworkPunchHandoverQueue');
    expect(runtimeSrc).toContain('bindPunchHandoverQueueSessionWipe');
    expect(runtimeSrc).toContain('sharedPunchHandoverIdempotencyStore.clearAll()');

    expect(accountModelSrc).toContain('clearTeamworkPunchHandoverQueue');
    expect(appSrc).toContain('teamworkPunchHandoverQueue.clear()');
    expect(appSrc).toContain('clearTeamworkPunchHandoverQueue');
    expect(accountSrc).toContain('clearTeamworkPunchHandoverQueue');
    expect(accountSrc).toContain('teamworkPunchHandoverQueue.clear()');
    expect(accountSrc).toContain('watchPunchHandoverQueuePendingCount');
    expect(accountSrc).toContain('teamwork.punchHandover.queue.disconnectWarning');
  });

  it('wires workspace background flush, ProjectsPulseView entry points, and ProjectPunchHandoverSheet', () => {
    const pulseSrc = readFileSync(join(SRC_ROOT, 'screens/teamwork/ProjectsPulseView.tsx'), 'utf8');
    const screenSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectPunchHandoverSheet.tsx'),
      'utf8',
    );

    expect(pulseSrc).toContain('onOpenPunchHandover');
    expect(pulseSrc).toContain('teamwork.punchHandover.trigger');
    expect(screenSrc).toContain('teamworkPunchHandoverQueue.load(');
    expect(screenSrc).toContain('teamworkPunchHandoverQueue.subscribe(');
    expect(screenSrc).toContain('flushPunchHandoverQueue({');
    expect(screenSrc).toContain('runPunchHandoverQueueFlush');
    expect(screenSrc).toContain('punchHandoverAuthPausedRef');
    expect(screenSrc).toContain('<ProjectPunchHandoverSheet');
    expect(sheetSrc).toContain('punchQueue.subscribe(');
    expect(sheetSrc).toContain('<PunchHandoverAdvisorCard');
  });

  it('enforces mobile hygiene (SPDX, zero console.*, zero hardcoded UUIDs, zero em/en dashes)', () => {
    const files = [
      'screens/teamwork/i18n-punch-handover.ts',
      'screens/teamwork/punch-handover-model.ts',
      'screens/teamwork/PunchHandoverAdvisorCard.tsx',
      'screens/teamwork/ProjectPunchHandoverSheet.tsx',
    ];
    const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

    for (const rel of files) {
      const src = readFileSync(join(SRC_ROOT, rel), 'utf8');
      const firstFive = src.split('\n').slice(0, 5).join('\n');
      expect(firstFive).toContain('SPDX-License-Identifier: AGPL-3.0-only');
      expect(src).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\s*\(/);
      expect(src).not.toMatch(uuidRegex);
      expect(src).not.toMatch(/[—–]/);
    }
  });

  it('maintains 1:1 VI/EN key and placeholder parity with zero em/en dashes', () => {
    const viKeys = Object.keys(PUNCH_HANDOVER_MESSAGES_VI).sort();
    const enKeys = Object.keys(PUNCH_HANDOVER_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);

    const placeholderRegex = /\{([a-zA-Z0-9_]+)\}/g;
    for (const key of viKeys) {
      const k = key as keyof typeof PUNCH_HANDOVER_MESSAGES_VI;
      const viText = PUNCH_HANDOVER_MESSAGES_VI[k];
      const enText = PUNCH_HANDOVER_MESSAGES_EN[k];
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(viText).not.toMatch(/[—–]/);
      expect(enText).not.toMatch(/[—–]/);

      const viVars = Array.from(viText.matchAll(placeholderRegex), (m) => m[1]).sort();
      const enVars = Array.from(enText.matchAll(placeholderRegex), (m) => m[1]).sort();
      expect(viVars).toEqual(enVars);
      expect(MESSAGES.vi[k]).toBe(viText);
      expect(MESSAGES.en[k]).toBe(enText);
    }
  });
});
