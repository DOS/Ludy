// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 39A Slice 1 (#12299): Mobile Visual Deliverable Proofing, Revision Preview,
// Pinned Markup (4-decimal percentage math), Strict 4-MIME & <= 25 MiB Upload Validation,
// Header-Only Auth Fetch (zero query tokens), Scoped Keychain Cache & Org-Switch Wipe,
// Click-Only @Vy Proof Feedback Advisor with Human Confirmation & Staleness Fences,
// and VI/EN i18n/Vy-only/wiring invariants.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { MESSAGES } from '../src/i18n.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { PROOFS_MESSAGES_EN, PROOFS_MESSAGES_VI } from '../src/screens/teamwork/i18n-proofs.ts';
import {
  MAX_CACHED_DETAILS_PER_PROJECT,
  MAX_CACHED_PINS_PER_PROOF,
  MAX_CACHED_PROOFS_PER_PROJECT,
  MAX_CACHED_PROOFS_PROJECTS,
  MAX_CACHED_REVISIONS_PER_PROOF,
  MAX_PROOFS_CACHE_CHUNK_BYTES,
  bindProofsCacheSessionWipe,
  createTeamworkProofsCache,
  type CachedProjectProofsSnapshot,
  type CachedProofDetailSnapshot,
  type CachedProofItem,
  type CachedProofPinItem,
  type CachedProofRevisionItem,
} from '../src/screens/teamwork/proofs-cache.ts';
import {
  MAX_PROOF_REVISION_BYTES,
  PROOF_ALLOWED_MIMES,
  PROOF_LIST_LIMIT,
  PROOF_PERCENT_COORD_RE,
  PROOF_STATUS_FILTERS,
  adviseProjectProofOnServer,
  applyProjectProofProposalOnServer,
  archiveProjectProofOnServer,
  buildProjectProofWebUrl,
  buildProofAdvisorRunSig,
  buildProofUpdatePatch,
  buildProposalIdempotencyActionKey,
  canCreateProofPin,
  canDecideProof,
  canUploadProofRevision,
  clampPercentToDecimalString,
  classifyProofFatalAction,
  classifyProofsError,
  computeContainedImageRect,
  createProofAdvisorRequestFence,
  createProjectProofOnServer,
  createProjectProofPinOnServer,
  createProofsActionLock,
  createScopedProofsIdempotencyStore,
  decideProjectProofOnServer,
  encodeBytesToBase64Chunked,
  fetchProjectProofRevisionPreviewOnServer,
  filterProjectProofs,
  formatBytesShort,
  isAllowedProofMime,
  isEntityLevelProofNotFoundCode,
  isProofAdvisorRunSigCurrent,
  isTargetProofActive,
  linkProjectProofPinTaskOnServer,
  loadProjectProofDetailFromServer,
  loadProjectProofsFromServer,
  normalizeManualPercentCoord,
  percentStringToPositionRatio,
  proofAdvisorChangeKindLabelKey,
  proofAdvisorFlagLabelKey,
  proofAdvisorPriorityLabelKey,
  proofAdvisorPriorityTone,
  proofKindLabelKey,
  proofStatusLabelKey,
  proofStatusTone,
  purgeProofsCacheOnError,
  resolveEligibleProposalPinIds,
  resolveProjectProofPinOnServer,
  selectPinsForRevision,
  shouldPurgeProofsCacheForError,
  shouldReloadProofAfterMutationOutcome,
  shouldRetainProofIdempotencyKeyAfterError,
  sortProofRevisionsNewestFirst,
  tapInContainedRectToPercentCoords,
  tapToProofPercentCoords,
  updateProjectProofOnServer,
  uploadProjectProofRevisionOnServer,
  validateProofRevisionAsset,
  validateProofText,
  type ProofAdvisorApiResult,
  type ProofAdvisorTaskProposal,
  type ProofsClient,
} from '../src/screens/teamwork/proofs-model.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const PROJECT_2_ID = '01950000-0000-7000-8000-000000000502';
const PROOF_1_ID = '01950000-0000-7000-8000-000000000601';
const PROOF_2_ID = '01950000-0000-7000-8000-000000000602';
const REV_1_ID = '01950000-0000-7000-8000-000000000701';
const REV_2_ID = '01950000-0000-7000-8000-000000000702';
const PIN_1_ID = '01950000-0000-7000-8000-000000000801';
const PIN_2_ID = '01950000-0000-7000-8000-000000000802';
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

function makeProof(overrides: Partial<CachedProofItem> = {}): CachedProofItem {
  return {
    id: PROOF_1_ID,
    projectId: PROJECT_1_ID,
    seqNo: 1,
    code: 'PRF-001',
    title: 'Poster khai truong Q1',
    description: 'Kich thuoc A2 in offset',
    deliverableKind: 'design',
    status: 'in_review',
    portalVisible: true,
    currentRevisionNo: 2,
    revisionCount: 2,
    openPinCount: 1,
    totalPinCount: 2,
    latestRevisionId: REV_2_ID,
    latestFilename: 'poster-v2.png',
    latestContentType: 'image/png',
    decision: null,
    decisionRevisionId: null,
    decisionNote: null,
    decidedVia: null,
    decidedByUserId: null,
    decidedByName: null,
    decidedAt: null,
    tainted: true,
    archivedAt: null,
    createdBy: USER_1_ID,
    createdByName: 'Minh',
    createdAt: '2026-12-23T08:00:00.000Z',
    updatedAt: '2026-12-23T09:00:00.000Z',
    ...overrides,
  };
}

function makeRevision(overrides: Partial<CachedProofRevisionItem> = {}): CachedProofRevisionItem {
  return {
    id: REV_1_ID,
    projectId: PROJECT_1_ID,
    proofId: PROOF_1_ID,
    revisionNo: 1,
    filename: 'poster-v1.png',
    contentType: 'image/png',
    sizeBytes: 24576,
    sha256: 'a'.repeat(64),
    pageCount: 1,
    notes: 'Ban dau tien',
    uploadedBy: USER_1_ID,
    uploadedByName: 'Minh',
    createdAt: '2026-12-23T08:05:00.000Z',
    ...overrides,
  };
}

function makePin(overrides: Partial<CachedProofPinItem> = {}): CachedProofPinItem {
  return {
    id: PIN_1_ID,
    projectId: PROJECT_1_ID,
    proofId: PROOF_1_ID,
    revisionId: REV_2_ID,
    pinNo: 1,
    pageNo: 1,
    xPct: '24.5000',
    yPct: '67.1250',
    body: 'Tang co chu tieu de them 2pt',
    authorKind: 'client',
    authorName: 'Khach hang A',
    status: 'open',
    resolvedBy: null,
    resolvedByName: null,
    resolvedAt: null,
    linkedTaskId: null,
    tainted: true,
    createdBy: null,
    createdAt: '2026-12-23T09:00:00.000Z',
    updatedAt: '2026-12-23T09:00:00.000Z',
    ...overrides,
  };
}

function makeProjectSnapshot(
  projectId: string,
  overrides: Partial<CachedProjectProofsSnapshot> = {},
): CachedProjectProofsSnapshot {
  return {
    projectId,
    projectName: `Du an ${projectId.slice(-3)}`,
    savedAt: 1_760_000_000_000,
    canManage: true,
    total: 1,
    summary: {
      total: 1,
      draft: 0,
      inReview: 1,
      changesRequested: 0,
      approved: 0,
      archived: 0,
      portalVisibleCount: 1,
      openPinCount: 1,
    },
    items: [makeProof({ projectId })],
    truncated: false,
    details: [],
    ...overrides,
  };
}

