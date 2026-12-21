// SPDX-License-Identifier: AGPL-3.0-only
// Unit, sealed-input wipe, role/unlinked gating, @ludy/kernel-contract Zod sync,
// AI-off OKR draft fallback, decimal formatting, and copy/hygiene tests for Stage 36 S36-4 (#9666).

import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { HR_SELF_GROWTH_MESSAGES } from '../src/screens/hr/i18n-self-growth.ts';
import {
  cancelHrSelfDependent,
  cancelHrSelfLetter,
  cancelHrSelfProfileChange,
  draftHrOkrCheckin,
  loadHrAppraisalList,
  loadHrOkrTree,
  loadHrSelfCertificates,
  loadHrSelfDependents,
  loadHrSelfEmployeeDocuments,
  loadHrSelfLetters,
  loadHrSelfPitAuthorization,
  loadHrSelfProfileChanges,
  loadHrSelfPulseResults,
  loadHrSelfPulseSurveys,
  loadHrSelfRecognitionDiscipline,
  submitHrAppraisalSelf,
  submitHrOkrKrCheckin,
  submitHrSelfDependent,
  submitHrSelfEmployeeDocument,
  submitHrSelfKudos,
  submitHrSelfLetter,
  submitHrSelfPitAuthorization,
  submitHrSelfProfileChange,
  submitHrSelfPulse,
} from '../src/screens/hr/self-growth-actions.ts';
import {
  buildAppraisalSelfListInput,
  buildAppraisalSelfSubmitInput,
  buildDependentCancelInput,
  buildDependentSubmitInput,
  buildDeterministicOkrCheckinFallback,
  buildEmployeeDocumentSubmitInput,
  buildEmploymentLetterCancelInput,
  buildEmploymentLetterListInput,
  buildEmploymentLetterSubmitInput,
  buildOkrDraftCheckinInput,
  buildOkrKrCheckinInput,
  buildOkrTreeInput,
  buildPitAuthorizationGetInput,
  buildPitAuthorizationSubmitInput,
  buildProfileChangeCancelInput,
  buildProfileChangeSubmitInput,
  buildSelfCertificatesListInput,
  buildSelfEmployeeDocumentsListInput,
  buildSelfKudosSubmitInput,
  buildSelfPulseSubmitInput,
  canOpenSelfGrowthSubTab,
  canSubmitPitAuthorization,
  classifySelfGrowthError,
  compareOkrDecimalStrings,
  createEmptySealedBankDraft,
  createEmptySealedDependentDraft,
  filterKudosPeerOptions,
  formatOkrMetricValue,
  hasSealedDraftValues,
  hrAppraisalQueryKey,
  hrOkrQueryKey,
  hrSelfCertificatesQueryKey,
  hrSelfDependentsQueryKey,
  hrSelfEmpDocsQueryKey,
  hrSelfKudosQueryKey,
  hrSelfLettersQueryKey,
  hrSelfPitAuthQueryKey,
  hrSelfProfileChangesQueryKey,
  hrSelfPulseQueryKey,
  hrSelfPulseResultsQueryKey,
  isEmployeeActiveForWrites,
  isLinkedOnlySelfGrowthPill,
  isValidBirthDate,
  isValidLocalDate,
  isValidOkrQuarter,
  normalizeOkrDecimalInput,
  resolveInitialSelfGrowthPill,
  resolveOkrDraftDisplay,
  selfGrowthFailureMessageKey,
  vietnamCurrentQuarter,
  vietnamCurrentYear,
  wipeSealedBankDraft,
  wipeSealedDependentDraft,
} from '../src/screens/hr/self-growth-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrSelfGrowthContractExports {
  zHrSelfProfileChangesGetAsk: ContractSchema;
  zHrSelfProfileChangeSubmit: ContractSchema;
  zHrProfileChangeRef: ContractSchema;
  zHrSelfEmploymentLetterList: ContractSchema;
  zHrSelfEmploymentLetterSubmit: ContractSchema;
  zHrEmploymentLetterRef: ContractSchema;
  zHrSelfDependentsGetAsk: ContractSchema;
  zHrSelfDependentRequestSubmit: ContractSchema;
  zHrDependentRequestRef: ContractSchema;
  zHrSelfPitAuthorizationGetAsk: ContractSchema;
  zHrSelfPitAuthorizationSubmit: ContractSchema;
  zHrSelfCertificateListAsk: ContractSchema;
  zHrSelfEmployeeDocumentListAsk: ContractSchema;
  zHrSelfEmployeeDocumentSubmit: ContractSchema;
  zHrSelfRecognitionDisciplineAsk: ContractSchema;
  zHrSelfKudosSubmit: ContractSchema;
  zHrSelfPulseSubmit: ContractSchema;
  zHrPulseSurveyResultsAsk: ContractSchema;
  zHrOkrTreeAsk: ContractSchema;
  zHrOkrKeyResultCheckin: ContractSchema;
  zHrOkrDraftCheckinAsk: ContractSchema;
  zHrAppraisalListAsk: ContractSchema;
  zHrAppraisalSelfSubmit: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const REQ_ID = '00000000-0000-4000-8000-000000009661';
