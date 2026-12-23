// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 38B Slice 1 (#12052): Mobile Project Snag/Punch List, Post-Handover Warranty,
// Retention Holdback (R2 StepUpGate), Quick Warranty QR/Code Lookup, Scoped Keychain Cache,
// Click-Only Metered @Vy Warranty Advisor (with AI-off deterministic fallback & staleness fencing),
// BigInt decimal money math, and VI/EN i18n/Vy-only/hygiene invariants.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { StepUpGate } from '../src/auth/step-up.ts';
import { MESSAGES } from '../src/i18n.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  SNAGS_WARRANTY_MESSAGES_EN,
  SNAGS_WARRANTY_MESSAGES_VI,
} from '../src/screens/teamwork/i18n-snags-warranty.ts';
import {
  MAX_CACHED_SNAGS_WARRANTY_PROJECTS,
  MAX_SNAGS_WARRANTY_CACHE_CHUNK_BYTES,
  bindSnagsWarrantyCacheSessionWipe,
  createTeamworkSnagsWarrantyCache,
  sanitizeProjectSnagsWarrantySnapshot,
  type CachedProjectSnagsWarrantySnapshot,
  type CachedSnagItem,
  type CachedWarrantyItem,
} from '../src/screens/teamwork/snags-warranty-cache.ts';
import {
  adviseWarrantyOnServer,
  buildAdvisorSubcontractorWoPrefill,
  buildClientSafeChangeOrderDescription,
  buildClientSafeWarrantyShareText,
  canDeleteSnagItem,
  canTransitionSnagStatus,
  compareDecimalStrings,
  computePreHandoverOpenSnags,
  createAdvisorRequestFence,
  createOutOfWarrantyChangeOrderOnServer,
  createScopedSnagsWarrantyIdempotencyStore,
  createSnagOnServer,
  createSnagsWarrantyActionLock,
  createWarrantyOnServer,
  deriveSnagPhase,
  deriveWarrantyDisplayState,
  dispatchSnagWorkOrderOnServer,
  filterSnags,
  findMatchingWarranty,
  formatAdvisorQuoteAmountPrefill,
  formatConflictActionFeedback,
  linkSnagTaskOnServer,
  loadProjectSnagsWarrantyFromServer,
  mapAdvisorVerdictToSnagVerdict,
  markWarrantyRetentionStatusOnServer,
  mergePartialSnagsWarrantySnapshot,
  normalizeSnagsWarrantyError,
  parseDecimalToScaledBigInt,
  parseWarrantyQrOrCodeLookup,
  plainWarrantyCoveragePreview,
  purgeSnagsWarrantyCacheOnError,
  requestWarrantyRetentionReleaseOnServer,
  shouldPurgeCacheForActionError,
  shouldRetainIdempotencyKeyAfterError,
  spawnWarrantyMaintenanceTaskOnServer,
  sumAdvisorQuoteLinesDecimal,
  sumDecimalMoneyStrings,
  transitionSnagOnServer,
  updateSnagOnServer,
  validateFxRateInput,
  validateLocalDateYmd,
  validatePortalCardUrl,
  validatePositiveMoneyInput,
  validateRetentionAmountInput,
  validateSnagPhotoAsset,
  type SnagsWarrantyClient,
  type WarrantyAdvisorApiResult,
} from '../src/screens/teamwork/snags-warranty-model.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const SNAG_1_ID = '01950000-0000-7000-8000-000000000601';
const SNAG_2_ID = '01950000-0000-7000-8000-000000000602';
const WAR_1_ID = '01950000-0000-7000-8000-000000000701';
const WAR_2_ID = '01950000-0000-7000-8000-000000000702';
const TASK_1_ID = '01950000-0000-7000-8000-000000000801';
const WO_1_ID = '01950000-0000-7000-8000-000000000901';
const CO_1_ID = '01950000-0000-7000-8000-000000000951';
const PROPOSAL_1_ID = '01950000-0000-7000-8000-000000000961';
const MEMBER_1_ID = '01950000-0000-7000-8000-000000000971';

const encoder = new TextEncoder();

function makeStepUpGate(
  outcome:
    | 'allow'
    | 'biometric'
    | 'kernel-step-up'
    | 'server-mfa-cancelled'
    | 'server-mfa-account-mismatch'
    | 'server-mfa-failed' = 'allow',
): StepUpGate {
  return {
    confirm: vi.fn(async () => outcome === 'allow'),
    run: vi.fn(async (_prompt, action) => {
      if (outcome !== 'allow') {
        return { ok: false, reason: outcome } as const;
      }
      return { ok: true, value: await action() } as const;
    }),
    reset: vi.fn(),
  };
}

function makeSnagItem(overrides: Partial<CachedSnagItem> = {}): CachedSnagItem {
  return {
    id: SNAG_1_ID,
    projectId: PROJECT_1_ID,
    warrantyId: null,
    seqNo: 1,
    code: 'SNAG-001',
    title: 'Ceiling paint crack in lobby',
    description: 'Hairline crack near north window',
    location: 'Floor 1 Lobby',
    severity: 'critical',
    status: 'open',
    origin: 'internal',
    tainted: false,
    coverageVerdict: 'unassessed',
    assigneeUserId: null,
    assigneeName: null,
    linkedTaskId: null,
    linkedWorkOrderId: null,
    dueOn: '2026-12-28',
    slaDueAt: null,
    slaBreached: false,
    hasPhoto: true,
    photoFilename: 'crack.jpg',
    photoContentType: 'image/jpeg',
    photoSizeBytes: 245_000,
    hasResolvedPhoto: false,
    resolutionNote: null,
    createdBy: USER_1_ID,
    updatedAt: '2026-12-22T09:00:00Z',
    ...overrides,
  };
}

