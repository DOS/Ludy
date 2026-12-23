// SPDX-License-Identifier: AGPL-3.0-only
// Unit, contract-sync, security, hygiene, touch-target, #1210, and i18n tests for
// Stage 41 S41-4 (issue #11947): Mobile Quick-Add + Share Magic Link, Missing-Docs Badges,
// 1-Tap Approve/Reject Review Cards, Ops Pulse Watches, and 5-Trigger Cache/PII Wipe.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { createSharePort } from '../src/platform/share.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_SELF_ONBOARDING_MESSAGES } from '../src/screens/hr/i18n-self-onboarding.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  HR_OPS_PILLS,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  approveSelfOnboardingInvite,
  createQuickAddEmployee,
  createSelfOnboardingInvite,
  loadHrSelfOnboardingEmployees,
  loadHrSelfOnboardingInvites,
  loadPendingSelfOnboardingInvitesForEmployee,
  loadSubmittedSelfOnboardingInvites,
  quickAddEmployeeAndGenerateLink,
  rejectSelfOnboardingInvite,
  revealSelfOnboardingInviteDetail,
  revokeSelfOnboardingInvite,
  verifyAmbiguousEmployeeAdd,
} from '../src/screens/hr/self-onboarding-actions.ts';
import {
  buildEmployeeRosterListInput,
  buildPreboardingShareUrl,
  buildQuickAddEmployeeInput,
  buildSelfOnboardingInviteCreateInput,
  buildSelfOnboardingInviteListInput,
  canCommitVolatileSecretWrite,
  canManageHrSelfOnboarding,
  canReviewSelfOnboardingInvite,
  canRevokeSelfOnboardingInvite,
  classifyAmbiguousEmployeeMatches,
  classifySelfOnboardingError,
  dependentRelationshipLabelKey,
  filterPendingSelfOnboardingInvites,
  filterSubmittedSelfOnboardingInvites,
  findMatchingEmployeesByDisplayName,
  formatPreboardingShareMessage,
  getVisibleMaskedIndicators,
  HR_PREBOARDING_PAGE_PATH,
  HR_SELF_ONBOARDING_QUERY_PREFIX,
  HR_SELF_ONBOARDING_ROSTER_FILTERS,
  HR_SELF_ONBOARDING_ROSTER_PREVIEW_LIMIT,
  HR_SELF_ONBOARDING_VERIFY_LIMIT,
  hrSelfOnboardingEmployeesQueryKey,
  hrSelfOnboardingInvitesQueryKey,
  hrSelfOnboardingPendingInvitesQueryKey,
  hrSelfOnboardingScopeKey,
  isAmbiguousEmployeeAddFailure,
  isPendingSelfOnboardingInviteExpired,
  matchesEmployeeRosterFilter,
  normalizeQuickAddWage,
  parseFixedTermMonths,
  payrollBlockingFieldLabelKey,
  profileDocMissingLabelKey,
  purgeSelfOnboardingQueries,
  purgeSelfOnboardingQueriesForTrigger,
  resolveEmployeeCompletenessView,
  SELF_ONBOARDING_CACHE_PURGE_TRIGGERS,
  selfOnboardingFailureMessageKey,
  shouldShowVnRegionField,
  wipeSelfOnboardingSecretsOnly,
  wipeSelfOnboardingVolatileState,
  type HrEmployeeSummary,
  type HrPreboardingInviteDetail,
  type HrPreboardingInviteSummary,
  type SelfOnboardingVolatileState,
} from '../src/screens/hr/self-onboarding-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrStage41ContractExports {
  zHrEmployeeAdd: ContractSchema;
  zHrEmployeeList: ContractSchema;
  zHrPreboardingInviteCreate: ContractSchema;
  zHrPreboardingInviteList: ContractSchema;
  zHrPreboardingInviteRef: ContractSchema;
  zHrPreboardingInviteApprove: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const EMP_ID_1 = '00000000-0000-4000-8000-000000041001';
const EMP_ID_2 = '00000000-0000-4000-8000-000000041002';
const LEGAL_ENTITY_ID = '00000000-0000-4000-8000-000000041003';
const INVITE_ID_1 = '00000000-0000-4000-8000-000000041004';
const INVITE_ID_2 = '00000000-0000-4000-8000-000000041005';
const USER_OWNER_ID = '00000000-0000-4000-8000-000000041006';
const VALID_TOKEN = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno12';

function resolvePackageEntry(packageRelDir: string): string {
  const pkgDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const relEntry =
    typeof rootExport === 'string'
      ? rootExport
      : (rootExport?.import ?? rootExport?.default ?? pkg.main ?? 'src/index.ts');
  return pathToFileURL(join(pkgDir, relEntry)).href;
}

function makeEmployeeSummary(overrides?: Partial<HrEmployeeSummary>): HrEmployeeSummary {
  return {
    id: EMP_ID_1,
    legalEntityId: LEGAL_ENTITY_ID,
    displayName: 'Nguyen Minh Anh',
    departmentId: null,
    departmentName: 'Kinh doanh',
    jobTitle: 'Nhan vien kinh doanh',
    linkedUserId: null,
    linkedMemberName: null,
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    current: {
      id: EMP_ID_2,
      effectiveFrom: '2026-12-01',
      contractType: 'indefinite',
      region: 'I',
      baseWage: '15000000',
      payFunction: 'admin',
      payBasis: 'monthly',
      hourlyRate: null,
      pieceRate: null,
      scheduledHoursPerDay: null,
      taxResident: true,
      contractForm: null,
      termMonths: null,
      contractEndOn: null,
      fixedTermSequence: null,
      probationRoleTier: null,
      probationEndOn: null,
      probationWage: null,
    },
    hasIdentityNumber: false,
    hasAccountNumber: false,
    contractAlerts: [],
    completenessDone: 2,
    completenessTotal: 8,
    payrollBlockingMissing: ['nationalId', 'bankPayout', 'taxCode', 'insuranceNumber'],
    profileDocsMissing: ['birthDate', 'tax_commitment_08'],
    latestSelfOnboardingStatus: 'pending',
    latestSelfOnboardingInviteId: INVITE_ID_1,
    ...overrides,
  };
}

function makeInviteSummary(
  overrides?: Partial<HrPreboardingInviteSummary>,
): HrPreboardingInviteSummary {
  return {
    id: INVITE_ID_1,
    legalEntityId: LEGAL_ENTITY_ID,
    candidateId: null,
    jobOfferId: null,
    employeeId: EMP_ID_1,
    status: 'submitted',
    inviteKind: 'employee_self_onboarding',
    requestedFields: ['nationalId', 'taxCode', 'bankPayout'],
    displayName: 'Nguyen Minh Anh',
    email: 'anh@example.com',
    phone: '0909123456',
    jobTitle: 'Nhan vien kinh doanh',
    expectedStartDate: '2026-12-20',
    welcomeNote: null,
    bankCode: 'VCB',
    bankName: 'Vietcombank',
    bankRoutingCode: null,
    hasEmergencyContact: true,
    hasNationalId: true,
    hasTaxCode: true,
    hasInsuranceNumber: false,
    hasBankAccount: true,
    dependentsCount: 1,
    pdplConsentAt: '2026-12-20T09:00:00Z',
    pdplNoticeVersion: '2026-pdpl-v1',
    expiresAt: '2026-12-27T09:00:00Z',
    submittedAt: '2026-12-20T10:15:00Z',
    reviewedAt: null,
    createdAt: '2026-12-20T08:00:00Z',
    ...overrides,
  };
}

function makeInviteDetail(
  overrides?: Partial<HrPreboardingInviteDetail>,
): HrPreboardingInviteDetail {
  return {
    ...makeInviteSummary(),
    address: '123 Le Loi, Q1, TP.HCM',
    emergencyContact: 'Tran Binh - 0912345678',
    birthDate: '1995-04-12',
    nationalId: '079095001234',
    taxCode: '8123456789',
    insuranceNumber: '7912345679',
    bankAccount: '0071001234567',
    dependents: [],
    ...overrides,
  };
}