const EMP_SELF = '00000000-0000-4000-8000-000000009662';
const EMP_PEER = '00000000-0000-4000-8000-000000009663';
const SURVEY_ID = '00000000-0000-4000-8000-000000009664';
const KR_ID = '00000000-0000-4000-8000-000000009665';
const PART_ID = '00000000-0000-4000-8000-000000009666';
const DOC_ID = '00000000-0000-4000-8000-000000009667';

function resolvePackageEntry(packageRelDir: string): string {
  const packageDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error(`Missing package root entry in ${packageRelDir}/package.json`);
  }
  return pathToFileURL(join(packageDir, entry)).href;
}

async function loadSelfGrowthContract(): Promise<HrSelfGrowthContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrSelfGrowthContractExports;
}

describe('role gating, unlinked defaults, and query keys', () => {
  it('allows owner, admin, member and strictly blocks viewer', () => {
    expect(canOpenSelfGrowthSubTab('owner')).toBe(true);
    expect(canOpenSelfGrowthSubTab('admin')).toBe(true);
    expect(canOpenSelfGrowthSubTab('member')).toBe(true);
    expect(canOpenSelfGrowthSubTab('viewer')).toBe(false);
  });

  it('defaults unlinked users to growth pill and marks profile-tax/compliance as linked-only', () => {
    expect(resolveInitialSelfGrowthPill(true)).toBe('profile-tax');
    expect(resolveInitialSelfGrowthPill(false)).toBe('growth');
    expect(isLinkedOnlySelfGrowthPill('profile-tax')).toBe(true);
    expect(isLinkedOnlySelfGrowthPill('compliance')).toBe(true);
    expect(isLinkedOnlySelfGrowthPill('growth')).toBe(false);
    expect(isEmployeeActiveForWrites(true, 'active')).toBe(true);
    expect(isEmployeeActiveForWrites(true, 'ended')).toBe(false);
    expect(isEmployeeActiveForWrites(false, 'active')).toBe(false);
  });

  it('scopes all 10 query keys by hr prefix, serverUrl, orgSlug, and userId', () => {
    const keys = [
      hrSelfProfileChangesQueryKey('https://a.vn', 'org1', 'u1'),
      hrSelfLettersQueryKey('https://a.vn', 'org1', 'u1'),
      hrSelfDependentsQueryKey('https://a.vn', 'org1', 'u1'),
      hrSelfPitAuthQueryKey('https://a.vn', 'org1', 'u1', 2026),
      hrSelfCertificatesQueryKey('https://a.vn', 'org1', 'u1'),
      hrSelfEmpDocsQueryKey('https://a.vn', 'org1', 'u1', 'all'),
      hrSelfKudosQueryKey('https://a.vn', 'org1', 'u1'),
      hrSelfPulseQueryKey('https://a.vn', 'org1', 'u1'),
      hrSelfPulseResultsQueryKey('https://a.vn', 'org1', 'u1', SURVEY_ID),
      hrOkrQueryKey('https://a.vn', 'org1', 'u1', '2026-Q4'),
      hrAppraisalQueryKey('https://a.vn', 'org1', 'u1'),
    ];
    for (const k of keys) {
      expect(k[0]).toBe('hr');
      expect(k[2]).toBe('https://a.vn');
      expect(k[3]).toBe('org1');
      expect(k[4]).toBe('u1');
    }
    expect(hrSelfPitAuthQueryKey('https://a.vn', 'org1', null, null)[4]).toBe('');
  });
});

