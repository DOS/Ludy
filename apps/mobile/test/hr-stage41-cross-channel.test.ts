// SPDX-License-Identifier: AGPL-3.0-only
// Stage 41 S41-5 Wave 2 (#11948, docs/plan/hr-stage41-self-onboarding.md):
// Mobile cross-channel security & compliance verification suite covering:
//   - Quick-Add VN vs Global adaptation + Share magic link (retry-without-duplicate,
//     owner/admin RBAC with 0 RPC and reason: 'forbidden' for member/viewer)
//   - Missing-Docs completeness badges + filter pills synced with live @ludy/kernel-contract Zod schemas
//     (contract imported in test only, never in apps/mobile/src/**)
//   - 1-tap Approve/Reject masked defaults + single-shot MFA reveal (reason: 'kernel-step-up' on first
//     attempt -> explicit user-triggered reveal after step-up) and offline 0-RPC guards (reason: 'offline')
//   - All 5 cache/token/PII purge triggers (hide, tab-leave, app-background, org-switch, session-revoked)
//     for ['hr', 'self-onboarding'] + volatile magic link / PII wipe + workspace lifecycle wiring
//   - Ops Pulse watch mapping (hr-onboarding-missing-payroll-fields, hr-self-onboarding-pending-review)
//     without altering HR_OPS_PILLS
//   - minHeight: 48 touch targets on shared interactive primitives (zero raw Pressable/TouchableOpacity)
//   - #1210 Vy-only compliance (zero "Ask Ly" / "Hỏi Ly"), zero new apps/mobile/package.json dependencies,
//     zero @ludy/kernel-contract and @ludy/l10n-vn imports across ALL apps/mobile/src/**,
//     zero forbidden storage/webview/console APIs, zero em/en dashes, and full vi/en i18n parity
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator, type MessageKey } from '../src/i18n.ts';
import { createSharePort } from '../src/platform/share.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_SELF_ONBOARDING_MESSAGES } from '../src/screens/hr/i18n-self-onboarding.ts';
import {
  HR_OPS_PILLS,
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  resolveActionFeedNavigation,
  type HrActionFeedItem,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  approveSelfOnboardingInvite,
  quickAddEmployeeAndGenerateLink,
  rejectSelfOnboardingInvite,
  revealSelfOnboardingInviteDetail,
  revokeSelfOnboardingInvite,
} from '../src/screens/hr/self-onboarding-actions.ts';
import {
  HR_PREBOARDING_PAGE_PATH,
  HR_SELF_ONBOARDING_QUERY_PREFIX,
  HR_SELF_ONBOARDING_ROSTER_FILTERS,
  SELF_ONBOARDING_CACHE_PURGE_TRIGGERS,
  buildEmployeeRosterListInput,
  buildPreboardingShareUrl,
  buildQuickAddEmployeeInput,
  buildSelfOnboardingInviteCreateInput,
  canCommitVolatileSecretWrite,
  canManageHrSelfOnboarding,
  formatPreboardingShareMessage,
  getVisibleMaskedIndicators,
  hrSelfOnboardingEmployeesQueryKey,
  hrSelfOnboardingInvitesQueryKey,
  hrSelfOnboardingPendingInvitesQueryKey,
  hrSelfOnboardingScopeKey,
  matchesEmployeeRosterFilter,
  purgeSelfOnboardingQueriesForTrigger,
  resolveEmployeeCompletenessView,
  shouldShowVnRegionField,
  wipeSelfOnboardingSecretsOnly,
  wipeSelfOnboardingVolatileState,
  type HrEmployeeSummary,
  type HrPreboardingInviteDetail,
  type HrPreboardingInviteSummary,
  type SelfOnboardingVolatileState,
} from '../src/screens/hr/self-onboarding-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MOBILE_SRC = join(MOBILE_ROOT, 'src');

const SERVER_URL = 'https://api.ludy.vn';
const ORG_SLUG = 'acme-us';
const USER_ID = '00000000-0000-4000-8000-000000041500';
const LE_ID = '00000000-0000-4000-8000-000000041501';
const EMP_ID = '00000000-0000-4000-8000-000000041511';
const EMP_CUR_ID = '00000000-0000-4000-8000-000000041512';
const INV_ID = '00000000-0000-4000-8000-000000041521';
const VALID_TOKEN = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno12';