describe('Stage 41 S41-4: RBAC, VN vs Global Quick-Add, Share/Copy & Retry-Without-Duplicate', () => {
  it('strictly gates management actions to owner/admin and refuses member/viewer with zero RPC calls', async () => {
    expect(canManageHrSelfOnboarding('owner')).toBe(true);
    expect(canManageHrSelfOnboarding('admin')).toBe(true);
    expect(canManageHrSelfOnboarding('member')).toBe(false);
    expect(canManageHrSelfOnboarding('viewer')).toBe(false);

    const addSpy = vi.fn();
    const listEmpSpy = vi.fn();
    const listInvSpy = vi.fn();
    const createInvSpy = vi.fn();
    const getInvSpy = vi.fn();
    const approveInvSpy = vi.fn();
    const rejectInvSpy = vi.fn();
    const revokeInvSpy = vi.fn();

    const fakeClient = {
      hr: {
        payroll: { employees: { add: addSpy, list: listEmpSpy } },
        preboarding: {
          list: listInvSpy,
          create: createInvSpy,
          get: getInvSpy,
          approve: approveInvSpy,
          reject: rejectInvSpy,
          revoke: revokeInvSpy,
        },
      },
    } as unknown as LudyClient;

    for (const deniedRole of ['member', 'viewer'] as const) {
      expect(await loadHrSelfOnboardingEmployees({ client: fakeClient }, 'all', deniedRole)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await loadHrSelfOnboardingInvites({ client: fakeClient }, deniedRole)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await loadSubmittedSelfOnboardingInvites({ client: fakeClient }, deniedRole)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(
        await loadPendingSelfOnboardingInvitesForEmployee(
          { client: fakeClient },
          EMP_ID_1,
          deniedRole,
        ),
      ).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(
        await createQuickAddEmployee(
          { client: fakeClient },
          { displayName: 'Test', baseWage: '10000000' },
          deniedRole,
        ),
      ).toEqual({ ok: false, reason: 'forbidden' });
      expect(
        await createSelfOnboardingInvite({ client: fakeClient }, { employeeId: EMP_ID_1 }, deniedRole),
      ).toEqual({ ok: false, reason: 'forbidden' });
      expect(
        await quickAddEmployeeAndGenerateLink(
          { client: fakeClient },
          {
            serverUrl: 'https://api.ludy.vn',
            draft: { displayName: 'Test', baseWage: '10000000' },
          },
          deniedRole,
        ),
      ).toEqual({ ok: false, reason: 'forbidden', employeeId: null, employeeCreated: false });
      expect(await revealSelfOnboardingInviteDetail({ client: fakeClient }, INVITE_ID_1, deniedRole)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await approveSelfOnboardingInvite({ client: fakeClient }, INVITE_ID_1, deniedRole)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await rejectSelfOnboardingInvite({ client: fakeClient }, INVITE_ID_1, deniedRole)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
      expect(await revokeSelfOnboardingInvite({ client: fakeClient }, INVITE_ID_1, deniedRole)).toEqual({
        ok: false,
        reason: 'forbidden',
      });
    }

    expect(addSpy).not.toHaveBeenCalled();
    expect(listEmpSpy).not.toHaveBeenCalled();
    expect(listInvSpy).not.toHaveBeenCalled();
    expect(createInvSpy).not.toHaveBeenCalled();
    expect(getInvSpy).not.toHaveBeenCalled();
    expect(approveInvSpy).not.toHaveBeenCalled();
    expect(rejectInvSpy).not.toHaveBeenCalled();
    expect(revokeInvSpy).not.toHaveBeenCalled();
  });

  it('localizes Quick-Add for VN vs Global orgs and normalizes decimal wage strings accurately', () => {
    expect(shouldShowVnRegionField('vn')).toBe(true);
    expect(shouldShowVnRegionField('global')).toBe(false);

    expect(normalizeQuickAddWage('15.000.000', 'vi')).toBe('15000000');
    expect(normalizeQuickAddWage('500.000', 'vi')).toBe('500000');
    expect(normalizeQuickAddWage('4.500,50', 'vi')).toBe('4500.50');
    expect(normalizeQuickAddWage('4,500', 'en')).toBe('4500');
    expect(normalizeQuickAddWage('4,500.50', 'en')).toBe('4500.50');
    expect(normalizeQuickAddWage('12.3456', 'en')).toBe('12.3456');
    // Ambiguous single separator + 3 digits that disagrees with locale grouping is rejected
    expect(normalizeQuickAddWage('500.000', 'en')).toBeNull();
    expect(normalizeQuickAddWage('4,500', 'vi')).toBeNull();
    expect(normalizeQuickAddWage('-500', 'en')).toBeNull();
    expect(normalizeQuickAddWage('12.34567', 'en')).toBeNull();
    expect(normalizeQuickAddWage('abc', 'vi')).toBeNull();

    // Impossible calendar date is rejected client-side
    expect(
      buildQuickAddEmployeeInput(
        {
          displayName: 'Invalid Date Staff',
          baseWage: '15000000',
          effectiveFrom: '2026-02-31',
          localizationPack: 'vn',
        },
        'vi',
      ),
    ).toEqual({ ok: false, reason: 'validation-date' });

    // Fixed-term contracts MUST specify termMonths (1..36); missing or invalid term is rejected
    expect(parseFixedTermMonths('12')).toBe(12);
    expect(parseFixedTermMonths('1')).toBe(1);
    expect(parseFixedTermMonths('36')).toBe(36);
    expect(parseFixedTermMonths('')).toBeNull();
    expect(parseFixedTermMonths('0')).toBeNull();
    expect(parseFixedTermMonths('37')).toBeNull();
    expect(parseFixedTermMonths('12.5')).toBeNull();

    expect(
      buildQuickAddEmployeeInput(
        {
          displayName: 'Missing Term Staff',
          baseWage: '15000000',
          effectiveFrom: '2026-12-20',
          contractType: 'fixed_term',
          localizationPack: 'vn',
        },
        'vi',
      ),
    ).toEqual({ ok: false, reason: 'validation-term' });

    const vnBuilt = buildQuickAddEmployeeInput(
      {
        displayName: 'Tran Minh Tam',
        jobTitle: 'Ke toan vien',
        phone: '0909123456',
        baseWage: '18.500.000',
        effectiveFrom: '2026-12-20',
        contractType: 'fixed_term',
        termMonths: '12',
        region: 'II',
        localizationPack: 'vn',
      },
      'vi',
    );
    expect(vnBuilt.ok).toBe(true);
    if (vnBuilt.ok) {
      expect(vnBuilt.payload.employment.region).toBe('II');
      expect(vnBuilt.payload.employment.baseWage).toBe('18500000');
      expect(vnBuilt.payload.employment.contractType).toBe('fixed_term');
      expect(vnBuilt.payload.employment.termMonths).toBe(12);
    }

    // Global org hides VN region selector and always sends region: 'I' silently
    const globalBuilt = buildQuickAddEmployeeInput(
      {
        displayName: 'Alex Mercer',
        jobTitle: 'Account Manager',
        baseWage: '4,800.75',
        effectiveFrom: '2026-12-20',
        contractType: 'indefinite',
        region: 'IV',
        localizationPack: 'global',
      },
      'en',
    );
    expect(globalBuilt.ok).toBe(true);
    if (globalBuilt.ok) {
      expect(globalBuilt.payload.employment.region).toBe('I');
      expect(globalBuilt.payload.employment.baseWage).toBe('4800.75');
    }

    // Validation guards
    expect(buildQuickAddEmployeeInput({ displayName: '   ', baseWage: '100' }, 'en')).toEqual({
      ok: false,
      reason: 'validation-name',
    });
    expect(buildQuickAddEmployeeInput({ displayName: 'Alex', baseWage: '-1' }, 'en')).toEqual({
      ok: false,
      reason: 'validation-wage',
    });
    expect(
      buildQuickAddEmployeeInput(
        { displayName: 'Alex', baseWage: '100', effectiveFrom: '20-12-2026' },
        'en',
      ),
    ).toEqual({ ok: false, reason: 'validation-date' });
    expect(
      buildQuickAddEmployeeInput({ displayName: 'Alex', baseWage: '100', phone: '12' }, 'en'),
    ).toEqual({ ok: false, reason: 'validation-phone' });
  });

  it('builds strict fragment-only capability URLs and shares/copies via createSharePort', async () => {
    const cloudUrl = buildPreboardingShareUrl(
      'https://api.ludy.vn',
      { path: `${HR_PREBOARDING_PAGE_PATH}#${VALID_TOKEN}`, token: VALID_TOKEN },
      { policy: { kind: 'cloud', url: 'https://api.ludy.vn' } },
    );
    expect(cloudUrl).toBe(`https://app.ludy.vn/-/preboard#${VALID_TOKEN}`);

    const selfHostedUrl = buildPreboardingShareUrl(
      'https://ludy.acme.vn',
      { token: VALID_TOKEN },
      { policy: { kind: 'custom' } },
    );
    expect(selfHostedUrl).toBe(`https://ludy.acme.vn/-/preboard#${VALID_TOKEN}`);

    // Rejects disallowed server policy, query-string tokens, or mismatched path/token
    expect(
      buildPreboardingShareUrl(
        'https://evil.example.com',
        { token: VALID_TOKEN },
        { policy: { kind: 'cloud', url: 'https://api.ludy.vn' } },
      ),
    ).toBeNull();
    expect(
      buildPreboardingShareUrl('https://api.ludy.vn', {
        path: `/-/preboard?token=${VALID_TOKEN}`,
      }),
    ).toBeNull();
    expect(
      buildPreboardingShareUrl('https://api.ludy.vn', {
        path: `/-/preboard#${VALID_TOKEN}`,
        token: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
      }),
    ).toBeNull();

    let copied = '';
    let sharedPayload: { title?: string; message: string } | null = null;
    const sharePort = createSharePort({
      setClipboardString: (text) => {
        copied = text;
      },
      openShareSheet: async (content) => {
        sharedPayload = content;
        return { action: 'sharedAction' };
      },
      dismissedAction: 'dismissedAction',
    });

    const trEn = createTranslator('en');
    const msg = formatPreboardingShareMessage({
      displayName: 'Alex Mercer',
      url: cloudUrl!,
      translate: trEn,
    });
    expect(msg).toContain('Alex Mercer');
    expect(msg).toContain(cloudUrl!);

    expect(await sharePort.copyText(cloudUrl!)).toBe(true);
    expect(copied).toBe(cloudUrl!);
    expect(await sharePort.shareText({ title: 'Onboarding', message: msg })).toBe('shared');
    expect(sharedPayload).toEqual({ title: 'Onboarding', message: msg });
  });

  it('preserves created employeeId on invite failure so retry generates only the link without duplicating employee', async () => {
    const addSpy = vi.fn().mockResolvedValue({ employeeId: EMP_ID_1, employmentId: EMP_ID_2 });
    const createInviteSpy = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('network timeout'), { name: 'TypeError' }))
      .mockResolvedValueOnce({
        inviteId: INVITE_ID_1,
        token: VALID_TOKEN,
        path: `/-/preboard#${VALID_TOKEN}`,
        expiresAt: '2026-12-27T09:00:00Z',
        status: 'pending',
      });

    const fakeClient = {
      hr: {
        payroll: { employees: { add: addSpy } },
        preboarding: { create: createInviteSpy },
      },
    } as unknown as LudyClient;

    // Attempt 1: employee.add succeeds, preboarding.create fails -> returns created employeeId
    const attempt1 = await quickAddEmployeeAndGenerateLink(
      { client: fakeClient },
      {
        serverUrl: 'https://api.ludy.vn',
        policy: { kind: 'cloud', url: 'https://api.ludy.vn' },
        draft: {
          displayName: 'Le Thu Ha',
          baseWage: '16000000',
          effectiveFrom: '2026-12-20',
          localizationPack: 'vn',
        },
      },
      'owner',
      'vi',
    );

    expect(attempt1.ok).toBe(false);
    expect(attempt1.employeeId).toBe(EMP_ID_1);
    expect(attempt1.employeeCreated).toBe(true);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(createInviteSpy).toHaveBeenCalledTimes(1);

    // Simulate transient app-background / tab-leave secret wipe while draft inputs are already cleared:
    // volatile secrets are wiped, while non-secret pendingRetryEmployee survives so resubmit cannot duplicate.
    const postWipeVolatile = wipeSelfOnboardingSecretsOnly({
      quickAddLink: null,
      pendingRetryEmployee: {
        employeeId: attempt1.employeeId!,
        displayName: 'Le Thu Ha',
        effectiveFrom: '2026-12-20',
      },
      revealedByInviteId: {
        [INVITE_ID_1]: makeInviteDetail(),
      },
    });
    expect(postWipeVolatile.revealedByInviteId).toEqual({});
    expect(postWipeVolatile.pendingRetryEmployee?.employeeId).toBe(EMP_ID_1);

    // Attempt 2: retry passing preserved existingEmployeeId with blank cleared draft -> skips employee.add completely!
    const attempt2 = await quickAddEmployeeAndGenerateLink(
      { client: fakeClient },
      {
        serverUrl: 'https://api.ludy.vn',
        policy: { kind: 'cloud', url: 'https://api.ludy.vn' },
        existingEmployeeId: postWipeVolatile.pendingRetryEmployee?.employeeId,
        draft: {
          displayName: postWipeVolatile.pendingRetryEmployee?.displayName ?? '',
          baseWage: '',
          effectiveFrom: postWipeVolatile.pendingRetryEmployee?.effectiveFrom ?? '',
          localizationPack: 'vn',
        },
      },
      'owner',
      'vi',
    );

    expect(attempt2.ok).toBe(true);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(createInviteSpy).toHaveBeenCalledTimes(2);
    expect(createInviteSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        employeeId: EMP_ID_1,
        inviteKind: 'employee_self_onboarding',
      }),
    );
    if (attempt2.ok) {
      expect(attempt2.employeeCreated).toBe(false);
      expect(attempt2.link.url).toBe(`https://app.ludy.vn/-/preboard#${VALID_TOKEN}`);
    }
  });

  it('flags ambiguous employees.add failures (timeout / 5xx) as employeeOutcomeUnknown so UI checks roster before creating a duplicate', async () => {
    const timeoutAddSpy = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('network timeout'), { name: 'TypeError' }))
      .mockRejectedValueOnce(Object.assign(new Error('bad gateway'), { status: 502 }))
      .mockRejectedValueOnce(
        Object.assign(new Error('validation failed'), { code: 'VALIDATION', status: 422 }),
      );
    const createInviteSpy = vi.fn();

    const fakeClient = {
      hr: {
        payroll: { employees: { add: timeoutAddSpy } },
        preboarding: { create: createInviteSpy },
      },
    } as unknown as LudyClient;

    // Case 1: server commits but network reply is lost (timeout) -> employeeOutcomeUnknown: true
    const netFailure = await quickAddEmployeeAndGenerateLink(
      { client: fakeClient },
      {
        serverUrl: 'https://api.ludy.vn',
        policy: { kind: 'cloud', url: 'https://api.ludy.vn' },
        draft: {
          displayName: 'Tran Bao Long',
          baseWage: '18000000',
          effectiveFrom: '2026-12-20',
          localizationPack: 'vn',
        },
      },
      'owner',
      'vi',
    );
    expect(netFailure.ok).toBe(false);
    if (!netFailure.ok) {
      expect(netFailure.reason).toBe('offline');
      expect(netFailure.employeeOutcomeUnknown).toBe(true);
    }
    expect(createInviteSpy).not.toHaveBeenCalled();

    // Case 2: 502 response after server may have committed -> employeeOutcomeUnknown: true
    const serverFailure = await quickAddEmployeeAndGenerateLink(
      { client: fakeClient },
      {
        serverUrl: 'https://api.ludy.vn',
        policy: { kind: 'cloud', url: 'https://api.ludy.vn' },
        draft: {
          displayName: 'Tran Bao Long',
          baseWage: '18000000',
          effectiveFrom: '2026-12-20',
          localizationPack: 'vn',
        },
      },
      'owner',
      'vi',
    );
    expect(serverFailure.ok).toBe(false);
    if (!serverFailure.ok) {
      expect(serverFailure.reason).toBe('offline');
      expect(serverFailure.employeeOutcomeUnknown).toBe(true);
    }

    // Case 3: deterministic 422 validation error -> employeeOutcomeUnknown: false
    const validationFailure = await quickAddEmployeeAndGenerateLink(
      { client: fakeClient },
      {
        serverUrl: 'https://api.ludy.vn',
        policy: { kind: 'cloud', url: 'https://api.ludy.vn' },
        draft: {
          displayName: 'Tran Bao Long',
          baseWage: '18000000',
          effectiveFrom: '2026-12-20',
          localizationPack: 'vn',
        },
      },
      'owner',
      'vi',
    );
    expect(validationFailure.ok).toBe(false);
    if (!validationFailure.ok) {
      expect(validationFailure.reason).toBe('validation');
      expect(validationFailure.employeeOutcomeUnknown).toBe(false);
    }

    expect(isAmbiguousEmployeeAddFailure('offline', null)).toBe(true);
    expect(isAmbiguousEmployeeAddFailure('refused', 503)).toBe(true);
    expect(isAmbiguousEmployeeAddFailure('validation', 422)).toBe(false);
    expect(isAmbiguousEmployeeAddFailure('forbidden', 403)).toBe(false);

    // Dedicated verification loads the unfiltered active roster up to limit: 500 (independent of active pending_review filter)
    // and flags pre-existing same-name employees (e.g. already have ID/bank or different start date/job title) so they are
    // never presented as a primary link target.
    const existingSameName = makeEmployeeSummary({
      id: EMP_ID_1,
      displayName: 'Tran Bao Long',
      jobTitle: 'Senior Accountant',
      hasIdentityNumber: true,
      hasAccountNumber: true,
      latestSelfOnboardingStatus: 'approved',
      current: {
        ...makeEmployeeSummary().current!,
        effectiveFrom: '2024-01-10',
        baseWage: '22000000',
      },
    });
    const newlyCommittedMatch = makeEmployeeSummary({
      id: EMP_ID_2,
      displayName: '  Tran Bao Long ',
      jobTitle: 'Sales Executive',
      hasIdentityNumber: false,
      hasAccountNumber: false,
      latestSelfOnboardingStatus: null,
      current: {
        ...makeEmployeeSummary().current!,
        effectiveFrom: '2026-12-20',
        baseWage: '18000000',
      },
    });

    const verifyListSpy = vi
      .fn()
      .mockResolvedValueOnce([existingSameName, newlyCommittedMatch])
      .mockResolvedValueOnce([existingSameName])
      .mockRejectedValueOnce(Object.assign(new Error('still offline'), { name: 'TypeError' }))
      .mockResolvedValueOnce(
        Array.from({ length: HR_SELF_ONBOARDING_VERIFY_LIMIT }, (_, idx) =>
          makeEmployeeSummary({ id: EMP_ID_1, displayName: `Staff ${idx}` }),
        ),
      );
    const verifyClient = {
      hr: { payroll: { employees: { list: verifyListSpy } } },
    } as unknown as LudyClient;

    const draftHint = {
      displayName: 'tran bao long',
      jobTitle: 'Sales Executive',
      effectiveFrom: '2026-12-20',
      baseWage: '18000000',
    };

    const verified = await verifyAmbiguousEmployeeAdd({ client: verifyClient }, draftHint, 'owner');
    expect(verifyListSpy).toHaveBeenNthCalledWith(1, {
      status: 'active',
      limit: HR_SELF_ONBOARDING_VERIFY_LIMIT,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.matches.map((m) => m.employee.id)).toEqual([EMP_ID_2, EMP_ID_1]);
      expect(verified.value.matches[0]?.likelyPreExisting).toBe(false);
      expect(verified.value.matches[1]?.likelyPreExisting).toBe(true);
      expect(verified.value.truncated).toBe(false);
    }

    // When employees.add did NOT commit and only a pre-existing same-name employee exists,
    // it is flagged likelyPreExisting: true (non-primary secondary action with distinguishing details).
    const preExistingOnly = await verifyAmbiguousEmployeeAdd(
      { client: verifyClient },
      draftHint,
      'owner',
    );
    expect(preExistingOnly.ok).toBe(true);
    if (preExistingOnly.ok) {
      expect(preExistingOnly.value.matches).toHaveLength(1);
      expect(preExistingOnly.value.matches[0]?.employee.id).toBe(EMP_ID_1);
      expect(preExistingOnly.value.matches[0]?.likelyPreExisting).toBe(true);
    }

    // Failed verification refetch keeps create-anyway blocked (returns ok: false)
    const verifyFailed = await verifyAmbiguousEmployeeAdd(
      { client: verifyClient },
      draftHint,
      'owner',
    );
    expect(verifyFailed.ok).toBe(false);
    if (!verifyFailed.ok) {
      expect(verifyFailed.reason).toBe('offline');
    }

    // Truncated 500-row response sets truncated: true so UI warns owner that check may be incomplete
    const verifyTruncated = await verifyAmbiguousEmployeeAdd(
      { client: verifyClient },
      { displayName: 'Unseen Staff' },
      'admin',
    );
    expect(verifyTruncated.ok).toBe(true);
    if (verifyTruncated.ok) {
      expect(verifyTruncated.value.matches).toEqual([]);
      expect(verifyTruncated.value.truncated).toBe(true);
    }

    const classifiedDirect = classifyAmbiguousEmployeeMatches(
      [existingSameName, newlyCommittedMatch],
      draftHint,
    );
    expect(classifiedDirect.map((m) => [m.employee.id, m.likelyPreExisting])).toEqual([
      [EMP_ID_2, false],
      [EMP_ID_1, true],
    ]);

    const matches = findMatchingEmployeesByDisplayName(
      [makeEmployeeSummary({ id: EMP_ID_2, displayName: '  Tran Bao Long ' })],
      'tran bao long',
    );
    expect(matches.map((m) => m.id)).toEqual([EMP_ID_2]);
    expect(HR_SELF_ONBOARDING_ROSTER_PREVIEW_LIMIT).toBe(10);
    expect(HR_SELF_ONBOARDING_VERIFY_LIMIT).toBe(500);

    // Dependent relationship labels map cleanly for revealed PII review
    expect(dependentRelationshipLabelKey('child')).toBe('hr.selfOnboarding.review.relation.child');
    expect(dependentRelationshipLabelKey('spouse')).toBe('hr.selfOnboarding.review.relation.spouse');
    expect(dependentRelationshipLabelKey('parent')).toBe('hr.selfOnboarding.review.relation.parent');
    expect(dependentRelationshipLabelKey('other')).toBe('hr.selfOnboarding.review.relation.other');
  });
});