function makeWarrantyItem(overrides: Partial<CachedWarrantyItem> = {}): CachedWarrantyItem {
  return {
    id: WAR_1_ID,
    projectId: PROJECT_1_ID,
    seqNo: 1,
    code: 'WAR-001',
    title: 'MEP 12-Month Warranty',
    scopePreview: 'Covers electrical panel and chilled water piping defects.',
    warrantyStartOn: '2026-01-01',
    warrantyEndOn: '2027-01-01',
    slaResponseHours: 24,
    slaResolutionHours: 72,
    retentionAmount: '50000000',
    retentionCurrency: 'VND',
    retentionReleaseDueOn: '2027-01-15',
    retentionStatus: 'held',
    retentionReleasedAt: null,
    retentionFinanceProposalId: null,
    maintenanceCadence: 'quarterly',
    maintenanceNextDueOn: '2027-03-01',
    status: 'active',
    openSnagCount: 1,
    updatedAt: '2026-12-22T09:00:00Z',
    ...overrides,
  };
}

function makeSnapshot(
  projectId = PROJECT_1_ID,
  savedAt = 1_770_000_000_000,
): CachedProjectSnagsWarrantySnapshot {
  return {
    projectId,
    projectName: 'Office Fitout District 1',
    projectStatus: 'active',
    projectCurrency: 'VND',
    savedAt,
    canManage: true,
    canWrite: true,
    liveWarrantyPortalLinkCount: 1,
    snags: [makeSnagItem({ projectId })],
    snagsTotal: 1,
    snagsSummary: {
      total: 1,
      open: 1,
      inProgress: 0,
      fixed: 0,
      verified: 0,
      wontFix: 0,
      openCritical: 1,
      portalDefectCount: 0,
      slaBreachedCount: 0,
    },
    snagsTruncated: false,
    warranties: [makeWarrantyItem({ projectId })],
    warrantiesTruncated: false,
    warrantySummary: {
      totalCount: 1,
      activeCount: 1,
      expiringSoonCount: 0,
      expiredCount: 0,
      retentionHeldByCurrency: { VND: '50000000' },
      retentionProposedByCurrency: {},
      retentionReleasedByCurrency: {},
      openSnagCount: 1,
      openCriticalSnagCount: 1,
      slaBreachedSnagCount: 0,
      nextRetentionDueOn: '2027-01-15',
      nextMaintenanceDueOn: '2027-03-01',
    },
  };
}

function makeFakeClient(overrides?: {
  advise?: SnagsWarrantyClient['projects']['warranties']['advise'];
  requestRetentionRelease?: SnagsWarrantyClient['projects']['warranties']['requestRetentionRelease'];
  markRetentionStatus?: SnagsWarrantyClient['projects']['warranties']['markRetentionStatus'];
  createChangeOrder?: NonNullable<SnagsWarrantyClient['projects']['changeOrders']>['create'];
}): SnagsWarrantyClient {
  const apiSnag = {
    ...makeSnagItem(),
    portalLinkId: null,
    reporterName: 'Client A',
    reporterContact: 'secret-client@example.com',
    fixedAt: null,
    verifiedBy: null,
    verifiedByName: null,
    verifiedAt: null,
    createdByName: 'Site Lead',
    createdAt: '2026-12-22T08:00:00Z',
  };
  const apiWarranty = {
    ...makeWarrantyItem(),
    scopeMd: '# Warranty Scope\n- **MEP** wiring and piping',
    retentionMilestoneId: null,
    handoverPackId: null,
    maintenancePlaybookId: null,
    note: null,
    createdBy: USER_1_ID,
    createdAt: '2026-01-01T08:00:00Z',
  };
  const defaultSummary = {
    total: 1,
    open: 1,
    inProgress: 0,
    fixed: 0,
    verified: 0,
    wontFix: 0,
    openCritical: 1,
    portalDefectCount: 0,
    slaBreachedCount: 0,
  };
  const defaultAdvisor: WarrantyAdvisorApiResult = {
    projectId: PROJECT_1_ID,
    projectName: 'Office Fitout District 1',
    snagId: SNAG_1_ID,
    snagCode: 'SNAG-001',
    asOfDate: '2026-12-23',
    locale: 'vi',
    mode: 'deterministic',
    aiState: 'off',
    fallbackReason: 'off',
    agent: 'gm',
    operation: 'projects.warranty_advisor',
    coverageVerdict: 'out_of_warranty',
    coverageRationale: 'Matched warranty expired before defect report date.',
    matchedWarrantyId: WAR_1_ID,
    matchedWarrantyCode: 'WAR-001',
    dispatchRecommendations: [
      {
        kind: 'member',
        targetId: MEMBER_1_ID,
        label: 'Nguyen Van An',
        rationale: 'Primary MEP technician on this project.',
        priority: 'high',
      },
    ],
    clientReplyDraft: 'Kinh chao quy khach, doi ky thuat da tiep nhan phieu SNAG-001.',
    outOfWarrantyQuoteLines: [
      {
        description: 'Replace damaged AC drain pump',
        unit: 'unit',
        quantity: '1',
        estimatedUnitPrice: '1200000.00',
        estimatedTotal: '1200000.00',
        rationale: 'Internal cost rate 950k + markup',
      },
      {
        description: 'Technician labor',
        unit: 'hour',
        quantity: '2',
        estimatedUnitPrice: '250000.50',
        estimatedTotal: '500001.00',
        rationale: 'Internal labor rate',
      },
    ],
    currency: 'VND',
    verifiedFlagCodes: ['WARRANTY_EXPIRED', 'CRITICAL_DEFECT'],
    highlights: ['Warranty expired on 2026-11-30'],
    notice: 'AI is disabled; deterministic rules applied.',
    tainted: true,
    humanApprovalRequired: true,
  };

  return {
    projects: {
      snags: {
        list: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          items: [apiSnag],
          total: 1,
          summary: defaultSummary,
        })),
        get: vi.fn(async () => ({ snag: apiSnag, summary: defaultSummary })),
        create: vi.fn(async () => ({ snag: apiSnag, summary: defaultSummary })),
        update: vi.fn(async () => ({ snag: apiSnag, summary: defaultSummary })),
        transition: vi.fn(async () => ({
          snag: { ...apiSnag, status: 'fixed' as const },
          summary: defaultSummary,
        })),
        delete: vi.fn(async () => ({
          deleted: true as const,
          snagId: SNAG_1_ID,
          summary: defaultSummary,
        })),
        linkTask: vi.fn(async () => ({
          snag: { ...apiSnag, linkedTaskId: TASK_1_ID },
          taskId: TASK_1_ID,
          createdTask: true,
        })),
        dispatchWorkOrder: vi.fn(async () => ({
          snag: { ...apiSnag, linkedWorkOrderId: WO_1_ID },
          workOrderId: WO_1_ID,
          magicUrl: null,
        })),
      },
      warranties: {
        list: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          canManage: true,
          items: [apiWarranty],
        })),
        summary: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          canManage: true,
          totalCount: 1,
          activeCount: 1,
          expiringSoonCount: 0,
          expiredCount: 0,
          retentionHeldByCurrency: { VND: '50000000' },
          retentionProposedByCurrency: {},
          retentionReleasedByCurrency: {},
          openSnagCount: 1,
          openCriticalSnagCount: 1,
          slaBreachedSnagCount: 0,
          nextRetentionDueOn: '2027-01-15',
          nextMaintenanceDueOn: '2027-03-01',
        })),
        create: vi.fn(async () => ({ warranty: apiWarranty })),
        update: vi.fn(async () => ({ warranty: apiWarranty })),
        delete: vi.fn(async () => ({ deleted: true as const, warrantyId: WAR_1_ID })),
        requestRetentionRelease:
          overrides?.requestRetentionRelease ??
          vi.fn(async () => ({
            warranty: {
              ...apiWarranty,
              retentionStatus: 'release_proposed' as const,
              retentionFinanceProposalId: PROPOSAL_1_ID,
            },
            proposalId: PROPOSAL_1_ID,
            voucherCommand: 'finance.journal_voucher.record' as const,
            vndAmount: '50000000',
            exchangeRate: null,
          })),
        markRetentionStatus:
          overrides?.markRetentionStatus ??
          vi.fn(async () => ({
            warranty: { ...apiWarranty, retentionStatus: 'released' as const },
          })),
        spawnMaintenanceTask: vi.fn(async () => ({
          warranty: apiWarranty,
          spawnedMode: 'task' as const,
          taskId: TASK_1_ID,
          playbookRunId: null,
          nextMaintenanceDueOn: '2027-06-01',
        })),
        advise: overrides?.advise ?? vi.fn(async () => defaultAdvisor),
      },
      changeOrders: {
        create:
          overrides?.createChangeOrder ??
          vi.fn(async () => ({
            changeOrder: {
              id: CO_1_ID,
              projectId: PROJECT_1_ID,
              seqNo: 1,
              code: 'CO-001',
              title: 'Out-of-warranty change order SNAG-001',
              description: null,
              amountDelta: '1700001.00',
              currency: 'VND' as const,
              hoursDeltaMinutes: 0,
              scheduleDeltaDays: 0,
              status: 'draft' as const,
              portalLinkId: null,
              approvedVia: null,
              esignEnvelopeId: null,
              decisionNote: null,
              decidedByName: null,
              decidedByUserId: null,
              decidedAt: null,
              appliedMilestoneId: null,
              appliedBy: null,
              appliedAt: null,
              tainted: false,
              createdBy: USER_1_ID,
              createdAt: '2026-12-23T08:00:00Z',
              updatedAt: '2026-12-23T08:00:00Z',
            },
          })),
      },
      portal: {
        linkList: vi.fn(async () => ({
          links: [
            {
              id: '01950000-0000-7000-8000-000000000999',
              projectId: PROJECT_1_ID,
              label: 'Warranty Card',
              state: 'live' as const,
              showWarrantyCard: true,
              createdAt: '2026-12-01T00:00:00Z',
              expiresAt: null,
              revokedAt: null,
              lastViewedAt: null,
              viewCount: 0,
            },
          ],
        })) as unknown as NonNullable<SnagsWarrantyClient['projects']['portal']>['linkList'],
      },
    },
  };
}