const PINNED_MOBILE_DEPENDENCIES = [
  '@ludy/client',
  '@tanstack/react-query',
  'expo',
  'expo-audio',
  'expo-crypto',
  'expo-file-system',
  'expo-local-authentication',
  'expo-secure-store',
  'expo-web-browser',
  'react',
  'react-native',
] as const;

const PINNED_MOBILE_DEV_DEPENDENCIES = ['@types/react'] as const;

const STAGE_41_MOBILE_FILES = [
  'src/platform/share.ts',
  'src/screens/hr/self-onboarding-model.ts',
  'src/screens/hr/self-onboarding-actions.ts',
  'src/screens/hr/i18n-self-onboarding.ts',
  'src/screens/hr/HrOpsSelfOnboardingSection.tsx',
  'src/screens/hr/HrOpsCommandView.tsx',
  'src/screens/hr/HrWorkspaceScreen.tsx',
  'src/screens/hr/ops-pulse-model.ts',
  'src/screens/hr/i18n-ops-pulse.ts',
] as const;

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
}

async function loadKernelContract(): Promise<HrStage41ContractExports> {
  const contractEntry = join(MOBILE_ROOT, '..', '..', 'packages', 'kernel-contract', 'src', 'index.ts');
  return (await import(pathToFileURL(contractEntry).href)) as HrStage41ContractExports;
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

function makeEmployeeSummary(overrides: Partial<HrEmployeeSummary> = {}): HrEmployeeSummary {
  return {
    id: EMP_ID,
    legalEntityId: LE_ID,
    displayName: 'Alex Mobile',
    departmentId: null,
    departmentName: 'Product',
    jobTitle: 'Engineer',
    linkedUserId: null,
    linkedMemberName: null,
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    current: {
      id: EMP_CUR_ID,
      effectiveFrom: '2026-12-01',
      contractType: 'indefinite',
      region: 'I',
      baseWage: '5500',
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
    completenessDone: 5,
    completenessTotal: 8,
    payrollBlockingMissing: ['nationalId', 'taxCode'],
    profileDocsMissing: ['emergencyContact'],
    latestSelfOnboardingStatus: 'submitted',
    latestSelfOnboardingInviteId: INV_ID,
    ...overrides,
  };
}

function makeInviteSummary(overrides: Partial<HrPreboardingInviteSummary> = {}): HrPreboardingInviteSummary {
  return {
    id: INV_ID,
    legalEntityId: LE_ID,
    employeeId: EMP_ID,
    candidateId: null,
    jobOfferId: null,
    displayName: 'Alex Mobile',
    email: 'alex@acme.test',
    phone: '+1 555-0100',
    jobTitle: 'Engineer',
    expectedStartDate: '2026-12-20',
    welcomeNote: null,
    inviteKind: 'employee_self_onboarding',
    requestedFields: ['nationalId', 'taxCode', 'bankPayout'],
    status: 'submitted',
    bankCode: 'CHASUS33',
    bankName: 'Chase Bank',
    bankRoutingCode: '021000021',
    hasNationalId: true,
    hasTaxCode: true,
    hasBankAccount: true,
    hasInsuranceNumber: false,
    hasEmergencyContact: true,
    dependentsCount: 0,
    pdplConsentAt: '2026-12-23T09:00:00Z',
    pdplNoticeVersion: '2026-global-privacy-v1',
    expiresAt: '2027-01-01T00:00:00Z',
    submittedAt: '2026-12-23T10:00:00Z',
    reviewedAt: null,
    createdAt: '2026-12-22T10:00:00Z',
    ...overrides,
  };
}

function makeInviteDetail(overrides: Partial<HrPreboardingInviteDetail> = {}): HrPreboardingInviteDetail {
  return {
    ...makeInviteSummary(),
    nationalId: 'US-PASS-9988',
    taxCode: 'US-TIN-4455',
    bankAccount: 'US9911223344',
    insuranceNumber: null,
    emergencyContact: 'Sam Emergency 555-0100',
    address: '100 Main St',
    birthDate: '1995-04-12',
    dependents: [],
    ...overrides,
  };
}

describe('HR Stage 41 S41-5 Mobile Cross-Channel Verification (#11948)', () => {
  it('verifies Quick-Add VN vs Global adaptation, retry-without-duplicate magic link, share formatting, and owner/admin RBAC', async () => {
    const contract = await loadKernelContract();

    expect(shouldShowVnRegionField('vn')).toBe(true);
    expect(shouldShowVnRegionField('global')).toBe(false);

    const vnBuilt = buildQuickAddEmployeeInput(
      {
        displayName: 'Nguyen Van Quick',
        jobTitle: 'Ky su',
        phone: '0909123456',
        contractType: 'indefinite',
        effectiveFrom: '2026-01-01',
        baseWage: '20.000.000',
        region: 'I',
        localizationPack: 'vn',
      },
      'vi',
      '2026-12-24',
    );
    expect(vnBuilt.ok).toBe(true);
    if (vnBuilt.ok) {
      expect(contract.zHrEmployeeAdd.safeParse(vnBuilt.payload).success).toBe(true);
    }

    const glDraft = {
      displayName: 'Hannah Global Quick',
      jobTitle: 'Engineer',
      contractType: 'indefinite' as const,
      effectiveFrom: '2026-01-01',
      baseWage: '5,500',
      localizationPack: 'global' as const,
    };
    const glBuilt = buildQuickAddEmployeeInput(glDraft, 'en', '2026-12-24');
    expect(glBuilt.ok).toBe(true);
    if (glBuilt.ok) {
      expect(contract.zHrEmployeeAdd.safeParse(glBuilt.payload).success).toBe(true);
    }

    // Invite create payload validates against live kernel contract.
    const invInput = buildSelfOnboardingInviteCreateInput({
      employeeId: EMP_ID,
      displayName: 'Hannah Global Quick',
      expectedStartDate: '2026-01-01',
    });
    expect(contract.zHrPreboardingInviteCreate.safeParse(invInput).success).toBe(true);

    // Retry-without-duplicate: first call creates employee and fails on preboarding.create;
    // second call reuses existingEmployeeId without calling employees.add again.
    const addSpy = vi.fn().mockResolvedValue({ employeeId: EMP_ID });
    const createSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce({
        inviteId: INV_ID,
        token: VALID_TOKEN,
        path: `${HR_PREBOARDING_PAGE_PATH}#${VALID_TOKEN}`,
        expiresAt: '2027-01-01T00:00:00Z',
        status: 'pending',
      });
    const client = {
      hr: {
        payroll: { employees: { add: addSpy } },
        preboarding: { create: createSpy },
      },
    } as unknown as LudyClient;

    const firstAttempt = await quickAddEmployeeAndGenerateLink(
      { client, isOffline: false },
      { serverUrl: SERVER_URL, draft: glDraft },
      'owner',
      'en',
    );
    expect(firstAttempt.ok).toBe(false);
    expect(firstAttempt.employeeId).toBe(EMP_ID);
    expect(firstAttempt.employeeCreated).toBe(true);
    expect(addSpy).toHaveBeenCalledTimes(1);

    const retryAttempt = await quickAddEmployeeAndGenerateLink(
      { client, isOffline: false },
      { serverUrl: SERVER_URL, draft: glDraft, existingEmployeeId: EMP_ID },
      'owner',
      'en',
    );
    expect(retryAttempt.ok).toBe(true);
    if (retryAttempt.ok) {
      expect(retryAttempt.link.url).toContain(`${HR_PREBOARDING_PAGE_PATH}#${VALID_TOKEN}`);
    }
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledTimes(2);

    // Share port & URL formatting put token strictly in URL fragment (#token, never query string).
    const shareUrl = buildPreboardingShareUrl(SERVER_URL, {
      path: `${HR_PREBOARDING_PAGE_PATH}#${VALID_TOKEN}`,
      token: VALID_TOKEN,
    });
    expect(shareUrl).toBe(`https://app.ludy.vn${HR_PREBOARDING_PAGE_PATH}#${VALID_TOKEN}`);
    expect(shareUrl).not.toContain('?token=');
    const shareMsg = formatPreboardingShareMessage({
      displayName: 'Hannah Global Quick',
      url: shareUrl!,
      translate: createTranslator('en'),
    });
    expect(shareMsg).toContain(shareUrl!);

    const openShareSheet = vi.fn().mockResolvedValue({ action: 'sharedAction' });
    const sharePort = createSharePort({ openShareSheet });
    const shared = await sharePort.shareText({ message: shareMsg, title: 'Onboarding Link' });
    expect(shared).toBe('shared');
    expect(openShareSheet).toHaveBeenCalledTimes(1);

    // Member & viewer RBAC fail closed with reason: 'forbidden' and 0 RPC calls.
    expect(canManageHrSelfOnboarding('owner')).toBe(true);
    expect(canManageHrSelfOnboarding('admin')).toBe(true);
    expect(canManageHrSelfOnboarding('member')).toBe(false);
    expect(canManageHrSelfOnboarding('viewer')).toBe(false);

    const forbiddenAdd = vi.fn();
    const forbiddenClient = {
      hr: { payroll: { employees: { add: forbiddenAdd } }, preboarding: { create: forbiddenAdd } },
    } as unknown as LudyClient;
    for (const role of ['member', 'viewer'] as const) {
      const denied = await quickAddEmployeeAndGenerateLink(
        { client: forbiddenClient, isOffline: false },
        { serverUrl: SERVER_URL, draft: glDraft },
        role,
        'en',
      );
      expect(denied).toMatchObject({ ok: false, reason: 'forbidden' });
    }
    expect(forbiddenAdd).not.toHaveBeenCalled();
  });

  it('verifies Missing-Docs badges, filter pills, 1-tap Approve/Reject masked defaults, single-shot MFA reveal, and offline 0-RPC guards', async () => {
    const contract = await loadKernelContract();

    // Every mobile roster filter maps to a valid @ludy/kernel-contract zHrEmployeeList input.
    expect(HR_SELF_ONBOARDING_ROSTER_FILTERS).toEqual([
      'all',
      'payroll_blocking',
      'docs',
      'pending_review',
      'complete',
    ]);
    for (const filter of HR_SELF_ONBOARDING_ROSTER_FILTERS) {
      const listInput = buildEmployeeRosterListInput(filter);
      expect(contract.zHrEmployeeList.safeParse(listInput).success, filter).toBe(true);
    }

    const emp = makeEmployeeSummary();
    const completeness = resolveEmployeeCompletenessView(emp);
    expect(completeness.done).toBe(5);
    expect(completeness.total).toBe(8);
    expect(completeness.hasPayrollBlocker).toBe(true);
    expect(completeness.isPendingReview).toBe(true);
    expect(matchesEmployeeRosterFilter(emp, 'payroll_blocking')).toBe(true);
    expect(matchesEmployeeRosterFilter(emp, 'pending_review')).toBe(true);
    expect(matchesEmployeeRosterFilter(emp, 'complete')).toBe(false);

    // Masked defaults never expose raw PII in summary indicators.
    const summary = makeInviteSummary();
    const indicators = getVisibleMaskedIndicators(summary, 'global');
    expect(indicators.length).toBeGreaterThan(0);
    expect(JSON.stringify(indicators)).not.toContain('US-PASS-9988');
    expect(JSON.stringify(indicators)).not.toContain('US9911223344');

    // Single-shot MFA reveal: STEP_UP_REQUIRED returns reason: 'kernel-step-up' with 1 RPC call (no auto-retry);
    // explicit second call after user step-up returns decrypted detail.
    const stepUpErr = Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED', status: 403 });
    const getSpy = vi.fn().mockRejectedValueOnce(stepUpErr).mockResolvedValueOnce(makeInviteDetail());
    const approveSpy = vi.fn().mockResolvedValue({ inviteId: INV_ID, employeeId: EMP_ID, status: 'approved' });
    const rejectSpy = vi.fn().mockResolvedValue({ inviteId: INV_ID, status: 'rejected' });
    const revokeSpy = vi.fn().mockResolvedValue({ inviteId: INV_ID, status: 'revoked' });
    const client = {
      hr: {
        preboarding: {
          get: getSpy,
          approve: approveSpy,
          reject: rejectSpy,
          revoke: revokeSpy,
        },
      },
    } as unknown as LudyClient;

    const firstReveal = await revealSelfOnboardingInviteDetail({ client, isOffline: false }, INV_ID, 'admin');
    expect(firstReveal).toMatchObject({ ok: false, reason: 'kernel-step-up' });
    expect(getSpy).toHaveBeenCalledTimes(1);

    const secondReveal = await revealSelfOnboardingInviteDetail({ client, isOffline: false }, INV_ID, 'admin');
    expect(secondReveal.ok).toBe(true);
    if (secondReveal.ok) {
      expect(secondReveal.value.nationalId).toBe('US-PASS-9988');
    }
    expect(getSpy).toHaveBeenCalledTimes(2);

    // 1-tap Approve, Reject, and Revoke succeed online for owner/admin.
    expect(await approveSelfOnboardingInvite({ client, isOffline: false }, INV_ID, 'admin')).toMatchObject({
      ok: true,
    });
    expect(await rejectSelfOnboardingInvite({ client, isOffline: false }, INV_ID, 'admin')).toMatchObject({
      ok: true,
    });
    expect(await revokeSelfOnboardingInvite({ client, isOffline: false }, INV_ID, 'admin')).toMatchObject({
      ok: true,
    });

    // Offline guards fail closed with reason: 'offline' and 0 RPC calls.
    approveSpy.mockClear();
    rejectSpy.mockClear();
    revokeSpy.mockClear();
    getSpy.mockClear();

    expect(await approveSelfOnboardingInvite({ client, isOffline: true }, INV_ID, 'admin')).toMatchObject({
      ok: false,
      reason: 'offline',
    });
    expect(await rejectSelfOnboardingInvite({ client, isOffline: true }, INV_ID, 'admin')).toMatchObject({
      ok: false,
      reason: 'offline',
    });
    expect(await revokeSelfOnboardingInvite({ client, isOffline: true }, INV_ID, 'admin')).toMatchObject({
      ok: false,
      reason: 'offline',
    });
    expect(await revealSelfOnboardingInviteDetail({ client, isOffline: true }, INV_ID, 'admin')).toMatchObject({
      ok: false,
      reason: 'offline',
    });
    expect(approveSpy).not.toHaveBeenCalled();
    expect(rejectSpy).not.toHaveBeenCalled();
    expect(revokeSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('verifies all 5 cache/token/PII purge triggers, volatile secret wipe, workspace wiring, and Ops Pulse watches', () => {
    expect(SELF_ONBOARDING_CACHE_PURGE_TRIGGERS).toEqual([
      'hide',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-revoked',
    ]);
    expect(HR_SELF_ONBOARDING_QUERY_PREFIX).toEqual(['hr', 'self-onboarding']);
    expect(hrSelfOnboardingScopeKey(SERVER_URL, ORG_SLUG)).toEqual(['hr', 'self-onboarding', SERVER_URL, ORG_SLUG]);

    // All 5 triggers purge ['hr', 'self-onboarding'] queries without touching unrelated cache entries.
    for (const trigger of SELF_ONBOARDING_CACHE_PURGE_TRIGGERS) {
      const qc = new QueryClient();
      const empKey = hrSelfOnboardingEmployeesQueryKey(SERVER_URL, ORG_SLUG, USER_ID, 'payroll_blocking');
      const invKey = hrSelfOnboardingInvitesQueryKey(SERVER_URL, ORG_SLUG, USER_ID);
      const pendingKey = hrSelfOnboardingPendingInvitesQueryKey(SERVER_URL, ORG_SLUG, USER_ID, EMP_ID);
      const unrelatedKey = ['hr', 'ops-pulse', ORG_SLUG];

      qc.setQueryData(empKey, [makeEmployeeSummary()]);
      qc.setQueryData(invKey, [makeInviteSummary()]);
      qc.setQueryData(pendingKey, [makeInviteSummary({ status: 'pending' })]);
      qc.setQueryData(unrelatedKey, { intact: true });

      purgeSelfOnboardingQueriesForTrigger(qc, trigger);

      expect(qc.getQueryData(empKey), `${trigger}:employees`).toBeUndefined();
      expect(qc.getQueryData(invKey), `${trigger}:invites`).toBeUndefined();
      expect(qc.getQueryData(pendingKey), `${trigger}:pending`).toBeUndefined();
      expect(qc.getQueryData(unrelatedKey), `${trigger}:unrelated`).toEqual({ intact: true });
    }

    // Volatile secret wipe clears raw magic link token and revealed PII immediately.
    const populated: SelfOnboardingVolatileState = {
      quickAddLink: {
        inviteId: INV_ID,
        employeeId: EMP_ID,
        displayName: 'Alex Mobile',
        url: `https://app.ludy.vn${HR_PREBOARDING_PAGE_PATH}#${VALID_TOKEN}`,
        expiresAt: '2027-01-01T00:00:00Z',
      },
      pendingRetryEmployee: {
        employeeId: EMP_ID,
        displayName: 'Alex Mobile',
        effectiveFrom: '2026-12-20',
      },
      revealedByInviteId: {
        [INV_ID]: makeInviteDetail(),
      },
    };
    const secretsOnly = wipeSelfOnboardingSecretsOnly(populated);
    expect(secretsOnly.quickAddLink).toBeNull();
    expect(secretsOnly.revealedByInviteId).toEqual({});
    expect(secretsOnly.pendingRetryEmployee?.employeeId).toBe(EMP_ID);

    const fullWiped = wipeSelfOnboardingVolatileState(populated);
    expect(fullWiped.quickAddLink).toBeNull();
    expect(fullWiped.revealedByInviteId).toEqual({});
    expect(fullWiped.pendingRetryEmployee).toBeNull();

    // Epoch/lifecycle guard prevents stale async resolves from writing secrets back after purge/background/switch.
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

    // Lifecycle wiring exists in workspace & Ops screens.
    const workspaceSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'), 'utf8');
    const opsViewSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrOpsCommandView.tsx'), 'utf8');
    const sectionSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrOpsSelfOnboardingSection.tsx'), 'utf8');
    expect(workspaceSrc).toContain('purgeSelfOnboardingQueries(qc)');
    expect(opsViewSrc).toContain('<HrOpsSelfOnboardingSection');
    expect(sectionSrc).toContain('wipeSelfOnboardingSecretsOnly');
    expect(sectionSrc).toContain('purgeSelfOnboardingQueriesForTrigger');

    // Ops Pulse watch mapping routes Stage 41 watches directly into self-onboarding without altering HR_OPS_PILLS.
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);

    const missingWatch: HrActionFeedItem = {
      id: 'hr-onboarding-missing-payroll-fields',
      category: 'onboarding_missing_payroll_fields',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/employees?missing=payroll_blocking',
    };
    const reviewWatch: HrActionFeedItem = {
      id: 'hr-self-onboarding-pending-review',
      category: 'self_onboarding_pending_review',
      bucket: 'attention',
      count: 1,
      dueDate: null,
      daysRemaining: null,
      severity: 'info',
      href: '/hr/employees?onboarding=submitted',
    };

    expect(resolveActionFeedNavigation(missingWatch, { canOpenTeam: true })).toMatchObject({
      kind: 'in-app-section',
      section: 'self-onboarding',
      onboardingFilter: 'payroll_blocking',
    });
    expect(resolveActionFeedNavigation(reviewWatch, { canOpenTeam: true })).toMatchObject({
      kind: 'in-app-section',
      section: 'self-onboarding',
      onboardingFilter: 'pending_review',
    });

    const tEn = createTranslator('en');
    const tVi = createTranslator('vi');
    for (const [item, briefKind] of [
      [missingWatch, 'hrOnboardingMissingPayrollFields'],
      [reviewWatch, 'hrSelfOnboardingPendingReview'],
    ] as const) {
      const titleKey = actionFeedItemTitleKey(item.id) as MessageKey;
      const briefKey = actionFeedBriefMessageKey(briefKind) as MessageKey;
      expect(tEn(titleKey).length).toBeGreaterThan(0);
      expect(tVi(titleKey).length).toBeGreaterThan(0);
      expect(tEn(briefKey, { count: String(item.count) }).length).toBeGreaterThan(0);
      expect(tVi(briefKey, { count: String(item.count) }).length).toBeGreaterThan(0);
    }
  });

  it('enforces minHeight: 48 touch targets, #1210 Vy-only compliance, zero new deps, zero contract/l10n imports across ALL apps/mobile/src/**, and vi/en i18n parity', () => {
    // 1. minHeight: 48 touch targets on shared interactive primitives (zero raw Pressable/TouchableOpacity/TouchableHighlight).
    const themeSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/theme.ts'), 'utf8');
    const partsSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');
    expect(themeSrc).toContain('input: { minHeight: 48');

    const selfOnboardingScreenSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrOpsSelfOnboardingSection.tsx'),
      'utf8',
    );
    expect(selfOnboardingScreenSrc).not.toMatch(/<Pressable\b|<TouchableOpacity\b|<TouchableHighlight\b/);

    // 2. Pinned apps/mobile/package.json dependencies (zero new runtime dependencies).
    const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEPENDENCIES].sort());
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEV_DEPENDENCIES].sort());

    // 3. Recursive hygiene scan across ALL apps/mobile/src/**: ZERO @ludy/kernel-contract and ZERO @ludy/l10n-vn.
    const allMobileSrcFiles = walkTsFiles(MOBILE_SRC);
    expect(allMobileSrcFiles.length).toBeGreaterThan(20);
    for (const file of allMobileSrcFiles) {
      const content = readFileSync(file, 'utf8');
      expect(content, `${file}: no @ludy/kernel-contract`).not.toMatch(/['"]@ludy\/kernel-contract(?:\/[^'"]*)?['"]/);
      expect(content, `${file}: no @ludy/l10n-vn`).not.toMatch(/['"]@ludy\/l10n-vn(?:\/[^'"]*)?['"]/);
    }

    // 4. Stage 41 files: zero forbidden storage/webview/console APIs, zero #1210 violations, zero em/en dashes.
    for (const rel of STAGE_41_MOBILE_FILES) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(content, `${rel}: no AsyncStorage`).not.toMatch(/\bAsyncStorage\b/);
      expect(content, `${rel}: no localStorage/sessionStorage`).not.toMatch(/\b(localStorage|sessionStorage)\b/);
      expect(content, `${rel}: no WebView`).not.toMatch(/\bWebView\b/);
      expect(content, `${rel}: no console.*`).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\b/);
      expect(content, `${rel}: #1210 Vy-only`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
      expect(content, `${rel}: no em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }

    // 5. Full vi/en i18n parity + placeholder parity + Vietnamese diacritics across Stage 41 mobile messages.
    const vnDiacritics = /[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]/i;
    const enKeys = Object.keys(HR_SELF_ONBOARDING_MESSAGES.en).sort();
    const viKeys = Object.keys(HR_SELF_ONBOARDING_MESSAGES.vi).sort();
    expect(viKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(20);

    let diacriticCount = 0;
    for (const key of enKeys) {
      const enVal = HR_SELF_ONBOARDING_MESSAGES.en[key as keyof typeof HR_SELF_ONBOARDING_MESSAGES.en];
      const viVal = HR_SELF_ONBOARDING_MESSAGES.vi[key as keyof typeof HR_SELF_ONBOARDING_MESSAGES.vi];
      expect(enVal.trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(viVal.trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(enVal, `en:${key}:dash`).not.toMatch(/[\u2013\u2014]/);
      expect(viVal, `vi:${key}:dash`).not.toMatch(/[\u2013\u2014]/);
      expect(enVal, `en:${key}:#1210`).not.toMatch(/Ask Ly|Hỏi Ly/i);
      expect(viVal, `vi:${key}:#1210`).not.toMatch(/Ask Ly|Hỏi Ly/i);
      expect(extractPlaceholders(viVal), `placeholders:${key}`).toEqual(extractPlaceholders(enVal));
      if (vnDiacritics.test(viVal)) diacriticCount += 1;
    }
    expect(diacriticCount / enKeys.length).toBeGreaterThan(0.7);

    // Stage 41 Ops Pulse message keys exist in both en and vi with diacritics.
    for (const opsKey of [
      'hr.ops.feed.items.hr-onboarding-missing-payroll-fields',
      'hr.ops.feed.items.hr-self-onboarding-pending-review',
    ] as const) {
      expect(HR_OPS_PULSE_MESSAGES.en[opsKey].length).toBeGreaterThan(0);
      expect(HR_OPS_PULSE_MESSAGES.vi[opsKey].length).toBeGreaterThan(0);
      expect(vnDiacritics.test(HR_OPS_PULSE_MESSAGES.vi[opsKey])).toBe(true);
    }
  });
});