describe('Stage 41 S41-4: Missing-Docs Progress Badges & 5 Filter Pills (VN vs Global)', () => {
  it('maps all 5 roster filter pills to exact employee list inputs', () => {
    expect(HR_SELF_ONBOARDING_ROSTER_FILTERS).toEqual([
      'all',
      'payroll_blocking',
      'docs',
      'pending_review',
      'complete',
    ]);
    expect(buildEmployeeRosterListInput('all')).toEqual({ status: 'active', limit: 500 });
    expect(buildEmployeeRosterListInput('payroll_blocking')).toEqual({
      status: 'active',
      missing: 'payroll_blocking',
      limit: 500,
    });
    expect(buildEmployeeRosterListInput('docs')).toEqual({
      status: 'active',
      missing: 'docs',
      limit: 500,
    });
    expect(buildEmployeeRosterListInput('pending_review')).toEqual({
      status: 'active',
      onboarding: 'submitted',
      limit: 500,
    });
    expect(buildEmployeeRosterListInput('complete')).toEqual({
      status: 'active',
      missing: 'complete',
      limit: 500,
    });
  });

  it('computes deterministic progress badges, hides VN-only fields on Global orgs, and filters all 5 pills', () => {
    const blockingEmp = makeEmployeeSummary({
      id: EMP_ID_1,
      completenessDone: 3,
      completenessTotal: 8,
      payrollBlockingMissing: ['nationalId', 'insuranceNumber'],
      profileDocsMissing: ['birthDate', 'tax_commitment_08'],
      latestSelfOnboardingStatus: 'pending',
    });
    const submittedEmp = makeEmployeeSummary({
      id: EMP_ID_2,
      completenessDone: 6,
      completenessTotal: 8,
      payrollBlockingMissing: [],
      profileDocsMissing: ['health_check'],
      latestSelfOnboardingStatus: 'submitted',
    });
    const completeEmp = makeEmployeeSummary({
      id: LEGAL_ENTITY_ID,
      completenessDone: 8,
      completenessTotal: 8,
      payrollBlockingMissing: [],
      profileDocsMissing: [],
      latestSelfOnboardingStatus: 'approved',
    });

    const vnView = resolveEmployeeCompletenessView(blockingEmp, 'vn');
    expect(vnView.done).toBe(3);
    expect(vnView.total).toBe(8);
    expect(vnView.payrollBlockingMissing).toEqual(['nationalId', 'insuranceNumber']);
    expect(vnView.profileDocsMissing).toEqual(['birthDate', 'tax_commitment_08']);
    expect(vnView.hasPayrollBlocker).toBe(true);
    expect(vnView.isComplete).toBe(false);

    // Global org suppresses VN social insurance & Form 08/CK-TNCN
    const globalView = resolveEmployeeCompletenessView(blockingEmp, 'global');
    expect(globalView.payrollBlockingMissing).toEqual(['nationalId']);
    expect(globalView.profileDocsMissing).toEqual(['birthDate']);

    expect(payrollBlockingFieldLabelKey('nationalId', 'vn')).toBe(
      'hr.selfOnboarding.fields.nationalIdVn',
    );
    expect(payrollBlockingFieldLabelKey('nationalId', 'global')).toBe(
      'hr.selfOnboarding.fields.nationalIdGlobal',
    );
    expect(payrollBlockingFieldLabelKey('taxCode', 'global')).toBe(
      'hr.selfOnboarding.fields.taxCodeGlobal',
    );
    expect(profileDocMissingLabelKey('cccd_id', 'vn')).toBe('hr.selfOnboarding.docs.cccdIdVn');
    expect(profileDocMissingLabelKey('cccd_id', 'global')).toBe(
      'hr.selfOnboarding.docs.cccdIdGlobal',
    );

    expect(matchesEmployeeRosterFilter(blockingEmp, 'payroll_blocking', 'vn')).toBe(true);
    expect(matchesEmployeeRosterFilter(blockingEmp, 'docs', 'vn')).toBe(true);
    expect(matchesEmployeeRosterFilter(blockingEmp, 'pending_review', 'vn')).toBe(false);
    expect(matchesEmployeeRosterFilter(blockingEmp, 'complete', 'vn')).toBe(false);

    expect(matchesEmployeeRosterFilter(submittedEmp, 'pending_review', 'vn')).toBe(true);
    expect(matchesEmployeeRosterFilter(submittedEmp, 'payroll_blocking', 'vn')).toBe(false);
    expect(matchesEmployeeRosterFilter(completeEmp, 'complete', 'vn')).toBe(true);
    expect(matchesEmployeeRosterFilter(completeEmp, 'all', 'vn')).toBe(true);
  });
});