function makeAdvisorResult(overrides: Partial<ProofAdvisorApiResult> = {}): ProofAdvisorApiResult {
  const proposal: ProofAdvisorTaskProposal = {
    id: 'prop-1',
    title: 'Cap nhat bo cuc tieu de va logo',
    description: 'Chinh co chu tieu de + doi logo len goc tren phai',
    changeKind: 'revision_request',
    priority: 'high',
    pinIds: [PIN_1_ID],
    pinNos: [1],
    unlinkedPinIds: [PIN_1_ID],
    pageNos: [1],
    hasTaintedClientPin: true,
    rationale: 'Gop 1 ghim dang mo tu khach hang.',
  };
  return {
    projectId: PROJECT_1_ID,
    projectName: 'Du an Q1',
    proofId: PROOF_1_ID,
    proofCode: 'PRF-001',
    proofTitle: 'Poster khai truong Q1',
    asOfDate: '2026-12-24',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.proof_advisor',
    summary: 'Co 1 nhom gop y can xu ly truoc khi duyet.',
    stats: {
      revisionCount: 2,
      totalPinCount: 2,
      openPinCount: 1,
      resolvedPinCount: 1,
      clientTaintedPinCount: 1,
      unlinkedOpenPinCount: 1,
      linkedTaskCount: 0,
    },
    clusters: [
      {
        id: 'cluster-1',
        title: 'Chinh tieu de',
        summary: 'Khach hang de nghi tang co chu tieu de.',
        changeKind: 'revision_request',
        priority: 'high',
        pageNos: [1],
        pinIds: [PIN_1_ID],
        pinNos: [1],
        openPinCount: 1,
        resolvedPinCount: 0,
        hasTaintedClientPin: true,
      },
    ],
    taskProposals: [proposal],
    clientReplyDraft: 'Chao anh/chi, nhom da ghi nhan gop y va se cap nhat ban v3.',
    verifiedFlagCodes: ['OPEN_PINS_PENDING', 'CLIENT_TAINTED_FEEDBACK', 'UNLINKED_OPEN_PINS'],
    highlights: ['1 ghim mo tu khach hang chua gan cong viec.'],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function makeMockClient(): {
  client: ProofsClient;
  mocks: Record<keyof ProofsClient['projects']['proofs'], ReturnType<typeof vi.fn>>;
} {
  const mocks = {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    pinCreate: vi.fn(),
    pinResolve: vi.fn(),
    pinLinkTask: vi.fn(),
    decide: vi.fn(),
    archive: vi.fn(),
    advise: vi.fn(),
    applyProposal: vi.fn(),
  };
  return {
    client: { projects: { proofs: mocks } } as unknown as ProofsClient,
    mocks,
  };
}

describe('Mobile Visual Proofing: 4-decimal coordinate math (zero @ludy/l10n-vn)', () => {
  it('clamps and formats exact 4-decimal percentage strings matching contract regex', () => {
    expect(clampPercentToDecimalString(0)).toBe('0.0000');
    expect(clampPercentToDecimalString(-12.5)).toBe('0.0000');
    expect(clampPercentToDecimalString(100)).toBe('100.0000');
    expect(clampPercentToDecimalString(145.9)).toBe('100.0000');
    expect(clampPercentToDecimalString(33.33334)).toBe('33.3333');
    expect(clampPercentToDecimalString(33.33336)).toBe('33.3334');
    expect(clampPercentToDecimalString(Number.NaN)).toBeNull();
    expect(clampPercentToDecimalString(Number.POSITIVE_INFINITY)).toBeNull();
    expect(PROOF_PERCENT_COORD_RE.test(clampPercentToDecimalString(50.125) ?? '')).toBe(true);
  });

  it('converts canvas touch points to bounded 4-decimal percentages and rejects invalid layout', () => {
    expect(tapToProofPercentCoords({ x: 100, y: 50 }, { width: 400, height: 200 })).toEqual({
      xPct: '25.0000',
      yPct: '25.0000',
    });
    expect(tapToProofPercentCoords({ x: -10, y: 999 }, { width: 300, height: 200 })).toEqual({
      xPct: '0.0000',
      yPct: '100.0000',
    });
    expect(tapToProofPercentCoords({ x: 1, y: 1 }, { width: 3, height: 3 })).toEqual({
      xPct: '33.3333',
      yPct: '33.3333',
    });
    expect(tapToProofPercentCoords({ x: 10, y: 10 }, { width: 0, height: 200 })).toBeNull();
    expect(tapToProofPercentCoords({ x: 10, y: 10 }, { width: 200, height: -5 })).toBeNull();
    expect(tapToProofPercentCoords({ x: Number.NaN, y: 10 }, { width: 200, height: 200 })).toBeNull();
  });

  it('parses manual coordinate strings via integer/BigInt logic without float drift', () => {
    expect(normalizeManualPercentCoord('0')).toBe('0.0000');
    expect(normalizeManualPercentCoord('100')).toBe('100.0000');
    expect(normalizeManualPercentCoord('12,34')).toBe('12.3400');
    expect(normalizeManualPercentCoord('12.34565')).toBe('12.3457');
    expect(normalizeManualPercentCoord('99.99999')).toBe('100.0000');
    expect(normalizeManualPercentCoord('100.0001')).toBeNull();
    expect(normalizeManualPercentCoord('-1')).toBeNull();
    expect(normalizeManualPercentCoord('abc')).toBeNull();
    expect(percentStringToPositionRatio('42.2500')).toBe(42.25);
    expect(percentStringToPositionRatio('invalid')).toBe(0);
  });

  it('computes exact contained rects for portrait and landscape images and ignores letterbox taps', () => {
    // Portrait poster (500x1000) inside 400x280 container -> height 280, width 140, left 130
    // Unknown natural size returns null so taps are blocked until Image onLoad reports real dimensions
    expect(computeContainedImageRect({ width: 400, height: 280 }, null)).toBeNull();
    expect(computeContainedImageRect({ width: 400, height: 280 }, { width: 0, height: 0 })).toBeNull();

    // Portrait poster (500x1000) inside 400x280 container -> height 280, width 140, left 130
    const portraitRect = computeContainedImageRect(
      { width: 400, height: 280 },
      { width: 500, height: 1000 },
    );
    expect(portraitRect).toEqual({ left: 130, top: 0, width: 140, height: 280 });
    // Tap on left pillarbox bar (x=50 < 130) is ignored
    expect(tapInContainedRectToPercentCoords({ x: 50, y: 140 }, portraitRect)).toBeNull();
    // Tap at center of portrait image (x=200, y=140) -> 50.0000%, 50.0000%
    expect(tapInContainedRectToPercentCoords({ x: 200, y: 140 }, portraitRect)).toEqual({
      xPct: '50.0000',
      yPct: '50.0000',
    });

    // Wide landscape banner (1600x400) inside 400x280 container -> width 400, height 100, top 90
    const landscapeRect = computeContainedImageRect(
      { width: 400, height: 280 },
      { width: 1600, height: 400 },
    );
    expect(landscapeRect).toEqual({ left: 0, top: 90, width: 400, height: 100 });
    // Tap on top letterbox bar (y=20 < 90) is ignored
    expect(tapInContainedRectToPercentCoords({ x: 200, y: 20 }, landscapeRect)).toBeNull();
    // Tap at (100, 115) inside landscape banner -> x=25%, y=25%
    expect(tapInContainedRectToPercentCoords({ x: 100, y: 115 }, landscapeRect)).toEqual({
      xPct: '25.0000',
      yPct: '25.0000',
    });
  });
});

describe('Mobile Visual Proofing: strict 4-MIME & <= 25 MiB revision validation', () => {
  it('accepts PNG, JPEG, WebP, and PDF with matching magic bytes and sanitizes filenames', () => {
    expect(PROOF_ALLOWED_MIMES).toEqual(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']);
    expect(isAllowedProofMime('image/png')).toBe(true);
    expect(isAllowedProofMime('image/svg+xml')).toBe(false);

    const pngRes = validateProofRevisionAsset({
      uri: 'file:///tmp/../../poster v2.png',
      bytes: PNG_BYTES,
      filename: '../../poster v2.png',
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.byteLength,
    });
    expect(pngRes.ok).toBe(false); // unsafe traversal in URI rejected!

    const validPng = validateProofRevisionAsset({
      uri: 'file:///var/mobile/poster.png',
      bytes: PNG_BYTES,
      filename: '../folder/poster.png',
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.byteLength,
    });
    expect(validPng.ok).toBe(true);
    if (validPng.ok) {
      expect(validPng.value.mimeType).toBe('image/png');
      expect(validPng.value.filename).toBe('folder_poster.png');
    }

    for (const [mimeType, bytes, name] of [
      ['image/jpeg', JPEG_BYTES, 'photo.jpg'],
      ['image/webp', WEBP_BYTES, 'banner.webp'],
      ['application/pdf', PDF_BYTES, 'brochure.pdf'],
    ] as const) {
      const res = validateProofRevisionAsset({
        uri: null,
        bytes,
        filename: name,
        mimeType,
        sizeBytes: bytes.byteLength,
      });
      expect(res.ok).toBe(true);
    }
  });

  it('rejects SVG, HTML, XML, JS, spoofed magic bytes, empty files, oversized > 25 MiB, and unsafe URIs', () => {
    for (const badMime of [
      'image/svg+xml',
      'text/html',
      'application/xml',
      'text/xml',
      'application/javascript',
      'text/javascript',
    ]) {
      const res = validateProofRevisionAsset({
        uri: 'file:///var/mobile/file.svg',
        bytes: SVG_BYTES,
        filename: 'file.svg',
        mimeType: badMime,
        sizeBytes: SVG_BYTES.byteLength,
      });
      expect(res).toEqual({ ok: false, reason: 'unsupported_type' });
    }

    // Spoofed SVG bytes claiming to be PNG
    expect(
      validateProofRevisionAsset({
        uri: null,
        bytes: SVG_BYTES,
        filename: 'fake.png',
        mimeType: 'image/png',
        sizeBytes: SVG_BYTES.byteLength,
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    // Oversized > 25 MiB
    expect(
      validateProofRevisionAsset({
        uri: 'file:///var/mobile/huge.pdf',
        bytes: null,
        filename: 'huge.pdf',
        mimeType: 'application/pdf',
        sizeBytes: MAX_PROOF_REVISION_BYTES + 1,
      }),
    ).toEqual({ ok: false, reason: 'too_large' });

    // Empty file
    expect(
      validateProofRevisionAsset({
        uri: 'file:///var/mobile/empty.png',
        bytes: null,
        filename: 'empty.png',
        mimeType: 'image/png',
        sizeBytes: 0,
      }),
    ).toEqual({ ok: false, reason: 'empty' });

    // Remote HTTP URI rejected (SSRF protection)
    expect(
      validateProofRevisionAsset({
        uri: 'https://evil.example/file.png',
        bytes: null,
        filename: 'file.png',
        mimeType: 'image/png',
        sizeBytes: 1024,
      }),
    ).toEqual({ ok: false, reason: 'invalid_source' });
  });

  it('encodes binary bytes to RFC 4648 base64 identically to Node Buffer across multi-chunk payloads', () => {
    expect(encodeBytesToBase64Chunked(new Uint8Array(0))).toBe('');
    expect(encodeBytesToBase64Chunked(new Uint8Array([0x66]))).toBe('Zg==');
    expect(encodeBytesToBase64Chunked(new Uint8Array([0x66, 0x6f]))).toBe('Zm8=');
    expect(encodeBytesToBase64Chunked(PNG_BYTES)).toBe(Buffer.from(PNG_BYTES).toString('base64'));

    const large = new Uint8Array(16_000);
    for (let i = 0; i < large.length; i += 1) large[i] = (i * 31) & 0xff;
    expect(encodeBytesToBase64Chunked(large)).toBe(Buffer.from(large).toString('base64'));
  });
});

describe('Mobile Visual Proofing: authenticated multipart upload & header-only preview fetch', () => {
  it('uploads multipart FormData with Bearer + org headers and zero query-string tokens', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({
          revision: makeRevision({ id: REV_2_ID, revisionNo: 2 }),
          proof: makeProof(),
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });

    const outcome = await uploadProjectProofRevisionOnServer(
      {
        serverUrl: SERVER,
        orgSlug: 'acme',
        projectId: PROJECT_1_ID,
        proofId: PROOF_1_ID,
        asset: {
          uri: null,
          bytes: PNG_BYTES,
          filename: 'poster-v2.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
        notes: 'Updated typography',
      },
      {
        fetchFn: fetchMock as unknown as typeof fetch,
        getAccessToken: async () => 'secret-bearer-token-123',
      },
    );

    expect(outcome.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe(`${SERVER}/api/projects/${PROJECT_1_ID}/proofs/${PROOF_1_ID}/revisions`);
    expect(calledUrl).not.toContain('secret-bearer-token-123');
    expect(calledUrl).not.toContain('token=');
    expect(calledInit?.method).toBe('POST');
    expect(calledInit?.credentials).toBe('omit');
    expect(calledInit?.redirect).toBe('error');
    const headers = (calledInit?.headers ?? {}) as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer secret-bearer-token-123');
    expect(headers['x-ludy-org']).toBe('acme');
    expect(calledInit?.body).toBeInstanceOf(FormData);
    const bodyForm = calledInit?.body as FormData;
    expect(bodyForm.get('notes')).toBe('Updated typography');
    expect(bodyForm.get('file')).not.toBeNull();
  });

  it('blocks disallowed MIME before making any network request', async () => {
    const fetchMock = vi.fn();
    const outcome = await uploadProjectProofRevisionOnServer(
      {
        serverUrl: SERVER,
        orgSlug: 'acme',
        projectId: PROJECT_1_ID,
        proofId: PROOF_1_ID,
        asset: {
          uri: null,
          bytes: SVG_BYTES,
          filename: 'xss.svg',
          mimeType: 'image/svg+xml',
          sizeBytes: SVG_BYTES.byteLength,
        },
      },
      {
        fetchFn: fetchMock as unknown as typeof fetch,
        getAccessToken: async () => 'secret-token',
      },
    );
    expect(outcome.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches revision preview with auth headers only, rejects SVG/HTML responses, and handles PNG & PDF safely', async () => {
    const fetchPng = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });
    const pngOutcome = await fetchProjectProofRevisionPreviewOnServer(
      { serverUrl: SERVER, orgSlug: 'acme', revisionId: REV_1_ID },
      {
        fetchFn: fetchPng as unknown as typeof fetch,
        getAccessToken: async () => 'tok-abc',
      },
    );
    expect(pngOutcome.ok).toBe(true);
    if (pngOutcome.ok && pngOutcome.value.kind === 'image') {
      expect(pngOutcome.value.mimeType).toBe('image/png');
      expect(pngOutcome.value.dataUri).toBe(
        `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}`,
      );
    }
    const [url, init] = fetchPng.mock.calls[0]!;
    expect(url).toBe(`${SERVER}/api/projects/proofs/revisions/${REV_1_ID}`);
    expect(url).not.toContain('tok-abc');
    const previewHeaders = (init?.headers ?? {}) as Record<string, string>;
    expect(previewHeaders['authorization']).toBe('Bearer tok-abc');

    // PDF returns safe pdf descriptor without data URI
    const fetchPdf = vi.fn(async () => {
      return new Response(PDF_BYTES, {
        status: 200,
        headers: { 'content-type': 'application/pdf' },
      });
    });
    const pdfOutcome = await fetchProjectProofRevisionPreviewOnServer(
      { serverUrl: SERVER, orgSlug: 'acme', revisionId: REV_2_ID },
      {
        fetchFn: fetchPdf as unknown as typeof fetch,
        getAccessToken: async () => 'tok-abc',
      },
    );
    expect(pdfOutcome).toEqual({
      ok: true,
      value: { kind: 'pdf', mimeType: 'application/pdf', sizeBytes: PDF_BYTES.byteLength },
    });

    // Server unexpectedly returning SVG is blocked
    const fetchSvg = vi.fn(async () => {
      return new Response(SVG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      });
    });
    const svgOutcome = await fetchProjectProofRevisionPreviewOnServer(
      { serverUrl: SERVER, orgSlug: 'acme', revisionId: REV_2_ID },
      {
        fetchFn: fetchSvg as unknown as typeof fetch,
        getAccessToken: async () => 'tok-abc',
      },
    );
    expect(svgOutcome.ok).toBe(false);
    if (!svgOutcome.ok) expect(svgOutcome.code).toBe('UNSUPPORTED_FILE_TYPE');

    // Safe web fallback URL contains zero query tokens
    const webTarget = buildProjectProofWebUrl('https://api.ludy.vn', 'acme', PROJECT_1_ID);
    expect(webTarget).toEqual({
      url: `https://app.ludy.vn/acme/projects/${PROJECT_1_ID}`,
      allowedOrigin: 'https://app.ludy.vn',
    });
  });

  it('treats null accessToken (transient refresh outage) as non-auth offline on preview and upload without cache purge', async () => {
    const store = memoryStore();
    const cache = createTeamworkProofsCache(store);
    const scopeA = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'org-a', userId: USER_1_ID };
    await cache.saveProject(scopeA, makeProjectSnapshot(PROJECT_1_ID));

    const fetchMock = vi.fn();
    const previewOutcome = await fetchProjectProofRevisionPreviewOnServer(
      { serverUrl: SERVER, orgSlug: 'org-a', revisionId: REV_1_ID },
      {
        fetchFn: fetchMock as unknown as typeof fetch,
        getAccessToken: async () => null,
      },
    );
    expect(previewOutcome).toEqual({
      ok: false,
      kind: 'offline',
      code: 'NO_TOKEN',
      message: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const uploadOutcome = await uploadProjectProofRevisionOnServer(
      {
        serverUrl: SERVER,
        orgSlug: 'org-a',
        projectId: PROJECT_1_ID,
        proofId: PROOF_1_ID,
        asset: {
          uri: null,
          bytes: PNG_BYTES,
          filename: 'v2.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
      },
      {
        fetchFn: fetchMock as unknown as typeof fetch,
        getAccessToken: async () => null,
      },
    );
    expect(uploadOutcome).toEqual({
      ok: false,
      kind: 'offline',
      code: 'NO_TOKEN',
      message: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Neither transient outage triggers cache purge or access-loss clear-all
    expect(previewOutcome.ok).toBe(false);
    expect(uploadOutcome.ok).toBe(false);
    if (!previewOutcome.ok && !uploadOutcome.ok) {
      expect(classifyProofFatalAction(previewOutcome, 'preview')).toBe('none');
      expect(classifyProofFatalAction(uploadOutcome, 'mutation')).toBe('none');
      await purgeProofsCacheOnError(cache, scopeA, PROJECT_1_ID, previewOutcome.kind, {
        code: previewOutcome.code,
      });
    }
    expect(await cache.loadProject(scopeA, PROJECT_1_ID)).not.toBeNull();
  });

  it('recognizes MODULE_OFF (HTTP 404) as module-disabled across RPC and HTTP helpers and purges full scope cache', async () => {
    const store = memoryStore();
    const cache = createTeamworkProofsCache(store);
    const scopeA = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'org-a', userId: USER_1_ID };
    await cache.saveProject(scopeA, makeProjectSnapshot(PROJECT_1_ID));
    await cache.saveProject(scopeA, makeProjectSnapshot(PROJECT_2_ID));

    const rpcOutcome = classifyProofsError({
      status: 404,
      code: 'MODULE_OFF',
      message: 'Projects module is off',
    });
    expect(rpcOutcome.kind).toBe('module-disabled');
    expect(classifyProofFatalAction(rpcOutcome, 'list')).toBe('clear-all');

    const httpFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ code: 'MODULE_OFF', message: 'Off' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    });
    const httpOutcome = await fetchProjectProofRevisionPreviewOnServer(
      { serverUrl: SERVER, orgSlug: 'org-a', revisionId: REV_1_ID },
      {
        fetchFn: httpFetch as unknown as typeof fetch,
        getAccessToken: async () => 'tok-abc',
      },
    );
    expect(httpOutcome.ok).toBe(false);
    if (!httpOutcome.ok) {
      expect(httpOutcome.kind).toBe('module-disabled');
    }

    await purgeProofsCacheOnError(cache, scopeA, PROJECT_1_ID, rpcOutcome.kind, {
      code: rpcOutcome.code,
    });
    expect(await cache.load(scopeA)).toBeNull();
  });

  it('classifies HTTP 401 MFA_REQUIRED and STEP_UP_REQUIRED as mfa (not auth) across RPC, preview, and upload', async () => {
    const rpcMfa = classifyProofsError({
      status: 401,
      code: 'MFA_REQUIRED',
      message: 'MFA verification required',
    });
    expect(rpcMfa.kind).toBe('mfa');
    expect(classifyProofFatalAction(rpcMfa, 'detail')).toBe('mfa');

    const mfaFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ code: 'MFA_REQUIRED', message: 'Step-up required' }),
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        },
      );
    });

    const previewMfa = await fetchProjectProofRevisionPreviewOnServer(
      { serverUrl: SERVER, orgSlug: 'org-a', revisionId: REV_1_ID },
      {
        fetchFn: mfaFetch as unknown as typeof fetch,
        getAccessToken: async () => 'tok-abc',
      },
    );
    expect(previewMfa.ok).toBe(false);
    if (!previewMfa.ok) {
      expect(previewMfa.kind).toBe('mfa');
      expect(previewMfa.code).toBe('MFA_REQUIRED');
    }

    const stepUpFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ code: 'STEP_UP_REQUIRED', message: 'Step-up required' }),
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        },
      );
    });

    const uploadStepUp = await uploadProjectProofRevisionOnServer(
      {
        serverUrl: SERVER,
        orgSlug: 'org-a',
        projectId: PROJECT_1_ID,
        proofId: PROOF_1_ID,
        asset: {
          uri: null,
          bytes: PNG_BYTES,
          filename: 'v2.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
      },
      {
        fetchFn: stepUpFetch as unknown as typeof fetch,
        getAccessToken: async () => 'tok-abc',
      },
    );
    expect(uploadStepUp.ok).toBe(false);
    if (!uploadStepUp.ok) {
      expect(uploadStepUp.kind).toBe('mfa');
      expect(uploadStepUp.code).toBe('STEP_UP_REQUIRED');
    }
  });
});