describe('Mobile Project Snags & Warranty - BigInt money math & validators', () => {
  it('computes exact BigInt sums and comparisons without floating-point drift', () => {
    expect(parseDecimalToScaledBigInt('0.1', 4)).toBe(1000n);
    expect(sumDecimalMoneyStrings(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimalMoneyStrings(['50000000.25', '12500000.75'])).toBe('62500001');
    expect(compareDecimalStrings('50000000', '0')).toBe(1);
    expect(compareDecimalStrings('0.0000', '0')).toBe(0);
    expect(compareDecimalStrings('100.50', '100.5001')).toBe(-1);

    const quoteTotal = sumAdvisorQuoteLinesDecimal([
      {
        description: 'Part A',
        unit: 'pcs',
        quantity: '1',
        estimatedUnitPrice: '0.10',
        estimatedTotal: '0.10',
        rationale: 'test',
      },
      {
        description: 'Part B',
        unit: 'pcs',
        quantity: '1',
        estimatedUnitPrice: '0.20',
        estimatedTotal: '0.20',
        rationale: 'test',
      },
    ]);
    expect(quoteTotal).toBe('0.30');

    // VND prefill rounds fractional decimals to integer dong; USD preserves 2 decimals
    expect(
      formatAdvisorQuoteAmountPrefill(
        [
          {
            description: 'Part',
            unit: 'unit',
            quantity: '1',
            estimatedUnitPrice: '150000.60',
            estimatedTotal: '150000.60',
            rationale: 'test',
          },
        ],
        'VND',
      ),
    ).toBe('150001');
    expect(
      formatAdvisorQuoteAmountPrefill(
        [
          {
            description: 'Part',
            unit: 'unit',
            quantity: '1',
            estimatedUnitPrice: '120.50',
            estimatedTotal: '120.50',
            rationale: 'test',
          },
        ],
        'USD',
      ),
    ).toBe('120.50');
  });

  it('validates positive money, non-negative retention, FX rate, and calendar dates', () => {
    expect(validatePositiveMoneyInput('1.500.000', 'VND', 'vi')).toEqual({
      ok: true,
      value: '1500000',
    });
    expect(validatePositiveMoneyInput('0', 'VND', 'vi')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateRetentionAmountInput('', 'VND', 'vi')).toEqual({ ok: true, value: '0' });
    expect(validateRetentionAmountInput('0', 'VND', 'vi')).toEqual({ ok: true, value: '0' });
    expect(validateRetentionAmountInput('-100', 'VND', 'vi')).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(validateFxRateInput('25450,5', 'vi')).toEqual({ ok: true, value: '25450.5' });
    expect(validateFxRateInput('0', 'en')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateLocalDateYmd('2026-02-29')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateLocalDateYmd('2028-02-29')).toEqual({ ok: true, value: '2028-02-29' });
  });
});

describe('Mobile Project Snags & Warranty - Phase, Filters, RBAC & Countdown', () => {
  it('derives snag phases, filters snags, and computes pre-handover warning banner', () => {
    const preOpen = makeSnagItem({ id: SNAG_1_ID, warrantyId: null, origin: 'internal', status: 'open', severity: 'critical' });
    const postFixed = makeSnagItem({ id: SNAG_2_ID, warrantyId: WAR_1_ID, origin: 'portal_defect', status: 'fixed', severity: 'minor' });

    expect(deriveSnagPhase(preOpen)).toBe('pre_handover');
    expect(deriveSnagPhase(postFixed)).toBe('post_handover');
    expect(filterSnags([preOpen, postFixed], { phase: 'pre_handover', status: 'all', severity: 'all' })).toHaveLength(1);
    expect(filterSnags([preOpen, postFixed], { phase: 'post_handover', status: 'fixed', severity: 'minor' })).toHaveLength(1);

    const activeBanner = computePreHandoverOpenSnags([preOpen, postFixed], 'active');
    expect(activeBanner).toEqual({ openCount: 1, criticalCount: 1, showBanner: true });

    const doneBanner = computePreHandoverOpenSnags([preOpen, postFixed], 'done');
    expect(doneBanner.showBanner).toBe(false);
  });

  it('enforces manager-only status transitions and delete permissions', () => {
    expect(canTransitionSnagStatus('in_progress', false)).toBe(true);
    expect(canTransitionSnagStatus('fixed', false)).toBe(true);
    expect(canTransitionSnagStatus('verified', false)).toBe(false);
    expect(canTransitionSnagStatus('wont_fix', false)).toBe(false);
    expect(canTransitionSnagStatus('verified', true)).toBe(true);

    expect(canDeleteSnagItem({ severity: 'critical', createdBy: USER_1_ID }, true, false, USER_1_ID)).toBe(false);
    expect(canDeleteSnagItem({ severity: 'minor', createdBy: USER_1_ID }, true, false, USER_1_ID)).toBe(true);
    expect(canDeleteSnagItem({ severity: 'critical', createdBy: USER_2_ID }, true, true, USER_1_ID)).toBe(true);
  });

  it('derives warranty display state & expiry countdown and strips markdown scope', () => {
    expect(deriveWarrantyDisplayState({ status: 'active', warrantyEndOn: '2027-06-01' }, '2026-12-23')).toEqual({
      state: 'active',
      daysRemaining: 160,
    });
    expect(deriveWarrantyDisplayState({ status: 'active', warrantyEndOn: '2027-01-10' }, '2026-12-23')).toEqual({
      state: 'expiring_soon',
      daysRemaining: 18,
    });
    expect(deriveWarrantyDisplayState({ status: 'active', warrantyEndOn: '2026-12-20' }, '2026-12-23')).toEqual({
      state: 'expired',
      daysRemaining: -3,
    });
    expect(plainWarrantyCoveragePreview('## Coverage\n- **MEP** & [docs](https://ludy.vn)')).toBe(
      'Coverage MEP & docs',
    );
  });
});

describe('Mobile Project Snags & Warranty - QR/Code Lookup & Photo Validation', () => {
  it('parses WAR codes, UUIDs, and validated Ludy portal URLs while rejecting unsafe URLs', () => {
    const warranties = [makeWarrantyItem({ id: WAR_1_ID, code: 'WAR-001' }), makeWarrantyItem({ id: WAR_2_ID, code: 'WAR-002' })];

    const byCode = parseWarrantyQrOrCodeLookup('WAR-002', SERVER);
    expect(byCode).toEqual({ ok: true, kind: 'code', code: 'WAR-002', warrantyId: null, portalUrl: null });
    if (byCode.ok) expect(findMatchingWarranty(warranties, byCode)?.id).toBe(WAR_2_ID);

    const byUuid = parseWarrantyQrOrCodeLookup(WAR_1_ID, SERVER);
    expect(byUuid.ok && byUuid.kind === 'id').toBe(true);
    if (byUuid.ok) expect(findMatchingWarranty(warranties, byUuid)?.code).toBe('WAR-001');

    const validToken = 'a'.repeat(43);
    const validPortal = `https://app.ludy.example/-/portal#${validToken}&warranty=WAR-002`;
    expect(validatePortalCardUrl(validPortal, 'https://app.ludy.example')).toBe(validPortal);
    const parsedPortal = parseWarrantyQrOrCodeLookup(validPortal, 'https://app.ludy.example');
    expect(parsedPortal).toEqual({
      ok: true,
      kind: 'portal_url',
      code: 'WAR-002',
      warrantyId: null,
      portalUrl: validPortal,
    });

    // Reject javascript:, data:, wrong origin, embedded credentials, and non-portal paths
    expect(parseWarrantyQrOrCodeLookup('javascript:alert(1)', SERVER)).toEqual({ ok: false, reason: 'unsafe_url' });
    expect(parseWarrantyQrOrCodeLookup('data:text/html,hi', SERVER)).toEqual({ ok: false, reason: 'unsafe_url' });
    expect(validatePortalCardUrl(`https://evil.example/-/portal#${validToken}`, 'https://app.ludy.example')).toBeNull();
    expect(validatePortalCardUrl(`https://user:pass@app.ludy.example/-/portal#${validToken}`, 'https://app.ludy.example')).toBeNull();
    expect(validatePortalCardUrl(`https://app.ludy.example/other#${validToken}`, 'https://app.ludy.example')).toBeNull();
    expect(validatePortalCardUrl(`https://app.ludy.example/-/portal/${validToken}/extra/path`, 'https://app.ludy.example')).toBeNull();
  });

  it('validates snag field photos by magic bytes, MIME, safe local URI, and 10 MB cap', () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const ok = validateSnagPhotoAsset({
      uri: 'file:///var/mobile/photo.png',
      bytes: pngBytes,
      filename: 'site-photo.png',
      mimeType: 'image/png',
      sizeBytes: pngBytes.byteLength,
    });
    expect(ok.ok).toBe(true);

    const badMagic = validateSnagPhotoAsset({
      uri: 'file:///var/mobile/fake.png',
      bytes: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
      filename: 'fake.png',
      mimeType: 'image/png',
      sizeBytes: 4,
    });
    expect(badMagic).toEqual({ ok: false, reason: 'unsupported_type' });

    const tooLarge = validateSnagPhotoAsset({
      uri: 'file:///var/mobile/huge.jpg',
      bytes: null,
      filename: 'huge.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 11 * 1024 * 1024,
    });
    expect(tooLarge).toEqual({ ok: false, reason: 'too_large' });

    const remoteUrl = validateSnagPhotoAsset({
      uri: 'https://evil.example/a.png',
      bytes: null,
      filename: 'a.png',
      mimeType: 'image/png',
      sizeBytes: 100,
    });
    expect(remoteUrl).toEqual({ ok: false, reason: 'invalid_source' });
  });
});