describe('Stage 41 S41-4: 1-Tap Approve/Reject, Masked Defaults & Single-Shot MFA Step-Up', () => {
  it('filters submitted employee_self_onboarding invites newest first, excludes candidate invites, and hides insuranceNumber badge on Global orgs', () => {
    const older = makeInviteSummary({
      id: INVITE_ID_1,
      status: 'submitted',
      inviteKind: 'employee_self_onboarding',
      submittedAt: '2026-12-19T08:00:00Z',
    });
    const newer = makeInviteSummary({
      id: INVITE_ID_2,
      status: 'submitted',
      inviteKind: 'employee_self_onboarding',
      submittedAt: '2026-12-20T12:00:00Z',
    });
    const candidateSubmitted = makeInviteSummary({
      id: EMP_ID_1,
      status: 'submitted',
      inviteKind: 'candidate',
      employeeId: null,
      submittedAt: '2026-12-21T09:00:00Z',
    });
    const pending = makeInviteSummary({
      id: EMP_ID_2,
      status: 'pending',
      inviteKind: 'employee_self_onboarding',
      submittedAt: null,
    });

    const submitted = filterSubmittedSelfOnboardingInvites([
      older,
      candidateSubmitted,
      pending,
      newer,
    ]);
    expect(submitted.map((i) => i.id)).toEqual([INVITE_ID_2, INVITE_ID_1]);
    expect(canReviewSelfOnboardingInvite('owner', newer)).toBe(true);
    expect(canReviewSelfOnboardingInvite('admin', newer)).toBe(true);
    expect(canReviewSelfOnboardingInvite('member', newer)).toBe(false);
    expect(canReviewSelfOnboardingInvite('owner', pending)).toBe(false);
    expect(canReviewSelfOnboardingInvite('owner', candidateSubmitted)).toBe(false);

    const vnIndicators = getVisibleMaskedIndicators(newer, 'vn');
    expect(vnIndicators.map((item) => item.key)).toEqual([
      'nationalId',
      'taxCode',
      'bankAccount',
      'insuranceNumber',
      'emergencyContact',
    ]);

    const globalIndicators = getVisibleMaskedIndicators(newer, 'global');
    expect(globalIndicators.map((item) => item.key)).toEqual([
      'nationalId',
      'taxCode',
      'bankAccount',
      'emergencyContact',
    ]);
  });

  it('performs single-shot plaintext reveal with zero retry loops on STEP_UP_REQUIRED / MFA_REQUIRED', async () => {
    const onKernelError = vi.fn();
    const getSpy = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('step up required'), {
          code: 'STEP_UP_REQUIRED',
          status: 403,
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('mfa required'), {
          code: 'MFA_REQUIRED',
          status: 403,
        }),
      )
      .mockResolvedValueOnce(makeInviteDetail());

    const fakeClient = {
      hr: { preboarding: { get: getSpy } },
    } as unknown as LudyClient;

    const r1 = await revealSelfOnboardingInviteDetail(
      { client: fakeClient, onKernelError },
      INVITE_ID_1,
      'owner',
    );
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.reason).toBe('kernel-step-up');
      expect(selfOnboardingFailureMessageKey(r1.reason)).toBe('stepUp.kernelMfaPrompt');
    }
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(onKernelError).toHaveBeenCalledTimes(1);

    const r2 = await revealSelfOnboardingInviteDetail(
      { client: fakeClient, onKernelError },
      INVITE_ID_1,
      'admin',
    );
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.reason).toBe('kernel-step-up');
    }
    expect(getSpy).toHaveBeenCalledTimes(2);

    const r3 = await revealSelfOnboardingInviteDetail(
      { client: fakeClient, onKernelError },
      INVITE_ID_1,
      'owner',
    );
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect(r3.value.nationalId).toBe('079095001234');
      expect(r3.value.bankAccount).toBe('0071001234567');
    }
    expect(getSpy).toHaveBeenCalledTimes(3);
  });

  it('executes 1-tap approve and reject cleanly and classifies conflict/rate-limit errors', async () => {
    const approveSpy = vi.fn().mockResolvedValue({
      inviteId: INVITE_ID_1,
      employeeId: EMP_ID_1,
      status: 'approved',
      createdEmployee: false,
    });
    const rejectSpy = vi.fn().mockResolvedValue({
      inviteId: INVITE_ID_2,
      status: 'rejected',
    });

    const fakeClient = {
      hr: { preboarding: { approve: approveSpy, reject: rejectSpy } },
    } as unknown as LudyClient;

    const approved = await approveSelfOnboardingInvite({ client: fakeClient }, INVITE_ID_1, 'owner');
    expect(approved).toEqual({
      ok: true,
      value: {
        inviteId: INVITE_ID_1,
        employeeId: EMP_ID_1,
        status: 'approved',
        createdEmployee: false,
      },
    });

    const rejected = await rejectSelfOnboardingInvite({ client: fakeClient }, INVITE_ID_2, 'admin');
    expect(rejected).toEqual({
      ok: true,
      value: {
        inviteId: INVITE_ID_2,
        status: 'rejected',
      },
    });

    expect(
      classifySelfOnboardingError(
        Object.assign(new Error('HR_EMPLOYEE_ENDED'), {
          code: 'HR_EMPLOYEE_ENDED',
          status: 409,
        }),
      ).reason,
    ).toBe('employee-ended');
    expect(
      classifySelfOnboardingError(
        Object.assign(new Error('HR_PREBOARDING_LIMIT'), {
          code: 'HR_PREBOARDING_LIMIT',
          status: 409,
        }),
      ).reason,
    ).toBe('invite-limit');
    expect(selfOnboardingFailureMessageKey('invite-limit')).toBe(
      'hr.selfOnboarding.error.inviteLimit',
    );
    expect(
      classifySelfOnboardingError(Object.assign(new Error('conflict'), { code: 'CONFLICT', status: 409 }))
        .reason,
    ).toBe('conflict');
    expect(
      classifySelfOnboardingError(
        Object.assign(new Error('rate limited'), { code: 'RATE_LIMITED', status: 429 }),
      ).reason,
    ).toBe('rate-limited');
  });

  it('forwards inviteKind=employee_self_onboarding on list loaders and supports pending-invite revoke flow on HR_PREBOARDING_LIMIT (#12146)', async () => {
    const activeNewer = makeInviteSummary({
      id: INVITE_ID_2,
      employeeId: EMP_ID_1,
      status: 'pending',
      inviteKind: 'employee_self_onboarding',
      createdAt: '2026-12-20T10:00:00Z',
      expiresAt: '2026-12-27T10:00:00Z',
      submittedAt: null,
    });
    const activeOlder = makeInviteSummary({
      id: INVITE_ID_1,
      employeeId: EMP_ID_1,
      status: 'pending',
      inviteKind: 'employee_self_onboarding',
      createdAt: '2026-12-19T10:00:00Z',
      expiresAt: '2026-12-26T10:00:00Z',
      submittedAt: null,
    });
    const expiredPending = makeInviteSummary({
      id: LEGAL_ENTITY_ID,
      employeeId: EMP_ID_1,
      status: 'pending',
      inviteKind: 'employee_self_onboarding',
      createdAt: '2026-12-10T10:00:00Z',
      expiresAt: '2026-12-17T10:00:00Z',
      submittedAt: null,
    });
    const candidatePending = makeInviteSummary({
      id: USER_OWNER_ID,
      employeeId: null,
      status: 'pending',
      inviteKind: 'candidate',
      createdAt: '2026-12-20T11:00:00Z',
      expiresAt: '2026-12-27T11:00:00Z',
      submittedAt: null,
    });
    const otherEmployeePending = makeInviteSummary({
      id: EMP_ID_2,
      employeeId: EMP_ID_2,
      status: 'pending',
      inviteKind: 'employee_self_onboarding',
      createdAt: '2026-12-20T11:00:00Z',
      expiresAt: '2026-12-27T11:00:00Z',
      submittedAt: null,
    });

    const nowMs = Date.parse('2026-12-21T00:00:00Z');
    expect(isPendingSelfOnboardingInviteExpired(activeNewer, nowMs)).toBe(false);
    expect(isPendingSelfOnboardingInviteExpired(expiredPending, nowMs)).toBe(true);

    const filtered = filterPendingSelfOnboardingInvites(
      [expiredPending, activeOlder, candidatePending, otherEmployeePending, activeNewer],
      EMP_ID_1,
      nowMs,
    );
    expect(filtered.map((item) => item.id)).toEqual([INVITE_ID_2, INVITE_ID_1, LEGAL_ENTITY_ID]);

    expect(canRevokeSelfOnboardingInvite('owner', activeOlder)).toBe(true);
    expect(canRevokeSelfOnboardingInvite('admin', activeOlder)).toBe(true);
    expect(canRevokeSelfOnboardingInvite('member', activeOlder)).toBe(false);
    expect(canRevokeSelfOnboardingInvite('owner', candidatePending)).toBe(false);
    expect(
      canRevokeSelfOnboardingInvite('owner', makeInviteSummary({ status: 'submitted' })),
    ).toBe(false);

    const listSpy = vi
      .fn()
      .mockResolvedValueOnce([makeInviteSummary({ status: 'submitted' })])
      .mockResolvedValueOnce([activeNewer, activeOlder])
      .mockResolvedValueOnce([activeNewer]);
    const createSpy = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('HR_PREBOARDING_LIMIT'), {
          code: 'HR_PREBOARDING_LIMIT',
          status: 409,
        }),
      )
      .mockResolvedValueOnce({
        inviteId: INVITE_ID_2,
        token: VALID_TOKEN,
        path: `/-/preboard#${VALID_TOKEN}`,
        expiresAt: '2026-12-28T10:00:00Z',
        status: 'pending',
      });
    const revokeSpy = vi.fn().mockResolvedValue({
      inviteId: INVITE_ID_1,
      status: 'revoked',
    });

    const fakeClient = {
      hr: {
        preboarding: {
          list: listSpy,
          create: createSpy,
          revoke: revokeSpy,
        },
      },
    } as unknown as LudyClient;

    // 1) loadSubmittedSelfOnboardingInvites passes inviteKind: 'employee_self_onboarding'
    const submittedRes = await loadSubmittedSelfOnboardingInvites({ client: fakeClient }, 'owner');
    expect(submittedRes.ok).toBe(true);
    expect(listSpy).toHaveBeenNthCalledWith(1, {
      status: 'submitted',
      inviteKind: 'employee_self_onboarding',
    });

    // 2) Creating a 6th link hits HR_PREBOARDING_LIMIT -> load pending invites -> revoke -> re-create succeeds
    const limitRes = await createSelfOnboardingInvite(
      { client: fakeClient },
      { employeeId: EMP_ID_1, displayName: 'Nguyen Minh Anh' },
      'admin',
    );
    expect(limitRes.ok).toBe(false);
    if (!limitRes.ok) {
      expect(limitRes.reason).toBe('invite-limit');
    }

    const pendingBefore = await loadPendingSelfOnboardingInvitesForEmployee(
      { client: fakeClient },
      EMP_ID_1,
      'admin',
    );
    expect(pendingBefore.ok).toBe(true);
    expect(listSpy).toHaveBeenNthCalledWith(2, {
      employeeId: EMP_ID_1,
      status: 'pending',
      inviteKind: 'employee_self_onboarding',
    });

    const revoked = await revokeSelfOnboardingInvite({ client: fakeClient }, INVITE_ID_1, 'admin');
    expect(revoked).toEqual({
      ok: true,
      value: { inviteId: INVITE_ID_1, status: 'revoked' },
    });
    expect(revokeSpy).toHaveBeenCalledWith({ inviteId: INVITE_ID_1 });

    const pendingAfter = await loadPendingSelfOnboardingInvitesForEmployee(
      { client: fakeClient },
      EMP_ID_1,
      'admin',
    );
    expect(pendingAfter.ok).toBe(true);
    if (pendingAfter.ok) {
      expect(pendingAfter.value.map((i) => i.id)).toEqual([INVITE_ID_2]);
    }

    const freshRes = await createSelfOnboardingInvite(
      { client: fakeClient },
      { employeeId: EMP_ID_1, displayName: 'Nguyen Minh Anh' },
      'admin',
    );
    expect(freshRes.ok).toBe(true);

    // Offline and blank employeeId guards
    expect(
      await loadPendingSelfOnboardingInvitesForEmployee(
        { client: fakeClient, isOffline: true },
        EMP_ID_1,
        'owner',
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadPendingSelfOnboardingInvitesForEmployee({ client: fakeClient }, '   ', 'owner'),
    ).toEqual({ ok: false, reason: 'validation' });
  });
});