describe('Mobile Visual Proofing: scoped Keychain cache isolation & session wipe', () => {
  it('isolates cached proofs strictly by (serverUrl, orgId, orgSlug, userId) and enforces LRU + chunk limits', async () => {
    const store = memoryStore();
    const cache = createTeamworkProofsCache(store);
    const scopeA = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'org-a', userId: USER_1_ID };

    for (let i = 1; i <= MAX_CACHED_PROOFS_PROJECTS + 2; i += 1) {
      const pid = `01950000-0000-7000-8000-00000000050${i}`;
      await cache.saveProject(scopeA, makeProjectSnapshot(pid));
    }

    const loadedA = await cache.load(scopeA);
    expect(loadedA).not.toBeNull();
    expect(loadedA?.projects.length).toBe(MAX_CACHED_PROOFS_PROJECTS);
    expect(MAX_CACHED_PROOFS_PER_PROJECT).toBe(60);
    expect(MAX_CACHED_DETAILS_PER_PROJECT).toBe(6);
    expect(MAX_CACHED_REVISIONS_PER_PROOF).toBe(20);
    expect(MAX_CACHED_PINS_PER_PROOF).toBe(100);

    // Every persisted chunk stays within MAX_PROOFS_CACHE_CHUNK_BYTES
    for (const [k, v] of store.data.entries()) {
      if (k.startsWith('ludy.teamwork.proofs.v1.')) {
        expect(Buffer.byteLength(v, 'utf8')).toBeLessThanOrEqual(MAX_PROOFS_CACHE_CHUNK_BYTES);
      }
    }

    // Wrong orgId, orgSlug, userId, or serverUrl returns null
    expect(await cache.load({ ...scopeA, orgId: ORG_B_ID })).toBeNull();
    expect(await cache.load({ ...scopeA, orgSlug: 'org-b' })).toBeNull();
    expect(await cache.load({ ...scopeA, userId: USER_2_ID })).toBeNull();
    expect(await cache.load({ ...scopeA, serverUrl: 'https://other.ludy.vn' })).toBeNull();

    // Verified slug lookup works only for exact (serverUrl, orgSlug, userId)
    expect(await cache.loadByVerifiedSlug(SERVER, 'org-a', USER_1_ID)).not.toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'org-b', USER_1_ID)).toBeNull();
  });

  it('saves proof detail, drops stale epoch writes, and wipes completely on org switch / sign-out / disconnect', async () => {
    const store = memoryStore();
    const cache = createTeamworkProofsCache(store);
    const scopeA = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'org-a', userId: USER_1_ID };

    await cache.saveProject(scopeA, makeProjectSnapshot(PROJECT_1_ID));
    const detail: CachedProofDetailSnapshot = {
      proof: makeProof(),
      revisions: [makeRevision(), makeRevision({ id: REV_2_ID, revisionNo: 2 })],
      pins: [makePin()],
      canManage: true,
      savedAt: 1_760_000_001_000,
    };
    await cache.saveProofDetail(scopeA, PROJECT_1_ID, detail);
    const proj = await cache.loadProject(scopeA, PROJECT_1_ID);
    expect(proj?.details.length).toBe(1);
    expect(proj?.details[0]?.pins[0]?.tainted).toBe(true);

    const epochBefore = cache.epoch();
    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(epochBefore);
    // Stale expectedEpoch write is dropped
    expect(
      await cache.saveProject(scopeA, makeProjectSnapshot(PROJECT_1_ID), {
        expectedEpoch: epochBefore,
      }),
    ).toBeNull();

    // Session lifecycle wipe guard on org switch & sign-out
    await cache.saveProject(scopeA, makeProjectSnapshot(PROJECT_1_ID));
    let currentState: SessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: 'org-a',
    };
    let currentUserId: string | null = USER_1_ID;
    const listeners = new Set<() => void>();
    const onClear = vi.fn();
    const unsub = bindProofsCacheSessionWipe(
      {
        state: () => currentState,
        boundUserId: () => currentUserId,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      cache,
      onClear,
    );

    currentState = { status: 'active', serverUrl: SERVER, orgSlug: 'org-b' };
    for (const fn of listeners) fn();
    await Promise.resolve();
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(await cache.load(scopeA)).toBeNull();

    // Sign-out triggers wipe too
    await cache.saveProject(scopeA, makeProjectSnapshot(PROJECT_1_ID));
    currentState = { status: 'signed-out', notice: null };
    currentUserId = null;
    for (const fn of listeners) fn();
    await Promise.resolve();
    expect(onClear).toHaveBeenCalledTimes(2);
    unsub();

    // wipeLocalMobileData & disconnectDeviceAndWipe call clearTeamworkProofsCache
    const clearTeamworkProofsCache = vi.fn(async () => undefined);
    const noop = async () => undefined;
    await wipeLocalMobileData({
      clearQueryCache: () => undefined,
      clearApprovalsCache: noop,
      clearContactsCache: noop,
      clearConversationsCache: noop,
      clearMeetingsCache: noop,
      clearCaptureQueue: noop,
      clearTeamworkProofsCache,
      clearDeploymentAi: () => undefined,
    });
    expect(clearTeamworkProofsCache).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({
      signOut: noop,
      clearQueryCache: () => undefined,
      clearApprovalsCache: noop,
      clearContactsCache: noop,
      clearConversationsCache: noop,
      clearMeetingsCache: noop,
      clearCaptureQueue: noop,
      clearTeamworkProofsCache,
      clearDeploymentAi: () => undefined,
    });
    expect(clearTeamworkProofsCache).toHaveBeenCalledTimes(2);
  });

  it('purges cache on auth/mfa/forbidden/project not-found while keeping project cache on single proof/pin/revision not-found', async () => {
    const store = memoryStore();
    const cache = createTeamworkProofsCache(store);
    const scopeA = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'org-a', userId: USER_1_ID };

    const detail1: CachedProofDetailSnapshot = {
      proof: makeProof({ id: PROOF_1_ID, projectId: PROJECT_1_ID }),
      revisions: [makeRevision({ id: REV_1_ID, projectId: PROJECT_1_ID, proofId: PROOF_1_ID })],
      pins: [makePin({ id: PIN_1_ID, projectId: PROJECT_1_ID, proofId: PROOF_1_ID })],
      canManage: true,
      savedAt: 1_760_000_000_000,
    };
    const project1 = makeProjectSnapshot(PROJECT_1_ID, {
      items: [makeProof({ id: PROOF_1_ID, projectId: PROJECT_1_ID }), makeProof({ id: PROOF_2_ID, projectId: PROJECT_1_ID })],
      details: [detail1],
    });
    await cache.saveProject(scopeA, project1);
    await cache.saveProject(scopeA, makeProjectSnapshot(PROJECT_2_ID));

    // Entity-level 404 (PROJECT_PROOF_PIN_NOT_FOUND) drops only that proof detail, NOT the project
    expect(isEntityLevelProofNotFoundCode('PROJECT_PROOF_PIN_NOT_FOUND')).toBe(true);
    expect(isEntityLevelProofNotFoundCode('PROJECT_PROOF_NOT_FOUND')).toBe(true);
    expect(isEntityLevelProofNotFoundCode('PROJECT_PROOF_REVISION_NOT_FOUND')).toBe(true);
    expect(isEntityLevelProofNotFoundCode('NOT_FOUND')).toBe(false);

    await purgeProofsCacheOnError(cache, scopeA, PROJECT_1_ID, 'not-found', {
      code: 'PROJECT_PROOF_PIN_NOT_FOUND',
      proofId: PROOF_1_ID,
    });
    const afterPin404 = await cache.loadProject(scopeA, PROJECT_1_ID);
    expect(afterPin404).not.toBeNull();
    expect(afterPin404?.items.length).toBe(2);
    expect(afterPin404?.details.length).toBe(0);

    // PROJECT_PROOF_NOT_FOUND removes only that proof item + detail, keeping sibling proofs in project
    await purgeProofsCacheOnError(cache, scopeA, PROJECT_1_ID, 'not-found', {
      code: 'PROJECT_PROOF_NOT_FOUND',
      proofId: PROOF_1_ID,
    });
    const afterProof404 = await cache.loadProject(scopeA, PROJECT_1_ID);
    expect(afterProof404).not.toBeNull();
    expect(afterProof404?.items.map((p) => p.id)).toEqual([PROOF_2_ID]);

    // Project-level not-found removes the project while preserving sibling projects
    await purgeProofsCacheOnError(cache, scopeA, PROJECT_1_ID, 'not-found', { code: 'NOT_FOUND' });
    expect(await cache.loadProject(scopeA, PROJECT_1_ID)).toBeNull();
    expect(await cache.loadProject(scopeA, PROJECT_2_ID)).not.toBeNull();

    expect(shouldPurgeProofsCacheForError('forbidden')).toBe(true);
    expect(shouldPurgeProofsCacheForError('offline')).toBe(false);
    await purgeProofsCacheOnError(cache, scopeA, PROJECT_2_ID, 'forbidden');
    expect(await cache.load(scopeA)).toBeNull();
  });

  it('classifies fatal actions distinctly for preview 404, mutation 403, entity 404, and access loss', () => {
    // Missing revision blob during preview keeps detail & cache intact (retry banner only)
    expect(
      classifyProofFatalAction(
        { kind: 'not-found', code: 'PROJECT_PROOF_REVISION_NOT_FOUND' },
        'preview',
      ),
    ).toBe('preview-only');

    // Mutation 403 (revoked manager role) keeps read access & refreshes permissions instead of wiping
    expect(
      classifyProofFatalAction({ kind: 'forbidden', code: 'FORBIDDEN' }, 'mutation'),
    ).toBe('refresh-permissions');

    // Read/session access loss clears all in-memory state and purges cache
    expect(classifyProofFatalAction({ kind: 'forbidden', code: 'FORBIDDEN' }, 'list')).toBe(
      'clear-all',
    );
    expect(classifyProofFatalAction({ kind: 'forbidden', code: 'FORBIDDEN' }, 'detail')).toBe(
      'clear-all',
    );
    expect(classifyProofFatalAction({ kind: 'auth', code: 'UNAUTHENTICATED' }, 'mutation')).toBe(
      'clear-all',
    );
    expect(
      classifyProofFatalAction({ kind: 'module-disabled', code: 'MODULE_DISABLED' }, 'list'),
    ).toBe('clear-all');
    expect(classifyProofFatalAction({ kind: 'not-found', code: 'NOT_FOUND' }, 'list')).toBe(
      'clear-all',
    );

    // Entity-level 404s on detail/mutation drop only the affected proof or detail
    expect(
      classifyProofFatalAction({ kind: 'not-found', code: 'PROJECT_PROOF_NOT_FOUND' }, 'detail'),
    ).toBe('drop-proof');
    expect(
      classifyProofFatalAction(
        { kind: 'not-found', code: 'PROJECT_PROOF_PIN_NOT_FOUND' },
        'mutation',
      ),
    ).toBe('drop-detail');
    expect(classifyProofFatalAction({ kind: 'offline', code: null }, 'mutation')).toBe('none');
  });
});