describe('sealed local-memory draft helpers', () => {
  it('creates empty sealed drafts, detects non-empty values, and wipes them completely', () => {
    const bank = createEmptySealedBankDraft();
    const dep = createEmptySealedDependentDraft();
    expect(hasSealedDraftValues(bank, dep)).toBe(false);

    const populatedBank = { bankAccountNumber: '0123456789' };
    const populatedDep = { identityNumber: '079200012345', taxCode: '8123456789' };
    expect(hasSealedDraftValues(populatedBank, dep)).toBe(true);
    expect(hasSealedDraftValues(bank, populatedDep)).toBe(true);

    const clearedBank = wipeSealedBankDraft();
    const clearedDep = wipeSealedDependentDraft();
    expect(clearedBank.bankAccountNumber).toBe('');
    expect(clearedDep.identityNumber).toBe('');
    expect(clearedDep.taxCode).toBe('');
    expect(hasSealedDraftValues(clearedBank, clearedDep)).toBe(false);
  });
});

describe('pure validators, input builders, decimal formatting, and AI-off fallback', () => {
  it('validates profile change requests per kind and normalizes bankCode', () => {
    const bankOk = buildProfileChangeSubmitInput({
      requestKind: 'bank_account',
      bankCode: ' vcb ',
      bankName: 'Vietcombank',
      bankAccountNumber: '0123456789',
      reason: 'Switch salary bank',
    });
    expect(bankOk.ok).toBe(true);
    if (bankOk.ok) {
      expect(bankOk.payload).toEqual({
        requestKind: 'bank_account',
        bankCode: 'VCB',
        bankName: 'Vietcombank',
        bankAccountNumber: '0123456789',
        reason: 'Switch salary bank',
      });
    }

    expect(
      buildProfileChangeSubmitInput({
        requestKind: 'bank_account',
        bankCode: 'V',
        bankAccountNumber: '123456',
      }).ok,
    ).toBe(false);
    expect(
      buildProfileChangeSubmitInput({
        requestKind: 'bank_account',
        bankCode: 'VCB',
        bankAccountNumber: '12345',
      }).ok,
    ).toBe(false);

    expect(
      buildProfileChangeSubmitInput({
        requestKind: 'contact',
        phone: '+84 912 345 678',
      }).ok,
    ).toBe(true);
    expect(
      buildProfileChangeSubmitInput({
        requestKind: 'contact',
        phone: '123',
      }).ok,
    ).toBe(false);

    expect(
      buildProfileChangeSubmitInput({
        requestKind: 'address',
        address: '123 Le Loi, Q1, TP.HCM',
      }).ok,
    ).toBe(true);

    expect(
      buildProfileChangeSubmitInput({
        requestKind: 'emergency_contact',
        emergencyContact: 'AB',
      }).ok,
    ).toBe(false);
    expect(
      buildProfileChangeSubmitInput({
        requestKind: 'emergency_contact',
        emergencyContact: 'Nguyen Thi B - 0909123456',
      }).ok,
    ).toBe(true);
  });

  it('forces includeSalary=false for employment_verification letters', () => {
    const empLetter = buildEmploymentLetterSubmitInput({
      letterKind: 'employment_verification',
      includeSalary: true,
      purpose: 'Visa',
    });
    expect(empLetter.ok).toBe(true);
    if (empLetter.ok) {
      expect(empLetter.payload.includeSalary).toBe(false);
    }

    const incLetter = buildEmploymentLetterSubmitInput({
      letterKind: 'income_verification',
      includeSalary: true,
    });
    expect(incLetter.ok).toBe(true);
    if (incLetter.ok) {
      expect(incLetter.payload.includeSalary).toBe(true);
    }
  });

  it('validates dependents birth dates, identity numbers, and 10/12-digit tax codes', () => {
    expect(isValidLocalDate('2026-02-29')).toBe(false);
    expect(isValidLocalDate('2024-02-29')).toBe(true);
    expect(isValidBirthDate('1899-12-31', '2026-12-17')).toBe(false);
    expect(isValidBirthDate('2027-01-01', '2026-12-17')).toBe(false);
    expect(isValidBirthDate('2018-05-20', '2026-12-17')).toBe(true);

    const depOk = buildDependentSubmitInput({
      fullName: 'Nguyen Minh Anh',
      relationship: 'child',
      birthDate: '2018-05-20',
      registeredOn: '2026-01-01',
      identityNumber: '079218012345',
      taxCode: '8123456789',
      todayVn: '2026-12-17',
    });
    expect(depOk.ok).toBe(true);

    const depBadTax = buildDependentSubmitInput({
      fullName: 'Nguyen Minh Anh',
      relationship: 'child',
      taxCode: '12345',
      todayVn: '2026-12-17',
    });
    expect(depBadTax.ok).toBe(false);
  });

  it('validates PIT authorization status gating and taxYear range', () => {
    expect(canSubmitPitAuthorization(null)).toBe(true);
    expect(
      canSubmitPitAuthorization({
        authorizationStatus: 'pending_employee',
        employeeStatus: 'active',
        erased: false,
      }),
    ).toBe(true);
    expect(
      canSubmitPitAuthorization({
        authorizationStatus: 'pending_sign',
        employeeStatus: 'active',
        erased: false,
      }),
    ).toBe(false);
    expect(
      canSubmitPitAuthorization({
        authorizationStatus: 'authorized',
        employeeStatus: 'active',
        erased: false,
      }),
    ).toBe(false);
    expect(
      canSubmitPitAuthorization({
        authorizationStatus: 'declined',
        employeeStatus: 'active',
        erased: false,
      }),
    ).toBe(false);
    expect(
      canSubmitPitAuthorization({
        authorizationStatus: 'not_requested',
        employeeStatus: 'ended',
        erased: false,
      }),
    ).toBe(false);

    expect(buildPitAuthorizationSubmitInput({ taxYear: 2019, singleIncomeAttested: true }).ok).toBe(
      false,
    );
    expect(buildPitAuthorizationSubmitInput({ taxYear: 2026, singleIncomeAttested: true }).ok).toBe(
      true,
    );
  });

  it('rejects employee document when expiresOn < issuedOn and filters self out of kudos peers', () => {
    const badDates = buildEmployeeDocumentSubmitInput({
      documentKind: 'health_check',
      title: 'Health check 2026',
      issuedOn: '2026-06-01',
      expiresOn: '2026-05-01',
    });
    expect(badDates).toEqual({ ok: false, reason: 'invalid-dates' });

    const selfKudos = buildSelfKudosSubmitInput({
      employeeId: EMP_SELF,
      selfEmployeeId: EMP_SELF,
      title: 'Great work',
    });
    expect(selfKudos).toEqual({ ok: false, reason: 'kudos-self-forbidden' });

    const peers = filterKudosPeerOptions(
      [
        { id: EMP_SELF, displayName: 'Me', departmentName: null, jobTitle: null },
        { id: EMP_PEER, displayName: 'Peer', departmentName: 'Ops', jobTitle: null },
      ],
      EMP_SELF,
    );
    expect(peers.map((p) => p.id)).toEqual([EMP_PEER]);
  });

  it('validates pulse scores 0..10 and OKR decimal strings without float math', () => {
    expect(buildSelfPulseSubmitInput({ surveyId: SURVEY_ID, score: -1 }).ok).toBe(false);
    expect(buildSelfPulseSubmitInput({ surveyId: SURVEY_ID, score: 11 }).ok).toBe(false);
    expect(buildSelfPulseSubmitInput({ surveyId: SURVEY_ID, score: 9, comment: 'Great' }).ok).toBe(
      true,
    );

    expect(isValidOkrQuarter('2026-Q4')).toBe(true);
    expect(isValidOkrQuarter('2026-Q5')).toBe(false);
    expect(vietnamCurrentQuarter(new Date('2026-12-17T00:00:00.000Z'))).toBe('2026-Q4');
    expect(vietnamCurrentYear(new Date('2026-12-17T00:00:00.000Z'))).toBe(2026);

    expect(normalizeOkrDecimalInput('75,5')).toBe('75.5');
    expect(normalizeOkrDecimalInput('100.00')).toBe('100.00');
    expect(normalizeOkrDecimalInput('-1')).toBeNull();
    expect(normalizeOkrDecimalInput('12.345')).toBeNull();
    expect(compareOkrDecimalStrings('99.99', '100')).toBe(-1);
    expect(compareOkrDecimalStrings('100.01', '100')).toBe(1);

    expect(
      buildOkrKrCheckinInput({
        keyResultId: KR_ID,
        metricType: 'percent',
        currentValue: '100.01',
      }).ok,
    ).toBe(false);
    expect(
      buildOkrKrCheckinInput({
        keyResultId: KR_ID,
        metricType: 'percent',
        currentValue: '85.5',
      }).ok,
    ).toBe(true);
    expect(
      buildOkrKrCheckinInput({
        keyResultId: KR_ID,
        metricType: 'boolean',
        currentValue: '2',
      }).ok,
    ).toBe(false);
    expect(
      buildOkrKrCheckinInput({
        keyResultId: KR_ID,
        metricType: 'project_tasks',
        syncFromProjects: true,
      }).ok,
    ).toBe(true);

    expect(formatOkrMetricValue('75.5', 'percent', null, 'en')).toBe('75.5%');
    expect(formatOkrMetricValue('5000000', 'currency', null, 'vi')).toContain('5.000.000');
  });

  it('resolves Ly OKR draft check-in with AI on and 100% deterministic fallback when AI is off', () => {
    const aiUsed = resolveOkrDraftDisplay({
      status: 'used',
      draftNote: 'Shipped 8 of 10 pilot onboarding milestones.',
      deterministicSummary: '8 / 10 (80%).',
      progressPct: '80',
      completedLinkedTasks: 8,
      totalLinkedTasks: 10,
    });
    expect(aiUsed.isAiDraft).toBe(true);
    expect(aiUsed.text).toBe('Shipped 8 of 10 pilot onboarding milestones.');

    for (const status of ['off', 'budget', 'busy', 'failed', 'no_data'] as const) {
      const fallback = resolveOkrDraftDisplay({
        status,
        draftNote: null,
        deterministicSummary: '8 / 10 (80%).',
        progressPct: '80',
        completedLinkedTasks: 8,
        totalLinkedTasks: 10,
      });
      expect(fallback.isAiDraft).toBe(false);
      expect(fallback.text).toBe('8 / 10 (80%).');
    }

    const clientFallback = buildDeterministicOkrCheckinFallback(
      {
        title: 'Launch mobile HR',
        metricType: 'percent',
        currentValue: '80',
        targetValue: '100',
        unit: null,
        progressPct: '80',
        completedLinkedTasks: 4,
        totalLinkedTasks: 5,
      },
      'en',
    );
    expect(clientFallback).toContain('Launch mobile HR');
    expect(clientFallback).toContain('4/5');
  });

  it('classifies server error codes cleanly', () => {
    const cases: Array<[string, string]> = [
      ['HR_EMPLOYEE_ERASED', 'employee-erased'],
      ['HR_EMPLOYEE_INACTIVE', 'employee-inactive'],
      ['HR_BANK_UNKNOWN', 'bank-unknown'],
      ['HR_DOCUMENT_INVALID_DATES', 'invalid-dates'],
      ['HR_DOCUMENT_SELF_UPDATE_FORBIDDEN', 'document-self-update-forbidden'],
      ['HR_KUDOS_SELF_FORBIDDEN', 'kudos-self-forbidden'],
      ['HR_PULSE_ALREADY_SUBMITTED', 'pulse-already-submitted'],
      ['HR_PULSE_SURVEY_NOT_STARTED', 'pulse-not-started'],
      ['HR_PULSE_SURVEY_EXPIRED', 'pulse-expired'],
      ['HR_PULSE_SURVEY_CLOSED_OR_OUT_OF_SCOPE', 'pulse-closed'],
      ['HR_REVIEW_CYCLE_NOT_OPEN', 'appraisal-cycle-not-open'],
      ['HR_REVIEW_INVALID_STEP', 'appraisal-invalid-step'],
      ['HR_REVIEW_FINALIZED_IMMUTABLE', 'appraisal-finalized'],
      ['HR_SELF_NOT_LINKED', 'not-linked'],
    ];
    for (const [code, expectedReason] of cases) {
      const res = classifySelfGrowthError({ code, status: 409, message: code });
      expect(res.reason).toBe(expectedReason);
      expect(selfGrowthFailureMessageKey(res.reason)).toBeTruthy();
    }
  });
});