describe('Stage 41 S41-4: Ops Pulse Watches & 5-Trigger Cache/PII Wipe', () => {
  it('maps both Stage 41 Ops Pulse watches to localized copy and in-app self-onboarding filters without altering HR_OPS_PILLS', () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);

    expect(actionFeedItemTitleKey('hr-onboarding-missing-payroll-fields')).toBe(
      'hr.ops.feed.items.hr-onboarding-missing-payroll-fields',
    );
    expect(actionFeedItemTitleKey('hr-self-onboarding-pending-review')).toBe(
      'hr.ops.feed.items.hr-self-onboarding-pending-review',
    );
    expect(actionFeedBriefMessageKey('hrOnboardingMissingPayrollFields')).toBe(
      'hr.ops.feed.brief.hrOnboardingMissingPayrollFields',
    );
    expect(actionFeedBriefMessageKey('hrSelfOnboardingPendingReview')).toBe(
      'hr.ops.feed.brief.hrSelfOnboardingPendingReview',
    );

    const missingNav = resolveActionFeedNavigation(
      {
        id: 'hr-onboarding-missing-payroll-fields',
        category: 'onboarding_missing_payroll_fields',
        href: '/hr/employees?missing=payroll_blocking',
      },
      { canOpenTeam: true },
    );
    expect(missingNav).toEqual({
      kind: 'in-app-section',
      section: 'self-onboarding',
      onboardingFilter: 'payroll_blocking',
      buttonLabelKey: 'hr.ops.feed.actions.openOnboardingMissingPayroll',
    });

    const pendingNav = resolveActionFeedNavigation(
      {
        id: 'hr-self-onboarding-pending-review',
        category: 'self_onboarding_pending_review',
        href: '/hr/employees?onboarding=submitted',
      },
      { canOpenTeam: false },
    );
    expect(pendingNav).toEqual({
      kind: 'in-app-section',
      section: 'self-onboarding',
      onboardingFilter: 'pending_review',
      buttonLabelKey: 'hr.ops.feed.actions.openSelfOnboardingReview',
    });

    const trVi = createTranslator('vi');
    const trEn = createTranslator('en');
    expect(trVi('hr.ops.feed.actions.openOnboardingMissingPayroll')).toContain('chặn lương');
    expect(trEn('hr.ops.feed.actions.openSelfOnboardingReview')).toContain('self-onboarding');
  });

  it('purges all self-onboarding queries and wipes volatile magic link + revealed PII across all 5 triggers', () => {
    expect(SELF_ONBOARDING_CACHE_PURGE_TRIGGERS).toEqual([
      'hide',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
    ]);

    const empKey = hrSelfOnboardingEmployeesQueryKey(
      'https://api.ludy.vn',
      'acme',
      USER_OWNER_ID,
      'payroll_blocking',
    );
    const invKey = hrSelfOnboardingInvitesQueryKey('https://api.ludy.vn', 'acme', USER_OWNER_ID);
    const pendingKey = hrSelfOnboardingPendingInvitesQueryKey(
      'https://api.ludy.vn',
      'acme',
      USER_OWNER_ID,
      EMP_ID_1,
    );
    const scopeKey = hrSelfOnboardingScopeKey('https://api.ludy.vn', 'acme');
    const unrelatedKey = ['approvals', 'list', 'https://api.ludy.vn', 'acme'] as const;

    expect(scopeKey.slice(0, 2)).toEqual([...HR_SELF_ONBOARDING_QUERY_PREFIX]);
    expect(empKey.slice(0, 4)).toEqual([...scopeKey]);
    expect(invKey.slice(0, 4)).toEqual([...scopeKey]);
    expect(pendingKey.slice(0, 4)).toEqual([...scopeKey]);

    for (const trigger of SELF_ONBOARDING_CACHE_PURGE_TRIGGERS) {
      const qc = new QueryClient();
      qc.setQueryData(empKey, [makeEmployeeSummary()]);
      qc.setQueryData(invKey, [makeInviteSummary()]);
      qc.setQueryData(pendingKey, [makeInviteSummary({ status: 'pending' })]);
      qc.setQueryData(unrelatedKey, { count: 1 });

      expect(purgeSelfOnboardingQueriesForTrigger(qc, trigger)).toBe(trigger);
      expect(qc.getQueryData(empKey)).toBeUndefined();
      expect(qc.getQueryData(invKey)).toBeUndefined();
      expect(qc.getQueryData(pendingKey)).toBeUndefined();
      expect(qc.getQueryData(unrelatedKey)).toEqual({ count: 1 });
    }

    const qcDirect = new QueryClient();
    qcDirect.setQueryData(invKey, [makeInviteSummary()]);
    purgeSelfOnboardingQueries(qcDirect);
    expect(qcDirect.getQueryData(invKey)).toBeUndefined();

    const populatedVolatile: SelfOnboardingVolatileState = {
      quickAddLink: {
        inviteId: INVITE_ID_1,
        employeeId: EMP_ID_1,
        displayName: 'Nguyen Minh Anh',
        url: `https://app.ludy.vn/-/preboard#${VALID_TOKEN}`,
        expiresAt: '2026-12-27T09:00:00Z',
      },
      pendingRetryEmployee: {
        employeeId: EMP_ID_1,
        displayName: 'Nguyen Minh Anh',
      },
      revealedByInviteId: {
        [INVITE_ID_1]: makeInviteDetail(),
      },
    };
    const secretsOnlyWiped = wipeSelfOnboardingSecretsOnly(populatedVolatile);
    expect(secretsOnlyWiped.quickAddLink).toBeNull();
    expect(secretsOnlyWiped.revealedByInviteId).toEqual({});
    expect(secretsOnlyWiped.pendingRetryEmployee).toEqual({
      employeeId: EMP_ID_1,
      displayName: 'Nguyen Minh Anh',
    });

    // While native share sheet is open, revealed PII is still wiped immediately while link wipe is deferred
    const shareDeferredWiped = wipeSelfOnboardingSecretsOnly(populatedVolatile, {
      preserveQuickAddLink: true,
    });
    expect(shareDeferredWiped.revealedByInviteId).toEqual({});
    expect(shareDeferredWiped.quickAddLink?.url).toBe(populatedVolatile.quickAddLink?.url);

    const wiped = wipeSelfOnboardingVolatileState(populatedVolatile);
    expect(wiped.quickAddLink).toBeNull();
    expect(wiped.pendingRetryEmployee).toBeNull();
    expect(wiped.revealedByInviteId).toEqual({});

    // In-flight reveal/link results arriving after a wipe, background transition, or tenant change must be discarded
    expect(
      canCommitVolatileSecretWrite({
        capturedEpoch: 3,
        currentEpoch: 3,
        isMounted: true,
        isAppActive: true,
        isTenantCurrent: true,
      }),
    ).toBe(true);
    expect(
      canCommitVolatileSecretWrite({
        capturedEpoch: 3,
        currentEpoch: 4,
        isMounted: true,
        isAppActive: true,
        isTenantCurrent: true,
      }),
    ).toBe(false);
    expect(
      canCommitVolatileSecretWrite({
        capturedEpoch: 3,
        currentEpoch: 3,
        isMounted: true,
        isAppActive: false,
        isTenantCurrent: true,
      }),
    ).toBe(false);
    expect(
      canCommitVolatileSecretWrite({
        capturedEpoch: 3,
        currentEpoch: 3,
        isMounted: true,
        isAppActive: true,
        isTenantCurrent: false,
      }),
    ).toBe(false);

    // Verify 5-trigger wiring, AppState query gating, epoch guard, sync double-submit ref, and MFA return guard
    const sectionSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsSelfOnboardingSection.tsx'),
      'utf8',
    );
    expect(sectionSrc).toContain("purgeSelfOnboardingQueriesForTrigger(qc, 'hide')");
    expect(sectionSrc).toContain("purgeSelfOnboardingQueriesForTrigger(qc, 'tab-leave')");
    expect(sectionSrc).toContain("purgeSelfOnboardingQueriesForTrigger(qc, 'app-background')");
    expect(sectionSrc).toContain("purgeSelfOnboardingQueriesForTrigger(qc, 'org-switch')");
    expect(sectionSrc).toContain("purgeSelfOnboardingQueriesForTrigger(qc, 'session-revoked')");
    expect(sectionSrc).toContain('AppState.addEventListener');
    expect(sectionSrc).toContain('isAppActive && canManage');
    expect(sectionSrc).toContain('wipeEpochRef');
    expect(sectionSrc).toContain('canCommitVolatileSecretWrite');
    expect(sectionSrc).toContain('busyActionRef');
    expect(sectionSrc).toContain('mfaInFlightRef');
    expect(sectionSrc).toContain('session.subscribe');
    expect(sectionSrc).toContain('session.stepUpMfa()');
    expect(sectionSrc).toContain('loadSubmittedSelfOnboardingInvites');
    expect(sectionSrc).toContain('loadPendingSelfOnboardingInvitesForEmployee');
    expect(sectionSrc).toContain('revokeSelfOnboardingInvite');
    expect(sectionSrc).toContain("outcome.reason === 'invite-limit'");

    const opsSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'),
      'utf8',
    );
    expect(opsSrc).toContain('purgeSelfOnboardingQueries(qc)');
    expect(opsSrc).toContain('<HrOpsSelfOnboardingSection');

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('purgeSelfOnboardingQueries(qc)');
    expect(workspaceSrc).toContain('HR_SELF_ONBOARDING_QUERY_PREFIX');
    expect(workspaceSrc).toContain('hrSelfOnboardingScopeKey(serverUrl, orgSlug)');
  });
});