describe('Mobile Visual Proofing: RPC wrappers, lock, idempotency & UI helpers', () => {
  it('dispatches exact API payloads for list, get, create, update, pinCreate, pinResolve, pinLinkTask, decide, and archive', async () => {
    const { client, mocks } = makeMockClient();
    const proof = makeProof();
    const pin = makePin();
    const summary = makeProjectSnapshot(PROJECT_1_ID).summary;

    mocks.list.mockResolvedValue({
      projectId: PROJECT_1_ID,
      items: [proof],
      total: 1,
      summary,
      canManage: true,
    });
    const listed = await loadProjectProofsFromServer(client, {
      projectId: PROJECT_1_ID,
      projectName: 'Q1',
    });
    expect(listed.ok).toBe(true);
    expect(PROOF_LIST_LIMIT).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      includeArchived: false,
      limit: 200,
      offset: 0,
    });

    mocks.get.mockResolvedValue({
      proof,
      revisions: [makeRevision()],
      pins: [pin],
      canManage: true,
    });
    const detail = await loadProjectProofDetailFromServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
    });
    expect(detail.ok).toBe(true);

    mocks.create.mockResolvedValue({ proof, summary });
    await createProjectProofOnServer(client, {
      projectId: PROJECT_1_ID,
      title: '  Poster Q1  ',
      description: 'Note',
      deliverableKind: 'design',
      portalVisible: true,
      idempotencyKey: IDEMP_1,
    });
    expect(mocks.create).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      title: 'Poster Q1',
      description: 'Note',
      deliverableKind: 'design',
      portalVisible: true,
      idempotencyKey: IDEMP_1,
    });

    mocks.update.mockResolvedValue({ proof, summary });
    await updateProjectProofOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      title: 'Poster Q1 v2',
      portalVisible: false,
      status: 'in_review',
      idempotencyKey: IDEMP_1,
    });
    expect(mocks.update).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      title: 'Poster Q1 v2',
      portalVisible: false,
      status: 'in_review',
      idempotencyKey: IDEMP_1,
    });

    mocks.pinCreate.mockResolvedValue({ pin });
    await createProjectProofPinOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      revisionId: REV_2_ID,
      pageNo: 1,
      xPct: '12,5',
      yPct: '80',
      body: 'Doi mau nut',
      idempotencyKey: IDEMP_1,
    });
    expect(mocks.pinCreate).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      revisionId: REV_2_ID,
      pageNo: 1,
      xPct: '12.5000',
      yPct: '80.0000',
      body: 'Doi mau nut',
      idempotencyKey: IDEMP_1,
    });

    mocks.pinResolve.mockResolvedValue({ pin: { ...pin, status: 'resolved' } });
    await resolveProjectProofPinOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      pinId: PIN_1_ID,
      status: 'resolved',
      idempotencyKey: IDEMP_1,
    });
    expect(mocks.pinResolve).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      pinId: PIN_1_ID,
      status: 'resolved',
      idempotencyKey: IDEMP_1,
    });

    mocks.pinLinkTask.mockResolvedValue({ pin: { ...pin, linkedTaskId: TASK_1_ID }, taskId: TASK_1_ID, createdTask: true });
    await linkProjectProofPinTaskOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      pinId: PIN_1_ID,
      idempotencyKey: IDEMP_1,
    });
    expect(mocks.pinLinkTask).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      pinId: PIN_1_ID,
      idempotencyKey: IDEMP_1,
    });

    mocks.decide.mockResolvedValue({ proof: { ...proof, status: 'approved' }, summary });
    await decideProjectProofOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      revisionId: REV_2_ID,
      decision: 'approved',
      decisionNote: 'OK in an',
      idempotencyKey: IDEMP_1,
    });
    expect(mocks.decide).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      revisionId: REV_2_ID,
      decision: 'approved',
      decisionNote: 'OK in an',
      idempotencyKey: IDEMP_1,
    });

    mocks.archive.mockResolvedValue({ archived: true, proof: { ...proof, status: 'archived' }, summary });
    await archiveProjectProofOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      idempotencyKey: IDEMP_1,
    });
    expect(mocks.archive).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      idempotencyKey: IDEMP_1,
    });
  });

  it('enforces single-flight action lock, scoped idempotency store, guards, and pure filters/labels', async () => {
    const lock = createProofsActionLock();
    let release!: () => void;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const first = lock.run(async () => {
      await pending;
      return 'first';
    });
    expect(lock.isBusy()).toBe(true);
    const concurrent = await lock.run(async () => 'second');
    expect(concurrent).toBeNull();
    release();
    expect(await first).toBe('first');
    expect(lock.isBusy()).toBe(false);

    const crypto = counterCrypto();
    const idem = createScopedProofsIdempotencyStore();
    const k1 = idem.getOrCreate('scopeA', 'act1', crypto);
    expect(idem.getOrCreate('scopeA', 'act1', crypto)).toBe(k1);
    expect(idem.getOrCreate('scopeB', 'act1', crypto)).not.toBe(k1);
    idem.clearKey('scopeA', 'act1');
    expect(idem.getOrCreate('scopeA', 'act1', crypto)).not.toBe(k1);
    idem.clearScope('scopeA');
    idem.clearAll();

    expect(shouldRetainProofIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainProofIdempotencyKeyAfterError('conflict')).toBe(false);
    expect(classifyProofsError({ status: 409, code: 'PROJECT_PROOF_ARCHIVED' }).kind).toBe('conflict');
    expect(classifyProofsError({ status: 422, code: 'PROJECT_PROOF_NO_REVISION' }).kind).toBe(
      'validation',
    );
    expect(validateProofText('ok', 10, true)).toEqual({ ok: true, value: 'ok' });
    expect(validateProofText('bad\u0000nul', 10, true)).toEqual({
      ok: false,
      reason: 'control_chars',
    });

    expect(canUploadProofRevision(makeProof({ status: 'in_review' }), true)).toBe(true);
    expect(canUploadProofRevision(makeProof({ status: 'in_review' }), false)).toBe(false);
    expect(canUploadProofRevision(makeProof({ status: 'approved' }), true)).toBe(false);
    expect(canCreateProofPin(makeProof({ status: 'in_review' }), true)).toBe(true);
    expect(canCreateProofPin(makeProof({ status: 'approved' }), true)).toBe(false);
    expect(canCreateProofPin(makeProof({ status: 'archived' }), true)).toBe(false);
    expect(
      canDecideProof(
        makeProof({ status: 'in_review', currentRevisionNo: 2 }),
        { revisionNo: 2 },
        true,
      ),
    ).toBe(true);
    // Stale revision (v1 when current is v2) or approved/archived proof cannot be decided
    expect(
      canDecideProof(
        makeProof({ status: 'in_review', currentRevisionNo: 2 }),
        { revisionNo: 1 },
        true,
      ),
    ).toBe(false);
    expect(
      canDecideProof(
        makeProof({ status: 'approved', currentRevisionNo: 2 }),
        { revisionNo: 2 },
        true,
      ),
    ).toBe(false);
    expect(canDecideProof(makeProof({ status: 'in_review' }), null, true)).toBe(false);
    expect(
      canDecideProof(
        makeProof({ status: 'archived', currentRevisionNo: 2 }),
        { revisionNo: 2 },
        true,
      ),
    ).toBe(false);

    // Proposal content idempotency key & live open/unlinked pin eligibility filter
    const pA = buildProposalIdempotencyActionKey(
      PROOF_1_ID,
      { title: 'Fix header', description: 'A', priority: 'high' },
      [PIN_2_ID, PIN_1_ID],
    );
    const pB = buildProposalIdempotencyActionKey(
      PROOF_1_ID,
      { title: 'Fix footer', description: 'B', priority: 'low' },
      [PIN_1_ID, PIN_2_ID],
    );
    expect(pA).not.toBe(pB);
    expect(
      resolveEligibleProposalPinIds(
        { pinIds: [PIN_1_ID, PIN_2_ID] },
        [
          makePin({ id: PIN_1_ID, status: 'open', linkedTaskId: null }),
          makePin({ id: PIN_2_ID, status: 'resolved', linkedTaskId: null }),
        ],
      ),
    ).toEqual([PIN_1_ID]);

    const items = [
      makeProof({ id: PROOF_1_ID, status: 'in_review', deliverableKind: 'design' }),
      makeProof({ id: PROOF_2_ID, status: 'approved', deliverableKind: 'document' }),
    ];
    expect(filterProjectProofs(items, 'all', 'all')).toHaveLength(2);
    expect(filterProjectProofs(items, 'approved', 'document')).toHaveLength(1);
    expect(PROOF_STATUS_FILTERS).toContain('in_review');

    const sorted = sortProofRevisionsNewestFirst([
      makeRevision({ id: REV_1_ID, revisionNo: 1 }),
      makeRevision({ id: REV_2_ID, revisionNo: 2 }),
    ]);
    expect(sorted.map((r) => r.revisionNo)).toEqual([2, 1]);

    const pins = selectPinsForRevision(
      [
        makePin({ id: PIN_2_ID, pinNo: 2, revisionId: REV_2_ID, pageNo: 1 }),
        makePin({ id: PIN_1_ID, pinNo: 1, revisionId: REV_2_ID, pageNo: 1 }),
      ],
      REV_2_ID,
      1,
    );
    expect(pins.map((p) => p.pinNo)).toEqual([1, 2]);

    expect(proofStatusLabelKey('changes_requested')).toBe('teamwork.proofs.status.changes_requested');
    expect(proofStatusTone('approved')).toBe('success');
    expect(proofKindLabelKey('cad')).toBe('teamwork.proofs.kind.cad');
    expect(proofAdvisorChangeKindLabelKey('scope_change')).toBe(
      'teamwork.proofs.advisor.changeKind.scope_change',
    );
    expect(proofAdvisorPriorityLabelKey('high')).toBe('teamwork.proofs.advisor.priority.high');
    expect(proofAdvisorPriorityTone('high')).toBe('danger');
    expect(proofAdvisorFlagLabelKey('CLIENT_TAINTED_FEEDBACK')).toBe(
      'teamwork.proofs.advisor.flag.CLIENT_TAINTED_FEEDBACK',
    );
    expect(formatBytesShort(1536)).toBe('1.5 KB');
    expect(formatBytesShort(2 * 1024 * 1024)).toBe('2.0 MB');
  });

  it('builds minimal update patches so editing title/kind never truncates or overwrites a >400-char description', () => {
    const longDescription = 'A'.repeat(1200);
    const liveProof = makeProof({
      title: 'Poster khai truong Q1',
      description: longDescription,
      deliverableKind: 'design',
      status: 'in_review',
      portalVisible: true,
      currentRevisionNo: 2,
    });

    // Editing only title omits description completely from the update patch
    const titleOnly = buildProofUpdatePatch(liveProof, {
      title: 'Poster khai truong Q1 (final)',
      description: longDescription,
      deliverableKind: 'design',
      status: 'in_review',
      portalVisible: true,
    });
    expect(titleOnly.hasChanges).toBe(true);
    expect(titleOnly.patch).toEqual({ title: 'Poster khai truong Q1 (final)' });
    expect('description' in titleOnly.patch).toBe(false);

    // No-op submit emits empty patch with hasChanges === false
    const noop = buildProofUpdatePatch(liveProof, {
      title: liveProof.title,
      description: longDescription,
      deliverableKind: 'design',
      status: 'in_review',
      portalVisible: true,
    });
    expect(noop.hasChanges).toBe(false);
    expect(noop.patch).toEqual({});

    // Proof without revisions forces portalVisible=false and status=draft
    const draftProof = makeProof({
      status: 'draft',
      portalVisible: false,
      currentRevisionNo: 0,
    });
    const draftAttempt = buildProofUpdatePatch(draftProof, {
      title: draftProof.title,
      description: draftProof.description ?? '',
      deliverableKind: 'cad',
      status: 'in_review',
      portalVisible: true,
    });
    expect(draftAttempt.hasChanges).toBe(true);
    expect(draftAttempt.patch).toEqual({ deliverableKind: 'cad' });

    // Baseline captured at revision 0, then revision 1 arrives live while Edit is open:
    // enabling portalVisible uses live currentRevisionNo=1 and emits portalVisible + in_review
    const liveWithRev1 = makeProof({
      ...draftProof,
      currentRevisionNo: 1,
      status: 'draft',
      portalVisible: false,
    });
    const shareAfterRev1 = buildProofUpdatePatch(
      draftProof,
      {
        title: draftProof.title,
        description: draftProof.description ?? '',
        deliverableKind: draftProof.deliverableKind,
        status: 'in_review',
        portalVisible: true,
        statusTouched: true,
        portalVisibleTouched: true,
      },
      liveWithRev1,
    );
    expect(shareAfterRev1.hasChanges).toBe(true);
    expect(shareAfterRev1.patch).toEqual({ portalVisible: true, status: 'in_review' });

    // Concurrent manager toggled portalVisible on while user only edited title:
    // untouched portalVisibleTouched=false does NOT revert the concurrent change
    const liveConcurrentShare = makeProof({
      ...liveProof,
      portalVisible: true,
      status: 'in_review',
    });
    const concurrentTitleOnly = buildProofUpdatePatch(
      makeProof({ ...liveProof, portalVisible: false, status: 'draft' }),
      {
        title: 'New Title Only',
        description: longDescription,
        deliverableKind: 'design',
        status: 'draft',
        portalVisible: false,
        statusTouched: false,
        portalVisibleTouched: false,
      },
      liveConcurrentShare,
    );
    expect(concurrentTitleOnly.hasChanges).toBe(true);
    expect(concurrentTitleOnly.patch).toEqual({ title: 'New Title Only' });
  });
});