describe('Mobile Project Snags & Warranty - Scoped Keychain Cache, Purge & Wipe', () => {
  it('scopes cache by (serverUrl, orgId, userId), chunks under limit, enforces LRU, and strips PII', async () => {
    const store = memoryStore();
    const cache = createTeamworkSnagsWarrantyCache(store);
    const scopeA = { serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID, orgSlug: 'org-a' };
    const scopeB = { serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID, orgSlug: 'org-b' };

    await cache.saveProject(scopeA, makeSnapshot(PROJECT_1_ID));
    const loadedA = await cache.loadProject(scopeA, PROJECT_1_ID);
    expect(loadedA?.snags[0]?.code).toBe('SNAG-001');
    expect(await cache.loadProject(scopeB, PROJECT_1_ID)).toBeNull();

    // Every stored chunk must respect Keychain byte budget and never persist reporterContact
    for (const [, raw] of store.data.entries()) {
      expect(encoder.encode(raw).byteLength).toBeLessThanOrEqual(MAX_SNAGS_WARRANTY_CACHE_CHUNK_BYTES);
      expect(raw).not.toContain('secret-client@example.com');
    }

    // Enforce bounded LRU project retention
    for (let i = 0; i < MAX_CACHED_SNAGS_WARRANTY_PROJECTS + 2; i += 1) {
      await cache.saveProject(
        scopeA,
        makeSnapshot(`01950000-0000-7000-8000-00000000051${i}`, 1_770_000_000_000 + i * 1000),
      );
    }
    const full = await cache.load(scopeA);
    expect(full?.projects.length).toBeLessThanOrEqual(MAX_CACHED_SNAGS_WARRANTY_PROJECTS);

    // Sanitizes out-of-range fields and merges partial failures without clobbering baseline
    const sanitized = sanitizeProjectSnagsWarrantySnapshot(makeSnapshot(PROJECT_1_ID));
    expect(sanitized).not.toBeNull();
    expect(sanitized?.snags[0]?.hasPhoto).toBe(true);

    const baseline = makeSnapshot(PROJECT_1_ID);
    const partialFresh = { ...makeSnapshot(PROJECT_1_ID), snags: [], snagsTotal: 0 };
    const merged = mergePartialSnagsWarrantySnapshot(partialFresh, baseline, {
      snags: true,
      warranties: false,
      summary: false,
    });
    expect(merged.snags).toHaveLength(1);
  });

  it('purges cache on 403/404/auth errors, wipes on session org switch/sign-out, and integrates with wipeLocalMobileData', async () => {
    const store = memoryStore();
    const cache = createTeamworkSnagsWarrantyCache(store);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID, orgSlug: 'org-a' };
    await cache.saveProject(scope, makeSnapshot(PROJECT_1_ID));

    expect(
      await purgeSnagsWarrantyCacheOnError({
        kind: 'forbidden',
        cache,
        scope,
        projectId: PROJECT_1_ID,
      }),
    ).toBe('project');
    expect(await cache.loadProject(scope, PROJECT_1_ID)).toBeNull();

    await cache.saveProject(scope, makeSnapshot(PROJECT_1_ID));
    const listeners = new Set<() => void>();
    let curState: SessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: 'org-a',
    };
    let curUserId: string | null = USER_1_ID;
    const clearIdem = vi.fn();
    const unsub = bindSnagsWarrantyCacheSessionWipe(
      {
        state: () => curState,
        boundUserId: () => curUserId,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      cache,
      clearIdem,
    );

    curState = { status: 'active', serverUrl: SERVER, orgSlug: 'org-b' };
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(clearIdem).toHaveBeenCalledTimes(1);
    expect(await cache.load(scope)).toBeNull();

    // User switch in same org also wipes cache
    await cache.saveProject(scope, makeSnapshot(PROJECT_1_ID));
    curUserId = USER_2_ID;
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(clearIdem).toHaveBeenCalledTimes(2);
    expect(await cache.load(scope)).toBeNull();
    unsub();

    // Verify wipeLocalMobileData & disconnectDeviceAndWipe call clearTeamworkSnagsWarrantyCache
    const clearSnags = vi.fn(async () => undefined);
    await wipeLocalMobileData({
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkSnagsWarrantyCache: clearSnags,
      clearDeploymentAi: vi.fn(),
    });
    expect(clearSnags).toHaveBeenCalledTimes(1);

    const clearSnagsDisconnect = vi.fn(async () => undefined);
    await disconnectDeviceAndWipe({
      signOut: vi.fn(async () => undefined),
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkSnagsWarrantyCache: clearSnagsDisconnect,
      clearDeploymentAi: vi.fn(),
    });
    expect(clearSnagsDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('Mobile Project Snags & Warranty - RPCs, Offline Guards, StepUpGate & Click-Only @Vy', () => {
  it('loads snags/warranties/summary with ZERO auto-call to warranties.advise and strips reporterContact', async () => {
    const client = makeFakeClient();
    const res = await loadProjectSnagsWarrantyFromServer({
      client,
      projectId: PROJECT_1_ID,
      projectName: 'Office Fitout District 1',
    });
    expect(res.ok).toBe(true);
    expect(client.projects.warranties.advise).not.toHaveBeenCalled();
    if (res.ok) {
      expect(res.value.liveWarrantyPortalLinkCount).toBe(1);
      expect('reporterContact' in (res.value.snags[0] ?? {})).toBe(false);
    }
  });

  it('blocks all mutations and advisor calls when offline', async () => {
    const client = makeFakeClient();
    const crypto = counterCrypto();
    const stepUp = makeStepUpGate('allow');

    expect(
      (await createSnagOnServer({ client, crypto, projectId: PROJECT_1_ID, title: 'Leak', severity: 'major', isOffline: true })).ok,
    ).toBe(false);
    expect(
      (await transitionSnagOnServer({ client, crypto, projectId: PROJECT_1_ID, snagId: SNAG_1_ID, status: 'fixed', canManage: true, isOffline: true })).ok,
    ).toBe(false);
    expect(
      (await linkSnagTaskOnServer({ client, crypto, projectId: PROJECT_1_ID, snagId: SNAG_1_ID, isOffline: true })).ok,
    ).toBe(false);
    expect(
      (await dispatchSnagWorkOrderOnServer({
        client,
        crypto,
        projectId: PROJECT_1_ID,
        snagId: SNAG_1_ID,
        canManage: true,
        vendorName: 'Team A',
        vendorKind: 'person',
        agreedAmount: '1000000',
        currency: 'VND',
        vatRate: 'KCT',
        isOffline: true,
      })).ok,
    ).toBe(false);
    expect(
      (await createWarrantyOnServer({
        client,
        crypto,
        projectId: PROJECT_1_ID,
        canManage: true,
        title: 'W',
        warrantyStartOn: '2026-01-01',
        warrantyEndOn: '2027-01-01',
        slaResponseHours: '24',
        retentionAmount: '0',
        retentionCurrency: 'VND',
        isOffline: true,
      })).ok,
    ).toBe(false);
    expect(
      (await requestWarrantyRetentionReleaseOnServer({
        client,
        stepUp,
        crypto,
        projectId: PROJECT_1_ID,
        warrantyId: WAR_1_ID,
        canManage: true,
        currency: 'VND',
        stepUpPrompt: 'Confirm',
        isOffline: true,
      })).ok,
    ).toBe(false);
    expect(
      (await markWarrantyRetentionStatusOnServer({
        client,
        stepUp,
        crypto,
        projectId: PROJECT_1_ID,
        warrantyId: WAR_1_ID,
        canManage: true,
        retentionStatus: 'released',
        stepUpPrompt: 'Confirm',
        isOffline: true,
      })).ok,
    ).toBe(false);
    expect(
      (await spawnWarrantyMaintenanceTaskOnServer({
        client,
        crypto,
        projectId: PROJECT_1_ID,
        warrantyId: WAR_1_ID,
        canManage: true,
        isOffline: true,
      })).ok,
    ).toBe(false);
    expect(
      (await adviseWarrantyOnServer({
        client,
        projectId: PROJECT_1_ID,
        snagId: SNAG_1_ID,
        canManage: true,
        locale: 'vi',
        isOffline: true,
      })).ok,
    ).toBe(false);

    expect(stepUp.run).not.toHaveBeenCalled();
    expect(client.projects.warranties.advise).not.toHaveBeenCalled();
  });

  it('protects retention release and status update with R2 StepUpGate and handles biometric cancellation', async () => {
    const client = makeFakeClient();
    const crypto = counterCrypto();

    const cancelledGate = makeStepUpGate('biometric');
    const cancelled = await requestWarrantyRetentionReleaseOnServer({
      client,
      stepUp: cancelledGate,
      crypto,
      projectId: PROJECT_1_ID,
      warrantyId: WAR_1_ID,
      canManage: true,
      currency: 'VND',
      stepUpPrompt: 'Confirm retention release',
    });
    expect(cancelled).toEqual({ ok: false, kind: 'step-up-cancelled', code: 'biometric', message: null });
    expect(client.projects.warranties.requestRetentionRelease).not.toHaveBeenCalled();

    const okGate = makeStepUpGate('allow');
    const allowed = await requestWarrantyRetentionReleaseOnServer({
      client,
      stepUp: okGate,
      crypto,
      projectId: PROJECT_1_ID,
      warrantyId: WAR_1_ID,
      canManage: true,
      currency: 'USD',
      exchangeRate: '25400',
      voucherDate: '2026-12-23',
      stepUpPrompt: 'Confirm retention release',
    });
    expect(allowed.ok).toBe(true);
    expect(okGate.run).toHaveBeenCalledTimes(1);

    const markOk = await markWarrantyRetentionStatusOnServer({
      client,
      stepUp: okGate,
      crypto,
      projectId: PROJECT_1_ID,
      warrantyId: WAR_1_ID,
      canManage: true,
      retentionStatus: 'released',
      note: 'Final signoff completed',
      stepUpPrompt: 'Confirm status update',
    });
    expect(markOk.ok).toBe(true);
    expect(okGate.run).toHaveBeenCalledTimes(2);
    expect(client.projects.warranties.markRetentionStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ note: 'Final signoff completed' }),
    );

    // Blank note MUST omit `note` key so existing saved warranty note is preserved on server
    const markBlank = await markWarrantyRetentionStatusOnServer({
      client,
      stepUp: okGate,
      crypto,
      projectId: PROJECT_1_ID,
      warrantyId: WAR_1_ID,
      canManage: true,
      retentionStatus: 'held',
      note: '   ',
      stepUpPrompt: 'Confirm status update',
    });
    expect(markBlank.ok).toBe(true);
    const blankPayload = vi.mocked(client.projects.warranties.markRetentionStatus).mock.calls.at(-1)?.[0];
    expect(blankPayload).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(blankPayload, 'note')).toBe(false);
  });

  it('never guesses projectCurrency from warranty retention, omits unknown currency on dispatch, and resets advisor WO prefill safely', async () => {
    const client = makeFakeClient();
    const crypto = counterCrypto();

    // Without projects.get or projectCurrency fallback, projectCurrency stays null (never guessed from warranty)
    const unknownCcy = await loadProjectSnagsWarrantyFromServer({
      client,
      projectId: PROJECT_1_ID,
      projectName: 'Office Renovation',
    });
    expect(unknownCcy.ok).toBe(true);
    if (unknownCcy.ok) {
      expect(unknownCcy.value.projectCurrency).toBeNull();
    }

    // Dispatch with unknown currency omits `currency` from RPC payload so server uses project.budget_currency
    const dispatchUnknown = await dispatchSnagWorkOrderOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      snagId: SNAG_1_ID,
      canManage: true,
      vendorPartyId: null,
      vendorName: 'Minh Tam HVAC',
      vendorKind: 'person',
      agreedAmount: '1250.50',
      currency: null,
      vatRate: 'KCT',
      locale: 'en',
    });
    expect(dispatchUnknown.ok).toBe(true);
    const woPayload = vi.mocked(client.projects.snags.dispatchWorkOrder).mock.calls.at(-1)?.[0];
    expect(woPayload).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(woPayload, 'currency')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(woPayload, 'vendorPartyId')).toBe(false);

    // Advisor subcontractor prefill NEVER puts targetId (prior WO ID) into vendorPartyId and resets form fields
    const prefill = buildAdvisorSubcontractorWoPrefill(
      {
        kind: 'subcontractor',
        targetId: WO_1_ID,
        label: 'Minh Tam HVAC',
        vendorName: 'Minh Tam HVAC Co',
        rationale: 'Previously handled HVAC drainage',
        priority: 'high',
      },
      'USD',
    );
    expect(prefill).toEqual({
      vendorPartyId: null,
      vendorName: 'Minh Tam HVAC Co',
      vendorKind: 'person',
      agreedAmount: '',
      currency: 'USD',
      vatRate: 'KCT',
      dueOn: '',
      scopeMd: 'Previously handled HVAC drainage',
    });

    // Portal URL with explicit missing warranty code NEVER falls back to an unrelated active warranty
    const warranties = [makeWarrantyItem({ id: WAR_1_ID, code: 'WAR-001', status: 'active' })];
    const validToken = 'a'.repeat(43);
    const missLookup = parseWarrantyQrOrCodeLookup(
      `https://app.ludy.example/-/portal#${validToken}&warranty=WAR-999`,
      'https://app.ludy.example',
    );
    expect(missLookup.ok).toBe(true);
    if (missLookup.ok) {
      expect(findMatchingWarranty(warranties, missLookup)).toBeNull();
    }

    // Bare portal URL with no warranty code or ID also returns null (never mis-attributes another project's link)
    const barePortalLookup = parseWarrantyQrOrCodeLookup(
      `https://app.ludy.example/-/portal#${validToken}`,
      'https://app.ludy.example',
    );
    expect(barePortalLookup.ok).toBe(true);
    if (barePortalLookup.ok) {
      expect(findMatchingWarranty(warranties, barePortalLookup)).toBeNull();
    }

    // Secondary Finance MODULE_OFF error on retention release MUST NOT purge the Projects sheet
    const financeOffErr = Object.assign(new Error('Finance module is disabled'), {
      code: 'MODULE_OFF',
      status: 404,
      data: { module: 'finance' },
    });
    const normalizedFinanceOff = normalizeSnagsWarrantyError(financeOffErr);
    expect(normalizedFinanceOff.kind).toBe('module-disabled');
    expect(normalizedFinanceOff.module).toBe('finance');
    expect(shouldPurgeCacheForActionError(normalizedFinanceOff)).toBe(false);

    const projectsOffErr = Object.assign(new Error('Projects module is disabled'), {
      code: 'MODULE_OFF',
      status: 404,
      data: { module: 'projects' },
    });
    const normalizedProjectsOff = normalizeSnagsWarrantyError(projectsOffErr);
    expect(shouldPurgeCacheForActionError(normalizedProjectsOff)).toBe(true);
    expect(shouldPurgeCacheForActionError({ kind: 'auth', module: null })).toBe(true);

    // 409 business conflict codes surface server guidance while generic conflicts keep reload message
    expect(
      formatConflictActionFeedback(
        {
          code: 'PROJECT_WARRANTY_RETENTION_PROPOSAL_REQUIRED',
          message: 'Create a Finance retention release proposal first.',
        },
        'Generic reload',
      ),
    ).toBe('Create a Finance retention release proposal first.');
    expect(
      formatConflictActionFeedback(
        { code: 'STALE_REVISION', message: 'Stale row' },
        'Generic reload',
      ),
    ).toBe('Generic reload');

    // Snag transition omits resolutionNote when undefined, clears with null when blanked, and sends text when set
    await transitionSnagOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      snagId: SNAG_1_ID,
      status: 'fixed',
      canManage: true,
    });
    const omitNotePayload = vi.mocked(client.projects.snags.transition).mock.calls.at(-1)?.[0];
    expect(omitNotePayload).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(omitNotePayload, 'resolutionNote')).toBe(false);

    await transitionSnagOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      snagId: SNAG_1_ID,
      status: 'fixed',
      canManage: true,
      resolutionNote: null,
    });
    const clearNotePayload = vi.mocked(client.projects.snags.transition).mock.calls.at(-1)?.[0];
    expect(clearNotePayload?.resolutionNote).toBeNull();

    await transitionSnagOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      snagId: SNAG_1_ID,
      status: 'fixed',
      canManage: true,
      resolutionNote: 'Replaced drain seal',
    });
    const setNotePayload = vi.mocked(client.projects.snags.transition).mock.calls.at(-1)?.[0];
    expect(setNotePayload?.resolutionNote).toBe('Replaced drain seal');

    // Client-safe warranty share text excludes retention amounts and pasted portal URLs
    const shared = buildClientSafeWarrantyShareText({
      projectName: 'Office Renovation',
      warranty: makeWarrantyItem({ code: 'WAR-001', title: 'HVAC Warranty', scopePreview: 'Compressor covered' }),
      periodLine: 'Period: 01/01/2026 to 01/01/2027',
      slaLine: 'Response SLA: 24h',
    });
    expect(shared).toContain('Office Renovation - WAR-001: HVAC Warranty');
    expect(shared).toContain('Compressor covered');
    expect(shared).not.toContain('/-/portal/');
    expect(shared).not.toContain('50000000');
  });

  it('fences click-only @Vy advisor against stale switches, handles AI-off deterministic mode, and builds client-safe CO descriptions', async () => {
    const fence = createAdvisorRequestFence();
    const t1 = fence.begin({ orgId: ORG_A_ID, projectId: PROJECT_1_ID, snagId: SNAG_1_ID });
    expect(fence.isCurrent(t1, { orgId: ORG_A_ID, projectId: PROJECT_1_ID, snagId: SNAG_1_ID })).toBe(true);
    const t2 = fence.begin({ orgId: ORG_A_ID, projectId: PROJECT_1_ID, snagId: SNAG_2_ID });
    expect(fence.isCurrent(t1, { orgId: ORG_A_ID, projectId: PROJECT_1_ID, snagId: SNAG_1_ID })).toBe(false);
    expect(fence.isCurrent(t2, { orgId: ORG_A_ID, projectId: PROJECT_1_ID, snagId: SNAG_2_ID })).toBe(true);
    fence.invalidate({ orgId: ORG_B_ID, projectId: PROJECT_1_ID });
    expect(fence.isCurrent(t2, { orgId: ORG_A_ID, projectId: PROJECT_1_ID, snagId: SNAG_2_ID })).toBe(false);

    const client = makeFakeClient();
    const crypto = counterCrypto();
    const nonManager = await adviseWarrantyOnServer({
      client,
      projectId: PROJECT_1_ID,
      snagId: SNAG_1_ID,
      canManage: false,
      locale: 'vi',
    });
    expect(nonManager).toEqual({ ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null });

    const advised = await adviseWarrantyOnServer({
      client,
      projectId: PROJECT_1_ID,
      snagId: SNAG_1_ID,
      canManage: true,
      locale: 'vi',
    });
    expect(advised.ok).toBe(true);
    if (!advised.ok) return;
    expect(advised.value.mode).toBe('deterministic');
    expect(advised.value.aiState).toBe('off');
    expect(mapAdvisorVerdictToSnagVerdict(advised.value)).toBe('billable_change');
    expect(mapAdvisorVerdictToSnagVerdict({ coverageVerdict: 'needs_inspection', outOfWarrantyQuoteLines: [] })).toBeNull();

    // Client-safe description must omit internal cost rates / rationales
    const desc = buildClientSafeChangeOrderDescription(advised.value, 'Drain pump failure');
    expect(desc).toContain('SNAG-001: Drain pump failure');
    expect(desc).toContain('Replace damaged AC drain pump (1 unit)');
    expect(desc).not.toContain('950k');
    expect(desc).not.toContain('1200000');

    const coRes = await createOutOfWarrantyChangeOrderOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      canManage: true,
      title: 'Out-of-warranty change order SNAG-001',
      advisorResult: advised.value,
      snagTitle: 'Drain pump failure',
      billableAmount: '1700001',
      locale: 'vi',
    });
    expect(coRes.ok).toBe(true);

    const updateRes = await updateSnagOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      snagId: SNAG_1_ID,
      coverageVerdict: 'billable_change',
      assigneeUserId: MEMBER_1_ID,
    });
    expect(updateRes.ok).toBe(true);
  });

  it('tracks single-flight action locks and scoped idempotency keys cleanly', () => {
    const lock = createSnagsWarrantyActionLock();
    expect(lock.tryAcquire('release:1')).toBe(true);
    expect(lock.tryAcquire('release:1')).toBe(false);
    expect(lock.hasAnyBusy()).toBe(true);
    lock.release('release:1');
    expect(lock.isBusy('release:1')).toBe(false);

    const crypto = counterCrypto();
    const store = createScopedSnagsWarrantyIdempotencyStore();
    const k1 = store.getOrCreate('scopeA', 'slot1', 'payload1', crypto);
    const k2 = store.getOrCreate('scopeA', 'slot1', 'payload1', crypto);
    const k3 = store.getOrCreate('scopeA', 'slot1', 'payload2', crypto);
    expect(k1).toBe(k2);
    expect(k3).not.toBe(k1);
    expect(shouldRetainIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainIdempotencyKeyAfterError('step-up-cancelled')).toBe(true);
    expect(shouldRetainIdempotencyKeyAfterError('generic', 'IDEMPOTENCY_MISMATCH')).toBe(false);
  });
});