describe('Stage 41 S41-4: @ludy/kernel-contract Zod Schema Sync', () => {
  it('produces inputs that pass live Zod schemas from packages/kernel-contract', async () => {
    const contract = (await import(
      resolvePackageEntry('packages/kernel-contract')
    )) as unknown as HrStage41ContractExports;

    const vnAdd = buildQuickAddEmployeeInput(
      {
        displayName: 'Pham Quang Huy',
        jobTitle: 'Ky su phan mem',
        phone: '0909123456',
        baseWage: '25.000.000',
        effectiveFrom: '2026-12-20',
        contractType: 'indefinite',
        region: 'I',
        localizationPack: 'vn',
      },
      'vi',
    );
    expect(vnAdd.ok).toBe(true);
    if (vnAdd.ok) {
      expect(contract.zHrEmployeeAdd.safeParse(vnAdd.payload).success).toBe(true);
    }

    const globalAdd = buildQuickAddEmployeeInput(
      {
        displayName: 'Jordan Lee',
        baseWage: '5,200.50',
        effectiveFrom: '2026-12-20',
        localizationPack: 'global',
      },
      'en',
    );
    expect(globalAdd.ok).toBe(true);
    if (globalAdd.ok) {
      expect(contract.zHrEmployeeAdd.safeParse(globalAdd.payload).success).toBe(true);
    }

    for (const filter of HR_SELF_ONBOARDING_ROSTER_FILTERS) {
      const listInput = buildEmployeeRosterListInput(filter);
      expect(contract.zHrEmployeeList.safeParse(listInput).success, filter).toBe(true);
    }

    const inviteCreate = buildSelfOnboardingInviteCreateInput({
      employeeId: EMP_ID_1,
      displayName: 'Pham Quang Huy',
      phone: '0909123456',
      expectedStartDate: '2026-12-20',
    });
    expect(contract.zHrPreboardingInviteCreate.safeParse(inviteCreate).success).toBe(true);
    expect(
      contract.zHrPreboardingInviteList.safeParse(
        buildSelfOnboardingInviteListInput({ status: 'submitted' }),
      ).success,
    ).toBe(true);
    expect(
      contract.zHrPreboardingInviteList.safeParse(
        buildSelfOnboardingInviteListInput({ status: 'pending', employeeId: EMP_ID_1 }),
      ).success,
    ).toBe(true);
    expect(
      contract.zHrPreboardingInviteList.safeParse({ status: 'submitted', inviteKind: 'candidate' })
        .success,
    ).toBe(true);
    expect(
      contract.zHrPreboardingInviteList.safeParse({
        status: 'submitted',
        inviteKind: 'unknown_kind',
      }).success,
    ).toBe(false);
    expect(contract.zHrPreboardingInviteRef.safeParse({ inviteId: INVITE_ID_1 }).success).toBe(true);
    expect(contract.zHrPreboardingInviteApprove.safeParse({ inviteId: INVITE_ID_1 }).success).toBe(
      true,
    );
  });
});