describe('Mobile Visual Proofing: click-only @Vy advisor, confirmation & staleness fences', () => {
  it('supports both AI and deterministic AI-off fallback responses and rejects unconfirmed or stale proposal apply', async () => {
    const { client, mocks } = makeMockClient();
    const deterministic = makeAdvisorResult({
      mode: 'deterministic',
      aiState: 'off',
      fallbackReason: 'off',
      notice: 'AI dang tat; ket qua duoc tong hop theo quy tac xac dinh.',
    });
    mocks.advise.mockResolvedValue(deterministic);

    const advised = await adviseProjectProofOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      revisionId: REV_2_ID,
      locale: 'vi',
    });
    expect(advised.ok).toBe(true);
    if (advised.ok) {
      expect(advised.value.mode).toBe('deterministic');
      expect(advised.value.tainted).toBe(true);
      expect(advised.value.humanApprovalRequired).toBe(true);
    }

    const proposal = deterministic.taskProposals[0]!;

    // Unconfirmed apply MUST fail locally without hitting server
    const unconfirmed = await applyProjectProofProposalOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      proposal,
      confirmed: false,
      idempotencyKey: IDEMP_2,
    });
    expect(unconfirmed).toEqual({
      ok: false,
      kind: 'validation',
      code: 'HUMAN_CONFIRMATION_REQUIRED',
      message: null,
    });
    expect(mocks.applyProposal).not.toHaveBeenCalled();

    // Stale org/project/proof scope MUST fail locally without hitting server
    const stale = await applyProjectProofProposalOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      proposal,
      confirmed: true,
      idempotencyKey: IDEMP_2,
      isScopeCurrent: () => false,
    });
    expect(stale).toEqual({
      ok: false,
      kind: 'conflict',
      code: 'STALE_ADVISOR_SCOPE',
      message: null,
    });
    expect(mocks.applyProposal).not.toHaveBeenCalled();

    // Human-confirmed & current scope calls applyProposal with per-proposal idempotency key
    mocks.applyProposal.mockResolvedValue({
      taskId: TASK_1_ID,
      linkedPinIds: [PIN_1_ID],
      tainted: true,
    });
    const applied = await applyProjectProofProposalOnServer(client, {
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      proposal,
      confirmed: true,
      idempotencyKey: IDEMP_2,
      isScopeCurrent: () => true,
    });
    expect(applied.ok).toBe(true);
    expect(mocks.applyProposal).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      proofId: PROOF_1_ID,
      title: proposal.title,
      description: proposal.description,
      priority: proposal.priority,
      pinIds: [PIN_1_ID],
      idempotencyKey: IDEMP_2,
    });
  });

  it('invalidates in-flight @Vy advisor requests across org/project/proof switches', () => {
    const fence = createProofAdvisorRequestFence();
    const scope1 = { orgId: ORG_A_ID, projectId: PROJECT_1_ID, proofId: PROOF_1_ID };
    const seq1 = fence.begin(scope1);
    expect(fence.isCurrent(seq1, scope1)).toBe(true);
    expect(fence.isCurrent(seq1, { ...scope1, orgId: ORG_B_ID })).toBe(false);
    expect(fence.isCurrent(seq1, { ...scope1, proofId: PROOF_2_ID })).toBe(false);

    const seq2 = fence.begin({ ...scope1, proofId: PROOF_2_ID });
    expect(fence.isCurrent(seq1, scope1)).toBe(false);
    expect(fence.isCurrent(seq2, { ...scope1, proofId: PROOF_2_ID })).toBe(true);

    fence.invalidate();
    expect(fence.isCurrent(seq2, { ...scope1, proofId: PROOF_2_ID })).toBe(false);
  });

  it('binds @Vy advisor run signatures to the run generation so run N cannot mark run N+1 proposals applied', () => {
    const scope1 = { orgId: ORG_A_ID, projectId: PROJECT_1_ID, proofId: PROOF_1_ID };
    const sigRun1 = buildProofAdvisorRunSig(scope1, 1);
    const sigRun2 = buildProofAdvisorRunSig(scope1, 2);
    const sigOtherProof = buildProofAdvisorRunSig({ ...scope1, proofId: PROOF_2_ID }, 1);

    expect(sigRun1).not.toBe(sigRun2);
    expect(isProofAdvisorRunSigCurrent(sigRun1, sigRun1, scope1)).toBe(true);
    // Run N+1 supersedes run N even for the same org/project/proof and positional proposal ID
    expect(isProofAdvisorRunSigCurrent(sigRun2, sigRun1, scope1)).toBe(false);
    // Wrong proof or cleared state is rejected
    expect(isProofAdvisorRunSigCurrent(sigOtherProof, sigRun1, scope1)).toBe(false);
    expect(isProofAdvisorRunSigCurrent(null, sigRun1, scope1)).toBe(false);
    expect(isProofAdvisorRunSigCurrent(sigRun1, null, scope1)).toBe(false);
    expect(isProofAdvisorRunSigCurrent(sigRun1, sigRun1, { ...scope1, projectId: PROJECT_2_ID })).toBe(
      false,
    );
    expect(isProofAdvisorRunSigCurrent(sigRun1, sigRun1, { ...scope1, orgId: ORG_B_ID })).toBe(false);
  });

  it('guards cross-proof fatal-error eviction and reloads only on server mutation 409 conflicts', () => {
    // Cross-proof guard prevents a late proof A error from clearing proof B or list view
    expect(isTargetProofActive(PROOF_1_ID, PROOF_1_ID)).toBe(true);
    expect(isTargetProofActive(PROOF_2_ID, PROOF_1_ID)).toBe(false);
    expect(isTargetProofActive(null, PROOF_1_ID)).toBe(false);
    expect(isTargetProofActive(PROOF_1_ID, null)).toBe(false);
    expect(isTargetProofActive(null, null)).toBe(false);

    // Server 409 conflicts on mutations auto-reload detail/list while preserving the conflict banner
    expect(
      shouldReloadProofAfterMutationOutcome(
        { kind: 'conflict', code: 'PROJECT_PROOF_ARCHIVED' },
        'mutation',
      ),
    ).toBe(true);
    expect(
      shouldReloadProofAfterMutationOutcome({ kind: 'conflict', code: null }, 'mutation'),
    ).toBe(true);
    // Local stale-advisor rejection and non-mutation / non-conflict outcomes do not trigger conflict reload
    expect(
      shouldReloadProofAfterMutationOutcome(
        { kind: 'conflict', code: 'STALE_ADVISOR_SCOPE' },
        'mutation',
      ),
    ).toBe(false);
    expect(
      shouldReloadProofAfterMutationOutcome({ kind: 'conflict', code: 'CONFLICT' }, 'detail'),
    ).toBe(false);
    expect(
      shouldReloadProofAfterMutationOutcome({ kind: 'conflict', code: 'CONFLICT' }, 'list'),
    ).toBe(false);
    expect(
      shouldReloadProofAfterMutationOutcome({ kind: 'conflict', code: 'CONFLICT' }, 'preview'),
    ).toBe(false);
    expect(
      shouldReloadProofAfterMutationOutcome({ kind: 'forbidden', code: 'FORBIDDEN' }, 'mutation'),
    ).toBe(false);
    expect(
      shouldReloadProofAfterMutationOutcome(
        { kind: 'not-found', code: 'PROJECT_PROOF_NOT_FOUND' },
        'mutation',
      ),
    ).toBe(false);
    expect(
      shouldReloadProofAfterMutationOutcome({ kind: 'offline', code: null }, 'mutation'),
    ).toBe(false);
    expect(
      shouldReloadProofAfterMutationOutcome({ kind: 'validation', code: 'INVALID_TITLE' }, 'mutation'),
    ).toBe(false);
  });
});