describe('typed oRPC action wrappers', () => {
  it('short-circuits offline and forwards MFA/auth errors to onKernelError', async () => {
    const fakeClient = {} as LudyClient;
    const offlineDeps = { client: fakeClient, isOffline: true };

    expect((await loadHrSelfProfileChanges(offlineDeps)).ok).toBe(false);
    expect((await loadHrSelfLetters(offlineDeps)).ok).toBe(false);
    expect((await loadHrSelfDependents(offlineDeps)).ok).toBe(false);
    expect((await loadHrSelfPitAuthorization(offlineDeps)).ok).toBe(false);
    expect((await loadHrSelfCertificates(offlineDeps)).ok).toBe(false);
    expect((await loadHrSelfEmployeeDocuments(offlineDeps)).ok).toBe(false);
    expect((await loadHrSelfRecognitionDiscipline(offlineDeps)).ok).toBe(false);
    expect((await loadHrSelfPulseSurveys(offlineDeps)).ok).toBe(false);
    expect((await loadHrSelfPulseResults(offlineDeps, SURVEY_ID)).ok).toBe(false);
    expect((await loadHrOkrTree(offlineDeps)).ok).toBe(false);
    expect((await loadHrAppraisalList(offlineDeps)).ok).toBe(false);
    expect(
      (await submitHrSelfProfileChange(offlineDeps, { requestKind: 'address', address: 'HCMC' }))
        .ok,
    ).toBe(false);
    expect((await cancelHrSelfProfileChange(offlineDeps, REQ_ID)).ok).toBe(false);
    expect(
      (await submitHrSelfLetter(offlineDeps, { letterKind: 'employment_verification' })).ok,
    ).toBe(false);
    expect((await cancelHrSelfLetter(offlineDeps, REQ_ID)).ok).toBe(false);
    expect(
      (await submitHrSelfDependent(offlineDeps, { fullName: 'Child', relationship: 'child' })).ok,
    ).toBe(false);
    expect((await cancelHrSelfDependent(offlineDeps, REQ_ID)).ok).toBe(false);
    expect(
      (await submitHrSelfPitAuthorization(offlineDeps, { taxYear: 2026, singleIncomeAttested: true }))
        .ok,
    ).toBe(false);
    expect(
      (await submitHrSelfEmployeeDocument(offlineDeps, { documentKind: 'cccd_id', title: 'CCCD' }))
        .ok,
    ).toBe(false);
    expect((await submitHrSelfKudos(offlineDeps, { employeeId: EMP_PEER, title: 'Thanks' })).ok).toBe(
      false,
    );
    expect((await submitHrSelfPulse(offlineDeps, { surveyId: SURVEY_ID, score: 9 })).ok).toBe(false);
    expect(
      (await submitHrOkrKrCheckin(offlineDeps, { keyResultId: KR_ID, metricType: 'number', currentValue: '5' }))
        .ok,
    ).toBe(false);
    expect((await draftHrOkrCheckin(offlineDeps, { keyResultId: KR_ID, lang: 'vi' })).ok).toBe(false);
    expect(
      (
        await submitHrAppraisalSelf(offlineDeps, {
          participantId: PART_ID,
          selfRatingBand: 'meets',
          selfSummary: 'Delivered',
        })
      ).ok,
    ).toBe(false);

    const onKernelError = vi.fn();
    const mfaClient = {
      hr: {
        okr: {
          tree: vi.fn().mockRejectedValue({ code: 'STEP_UP_REQUIRED', status: 403 }),
        },
      },
    } as unknown as LudyClient;
    const mfaRes = await loadHrOkrTree({ client: mfaClient, isOffline: false, onKernelError });
    expect(mfaRes.ok).toBe(false);
    if (!mfaRes.ok) expect(mfaRes.reason).toBe('kernel-step-up');
    expect(onKernelError).toHaveBeenCalledTimes(1);
  });
});