describe('Stage 41 S41-4: Hygiene, Touch Targets, #1210 Compliance & i18n Parity', () => {
  const stage41SourceFiles = [
    'src/screens/hr/self-onboarding-model.ts',
    'src/screens/hr/self-onboarding-actions.ts',
    'src/screens/hr/i18n-self-onboarding.ts',
    'src/screens/hr/HrOpsSelfOnboardingSection.tsx',
    'src/screens/hr/ops-pulse-model.ts',
    'src/screens/hr/i18n-ops-pulse.ts',
    'src/screens/hr/HrOpsPulseSection.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
    'src/screens/hr/HrWorkspaceScreen.tsx',
  ] as const;

  it('keeps all Stage 41 sources free of prohibited imports, storage persistence, console, hardcoded VND, UUIDs, dashes, and Ask Ly UI', () => {
    for (const rel of stage41SourceFiles) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, rel).not.toMatch(/[\u2014\u2013]/);
      expect(src, rel).not.toMatch(/from\s+['"]@ludy\/(kernel-contract|l10n-vn)['"]/);
      expect(src, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src, rel).not.toMatch(/expo-secure-store|AsyncStorage|localStorage|sessionStorage|expo-file-system/);
      expect(src, rel).not.toMatch(/WebView|Linking\.openURL/);
      expect(src, rel).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(src, rel).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
    }

    const sectionSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsSelfOnboardingSection.tsx'),
      'utf8',
    );
    expect(sectionSrc).not.toMatch(/format(?:Hr)?Money\([^)]*['"]VND['"]/);
    expect(sectionSrc).not.toMatch(/<Pressable\b|<TouchableOpacity\b/);
    expect(sectionSrc).not.toMatch(/ListEmptyComponent=\{null\}|ListFooterComponent=\{null\}/);

    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');
    const themeSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/theme.ts'), 'utf8');
    expect(themeSrc).toContain('input: { minHeight: 48');
  });

  it('maintains exact vi and en key/placeholder parity with zero em/en dashes and zero #1210 violations', () => {
    for (const [name, dict] of [
      ['HR_SELF_ONBOARDING_MESSAGES', HR_SELF_ONBOARDING_MESSAGES],
      ['HR_OPS_PULSE_MESSAGES', HR_OPS_PULSE_MESSAGES],
    ] as const) {
      const viKeys = Object.keys(dict.vi).sort();
      const enKeys = Object.keys(dict.en).sort();
      expect(enKeys, name).toEqual(viKeys);
      for (const key of viKeys) {
        const viVal = (dict.vi as Record<string, string>)[key] ?? '';
        const enVal = (dict.en as Record<string, string>)[key] ?? '';
        expect(viVal.trim(), `${name}.vi.${key}`).not.toBe('');
        expect(enVal.trim(), `${name}.en.${key}`).not.toBe('');
        const viPh = viVal.match(/\{\w+\}/g)?.sort() ?? [];
        const enPh = enVal.match(/\{\w+\}/g)?.sort() ?? [];
        expect(enPh, `${name}.${key} placeholders`).toEqual(viPh);
        expect(viVal, `${name}.vi.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${name}.en.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${name}.vi.${key}`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|assistant|chatbot/i);
        expect(enVal, `${name}.en.${key}`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý|assistant|chatbot/i);
      }
    }
  });
});