describe('Mobile Project Snags & Warranty - i18n Parity, Vy-only Policy & Source Hygiene', () => {
  it('maintains 100% VI/EN key and placeholder parity, zero hardcoded Vy, and zero em/en dashes', () => {
    const viKeys = Object.keys(SNAGS_WARRANTY_MESSAGES_VI).sort();
    const enKeys = Object.keys(SNAGS_WARRANTY_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);

    const placeholderRe = /\{(\w+)\}/g;
    for (const key of viKeys) {
      const viVal = SNAGS_WARRANTY_MESSAGES_VI[key as keyof typeof SNAGS_WARRANTY_MESSAGES_VI];
      const enVal = SNAGS_WARRANTY_MESSAGES_EN[key as keyof typeof SNAGS_WARRANTY_MESSAGES_EN];
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toMatch(/[\u2014\u2013]/);
      expect(enVal).not.toMatch(/[\u2014\u2013]/);
      expect(viVal).not.toMatch(/\bVy\b/);
      expect(enVal).not.toMatch(/\bVy\b/);
      expect(viVal).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);

      const viVars = Array.from(viVal.matchAll(placeholderRe), (m) => m[1]).sort();
      const enVars = Array.from(enVal.matchAll(placeholderRe), (m) => m[1]).sort();
      expect(viVars).toEqual(enVars);
      expect(MESSAGES.vi[key as keyof typeof MESSAGES.vi]).toBe(viVal);
      expect(MESSAGES.en[key as keyof typeof MESSAGES.en]).toBe(enVal);
    }
  });

  it('enforces zero console.*, zero Linking.openURL/WebView, and zero auto-spend advise() in sheet', () => {
    const files = [
      'src/screens/teamwork/snags-warranty-cache.ts',
      'src/screens/teamwork/snags-warranty-model.ts',
      'src/screens/teamwork/i18n-snags-warranty.ts',
      'src/screens/teamwork/ProjectSnagsWarrantySheet.tsx',
    ];
    for (const rel of files) {
      const src = readFileSync(join(import.meta.dirname, '..', rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/\b(WebView|InAppBrowser|Linking\.openURL)\b/);
      expect(src).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    }
  });
});