describe('Mobile Visual Proofing: i18n parity, Vy-only rule, SPDX & app wiring invariants', () => {
  const mobileRoot = join(import.meta.dirname, '..');

  it('maintains 100% VI/EN i18n key parity, {gm} placeholder hygiene, and zero em/en dashes', () => {
    const viKeys = Object.keys(PROOFS_MESSAGES_VI).sort();
    const enKeys = Object.keys(PROOFS_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of viKeys) {
      const viVal = PROOFS_MESSAGES_VI[key as keyof typeof PROOFS_MESSAGES_VI];
      const enVal = PROOFS_MESSAGES_EN[key as keyof typeof PROOFS_MESSAGES_EN];
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toMatch(/[\u2014\u2013]/);
      expect(enVal).not.toMatch(/[\u2014\u2013]/);
      expect(viVal).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty|Vy)/i);
      expect(enVal).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(MESSAGES.vi[key as keyof typeof MESSAGES.vi]).toBe(viVal);
      expect(MESSAGES.en[key as keyof typeof MESSAGES.en]).toBe(enVal);
    }
  });

  it('enforces SPDX headers, zero @ludy/l10n-vn imports, click-only advisor, and full cache/UI wiring', () => {
    const newFiles = [
      'src/screens/teamwork/proofs-cache.ts',
      'src/screens/teamwork/i18n-proofs.ts',
      'src/screens/teamwork/proofs-model.ts',
      'src/screens/teamwork/ProjectProofsSheet.tsx',
      'test/project-proofs-mobile.test.ts',
    ];
    for (const rel of newFiles) {
      const content = readFileSync(join(mobileRoot, rel), 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only\n')).toBe(true);
      if (!rel.startsWith('test/')) {
        expect(content).not.toContain('@ludy/l10n-vn');
        expect(content).not.toMatch(/[\u2014\u2013]/);
      }
    }

    // Verify ProjectProofsSheet never auto-fires adviseProjectProofOnServer inside a useEffect,
    // resets imageNaturalSize only on activeRevisionId (not activeRevision object reference),
    // and gates editing on detailIsLive
    const sheetSrc = readFileSync(
      join(mobileRoot, 'src/screens/teamwork/ProjectProofsSheet.tsx'),
      'utf8',
    );
    expect(sheetSrc).toContain('handleRunVyAdvisor');
    expect(sheetSrc).not.toMatch(/useEffect\([\s\S]{0,240}adviseProjectProofOnServer/);
    expect(sheetSrc).toContain('setImageNaturalSize(null);\n  }, [activeRevisionId]);');
    expect(sheetSrc).toContain('disabled={!detailIsLive || detailLoading}');
    expect(sheetSrc).toContain('clearAllProofsState()');
    expect(sheetSrc).toContain('classifyProofFatalAction(outcome, source)');
    expect(sheetSrc).toContain('mediaPort.isLibraryAvailable()');
    expect(sheetSrc).toContain('mediaPort.isCameraAvailable()');
    expect(sheetSrc).toContain('activeRevisionPins.map');

    // Issue #12332: every handleFatalOutcomeSideEffects call passes explicit { source, proofId },
    // active proof eviction is guarded by isTargetProofActive, advisor run generation is bound
    // in advisorScopeSig, re-run is disabled during mutations, and canvas pins are sibling
    // VoiceOver elements under pointerEvents="box-none".
    expect(sheetSrc).not.toMatch(/handleFatalOutcomeSideEffects\(\s*outcome\s*\)/);
    expect(sheetSrc).toContain('isTargetProofActive(selectedProofIdRef.current, proofId)');
    expect(sheetSrc).toContain('buildProofAdvisorRunSig(fenceScope, seq)');
    expect(sheetSrc).toContain('advisorRunningRef.current');
    expect(sheetSrc).toMatch(
      /disabled=\{\s*isOfflineOrReadOnly\s*\|\|\s*advisorRunning\s*\|\|\s*anyMutationBusy\s*\}/,
    );
    expect(sheetSrc).toMatch(/pointerEvents="box-none"[\s\S]*activePins\.map/);
    expect(sheetSrc).toContain('shouldReloadProofAfterMutationOutcome(outcome, source)');
    expect(sheetSrc).toContain("source: 'mutation', proofId");
    expect(sheetSrc).toContain('const capturedProofId = selectedProofIdRef.current;');
    expect(sheetSrc).toContain('proofId: capturedProofId');
    expect(sheetSrc).toContain('proofId: null');

    // Verify runtime.ts, App.tsx, AccountPrivacyScreen.tsx, ProjectsPulseView.tsx, TeamworkWorkspaceScreen.tsx wiring
    expect(readFileSync(join(mobileRoot, 'src/runtime.ts'), 'utf8')).toContain(
      'bindProofsCacheSessionWipe(session, teamworkProofsCache',
    );
    const appSrc = readFileSync(join(mobileRoot, 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain('void teamworkProofsCache.clear()');
    expect(appSrc).toContain('clearTeamworkProofsCache: () => teamworkProofsCache.clear()');
    expect(
      readFileSync(join(mobileRoot, 'src/screens/account/AccountPrivacyScreen.tsx'), 'utf8'),
    ).toContain('clearTeamworkProofsCache: () => teamworkProofsCache.clear()');
    expect(
      readFileSync(join(mobileRoot, 'src/screens/teamwork/ProjectsPulseView.tsx'), 'utf8'),
    ).toContain('onOpenProofs');
    expect(
      readFileSync(join(mobileRoot, 'src/screens/teamwork/TeamworkWorkspaceScreen.tsx'), 'utf8'),
    ).toContain('<ProjectProofsSheet');
  });
});