describe('@ludy/kernel-contract Zod sync (all 10 namespaces)', () => {
  it('validates every mobile input builder payload against live kernel-contract Zod schemas', async () => {
    const contract = await loadSelfGrowthContract();

    expect(contract.zHrSelfProfileChangesGetAsk.safeParse({}).success).toBe(true);
    const profBank = buildProfileChangeSubmitInput({
      requestKind: 'bank_account',
      bankCode: 'VCB',
      bankName: 'Vietcombank',
      bankAccountNumber: '0123456789',
      reason: 'Payroll update',
    });
    expect(profBank.ok).toBe(true);
    if (profBank.ok) {
      expect(contract.zHrSelfProfileChangeSubmit.safeParse(profBank.payload).success).toBe(true);
    }
    const profCancel = buildProfileChangeCancelInput(REQ_ID);
    expect(profCancel.ok).toBe(true);
    if (profCancel.ok) {
      expect(contract.zHrProfileChangeRef.safeParse(profCancel.payload).success).toBe(true);
    }

    expect(
      contract.zHrSelfEmploymentLetterList.safeParse(buildEmploymentLetterListInput()).success,
    ).toBe(true);
    const letterSubmit = buildEmploymentLetterSubmitInput({
      letterKind: 'income_verification',
      includeSalary: true,
      purpose: 'Bank loan',
    });
    expect(letterSubmit.ok).toBe(true);
    if (letterSubmit.ok) {
      expect(contract.zHrSelfEmploymentLetterSubmit.safeParse(letterSubmit.payload).success).toBe(
        true,
      );
    }
    const letterCancel = buildEmploymentLetterCancelInput(REQ_ID);
    expect(letterCancel.ok).toBe(true);
    if (letterCancel.ok) {
      expect(contract.zHrEmploymentLetterRef.safeParse(letterCancel.payload).success).toBe(true);
    }

    expect(contract.zHrSelfDependentsGetAsk.safeParse({}).success).toBe(true);
    const depSubmit = buildDependentSubmitInput({
      fullName: 'Nguyen Gia Bao',
      relationship: 'child',
      birthDate: '2019-04-12',
      registeredOn: '2026-01-01',
      identityNumber: '079219012345',
      taxCode: '812345678901',
      todayVn: '2026-12-17',
    });
    expect(depSubmit.ok).toBe(true);
    if (depSubmit.ok) {
      expect(contract.zHrSelfDependentRequestSubmit.safeParse(depSubmit.payload).success).toBe(
        true,
      );
    }
    const depCancel = buildDependentCancelInput(REQ_ID);
    expect(depCancel.ok).toBe(true);
    if (depCancel.ok) {
      expect(contract.zHrDependentRequestRef.safeParse(depCancel.payload).success).toBe(true);
    }

    expect(
      contract.zHrSelfPitAuthorizationGetAsk.safeParse(buildPitAuthorizationGetInput(2026)).success,
    ).toBe(true);
    const pitSubmit = buildPitAuthorizationSubmitInput({
      taxYear: 2026,
      singleIncomeAttested: true,
      employeeNote: 'Single employer',
    });
    expect(pitSubmit.ok).toBe(true);
    if (pitSubmit.ok) {
      expect(contract.zHrSelfPitAuthorizationSubmit.safeParse(pitSubmit.payload).success).toBe(
        true,
      );
    }

    expect(
      contract.zHrSelfCertificateListAsk.safeParse(
        buildSelfCertificatesListInput({ expiringWindow: '30d' }),
      ).success,
    ).toBe(true);

    expect(
      contract.zHrSelfEmployeeDocumentListAsk.safeParse(
        buildSelfEmployeeDocumentsListInput('pending_review'),
      ).success,
    ).toBe(true);
    const docSubmit = buildEmployeeDocumentSubmitInput({
      documentId: DOC_ID,
      documentKind: 'health_check',
      title: 'Annual health check',
      issuer: 'Clinic',
      issuedOn: '2026-01-10',
      expiresOn: '2027-01-10',
    });
    expect(docSubmit.ok).toBe(true);
    if (docSubmit.ok) {
      expect(contract.zHrSelfEmployeeDocumentSubmit.safeParse(docSubmit.payload).success).toBe(
        true,
      );
    }

    expect(contract.zHrSelfRecognitionDisciplineAsk.safeParse({}).success).toBe(true);
    const kudosSubmit = buildSelfKudosSubmitInput({
      employeeId: EMP_PEER,
      selfEmployeeId: EMP_SELF,
      title: 'Awesome support',
      summary: 'Helped close pilot setup',
    });
    expect(kudosSubmit.ok).toBe(true);
    if (kudosSubmit.ok) {
      expect(contract.zHrSelfKudosSubmit.safeParse(kudosSubmit.payload).success).toBe(true);
    }

    const pulseSubmit = buildSelfPulseSubmitInput({
      surveyId: SURVEY_ID,
      score: 10,
      comment: 'Great collaboration',
    });
    expect(pulseSubmit.ok).toBe(true);
    if (pulseSubmit.ok) {
      expect(contract.zHrSelfPulseSubmit.safeParse(pulseSubmit.payload).success).toBe(true);
    }
    expect(contract.zHrPulseSurveyResultsAsk.safeParse({ surveyId: SURVEY_ID }).success).toBe(true);

    expect(contract.zHrOkrTreeAsk.safeParse(buildOkrTreeInput('2026-Q4')).success).toBe(true);
    const okrCheckin = buildOkrKrCheckinInput({
      keyResultId: KR_ID,
      metricType: 'percent',
      currentValue: '82.5',
      note: 'On track',
    });
    expect(okrCheckin.ok).toBe(true);
    if (okrCheckin.ok) {
      expect(contract.zHrOkrKeyResultCheckin.safeParse(okrCheckin.payload).success).toBe(true);
    }
    const okrDraft = buildOkrDraftCheckinInput({ keyResultId: KR_ID, lang: 'vi' });
    expect(okrDraft.ok).toBe(true);
    if (okrDraft.ok) {
      expect(contract.zHrOkrDraftCheckinAsk.safeParse(okrDraft.payload).success).toBe(true);
    }

    expect(contract.zHrAppraisalListAsk.safeParse(buildAppraisalSelfListInput()).success).toBe(
      true,
    );
    const appraisalSubmit = buildAppraisalSelfSubmitInput({
      participantId: PART_ID,
      selfRatingBand: 'exceeds',
      selfSummary: 'Delivered all Wave 3 mobile milestones.',
      selfHighlights: 'Zero P0 defects',
      selfChallenges: 'Mobile offline coverage',
    });
    expect(appraisalSubmit.ok).toBe(true);
    if (appraisalSubmit.ok) {
      expect(contract.zHrAppraisalSelfSubmit.safeParse(appraisalSubmit.payload).success).toBe(true);
    }
  });
});

describe('S36-4 i18n parity, zero dashes, and coworker wording', () => {
  it('keeps exact vi/en key and placeholder parity with zero dashes and zero chatbot phrasing', () => {
    const viKeys = Object.keys(HR_SELF_GROWTH_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_SELF_GROWTH_MESSAGES.en).sort();
    expect(enKeys).toEqual(viKeys);

    for (const [key, viVal] of Object.entries(HR_SELF_GROWTH_MESSAGES.vi)) {
      const enVal =
        HR_SELF_GROWTH_MESSAGES.en[key as keyof typeof HR_SELF_GROWTH_MESSAGES.en];
      expect(viVal.trim(), `vi.${key}`).not.toBe('');
      expect(enVal.trim(), `en.${key}`).not.toBe('');
      expect(enVal.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        viVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
      expect(viVal, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal, `vi.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(enVal, `en.${key}`).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
    }
  });
});
