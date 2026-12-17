// SPDX-License-Identifier: AGPL-3.0-only
// Unit, RBAC, salary-safe directory, <=93d Who's Out guard, unlinked policy/asset handling,
// @ludy/kernel-contract Zod sync, and Stage 35 cross-slice hygiene/copy tests for S35-4 (#9620).

import type { LudyClient } from '@ludy/client';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { HR_PEOPLE_DOCS_MESSAGES } from '../src/screens/hr/i18n-people-docs.ts';
import {
  loadHrSelfAssets,
  loadHrSelfPolicies,
  loadHrTeamAbsences,
  loadHrTeamDirectory,
  submitHrSelfAssetAcknowledge,
  submitHrSelfPolicyAcknowledge,
} from '../src/screens/hr/people-docs-actions.ts';
import {
  absenceSourceMessageKey,
  addLocalDays,
  assetStatusBadgeTone,
  assetStatusMessageKey,
  buildAbsencesAskInput,
  buildAbsenceWindow,
  buildDirectoryAskInput,
  buildSafeDirectoryCards,
  buildSelfAssetAcknowledgeInput,
  buildSelfAssetsListInput,
  buildSelfPolicyAcknowledgeInput,
  buildSelfPolicyListInput,
  canAccessSelfDocsData,
  canAccessTeamPeopleData,
  canAcknowledgeAsset,
  canOpenPeopleDocsSubTab,
  classifyPeopleDocsError,
  cleanAssetAckNote,
  cleanDirectorySearch,
  diffLocalCalendarDays,
  extractDirectoryDepartments,
  HR_ASSET_ACK_NOTE_MAX,
  HR_DIRECTORY_SEARCH_MAX,
  HR_TEAM_ABSENCE_MAX_SPAN_DAYS,
  hrAbsencesQueryKey,
  hrAssetsQueryKey,
  hrDirectoryQueryKey,
  hrPoliciesQueryKey,
  parseLocalDateUtcMs,
  peopleDocsFailureMessageKey,
  policyStatusMessageKey,
  resolveDefaultPeopleDocsSection,
  summarizeAssets,
  summarizePolicies,
  tenureBucketMessageKey,
  toSafeDirectoryCard,
  validateAbsenceRange,
  type HrSelfAssetItem,
  type HrSelfPolicyItem,
  type HrTeamAbsenceItem,
  type HrTeamDirectoryMember,
} from '../src/screens/hr/people-docs-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrPeopleDocsContractExports {
  zHrTeamDirectoryAsk: ContractSchema;
  zHrTeamDirectoryResult: ContractSchema;
  zHrTeamAbsencesAsk: ContractSchema;
  zHrTeamAbsencesResult: ContractSchema;
  zHrSelfPolicyList: ContractSchema;
  zHrSelfPolicyAcknowledgementView: ContractSchema;
  zHrSelfPolicyAcknowledge: ContractSchema;
  zHrSelfAssetsAsk: ContractSchema;
  zHrSelfAssetView: ContractSchema;
  zHrSelfAssetAcknowledge: ContractSchema;
  zHrSelfAssetAcknowledgeResult: ContractSchema;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const LE_ID = '00000000-0000-4000-8000-000000009601';
const DEPT_ENG = '00000000-0000-4000-8000-000000009602';
const DEPT_OPS = '00000000-0000-4000-8000-000000009603';
const EMP_A = '00000000-0000-4000-8000-000000009611';
const EMP_B = '00000000-0000-4000-8000-000000009612';
const REQ_LEAVE = '00000000-0000-4000-8000-000000009621';
const REQ_TRIP = '00000000-0000-4000-8000-000000009622';
const POLICY_ACK_1 = '00000000-0000-4000-8000-000000009631';
const POLICY_NOTE_1 = '00000000-0000-4000-8000-000000009632';
const ASSET_1 = '00000000-0000-4000-8000-000000009641';
const ASSET_2 = '00000000-0000-4000-8000-000000009642';

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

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

async function loadPeopleDocsContract(): Promise<HrPeopleDocsContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrPeopleDocsContractExports;
}

function makeDirectoryMember(overrides: Partial<HrTeamDirectoryMember> = {}): HrTeamDirectoryMember {
  return {
    id: EMP_A,
    legalEntityId: LE_ID,
    displayName: 'Nguyen Van An',
    jobTitle: 'Backend Engineer',
    departmentId: DEPT_ENG,
    departmentName: 'Engineering',
    workEmail: 'an@example.com',
    startedOn: '2024-03-01',
    tenureBucket: '1_to_3y',
    isManager: false,
    ...overrides,
  };
}

function makeAbsenceItem(overrides: Partial<HrTeamAbsenceItem> = {}): HrTeamAbsenceItem {
  return {
    requestId: REQ_LEAVE,
    source: 'leave',
    legalEntityId: LE_ID,
    employeeId: EMP_A,
    employeeName: 'Nguyen Van An',
    departmentId: DEPT_ENG,
    departmentName: 'Engineering',
    startOn: '2026-12-20',
    endOn: '2026-12-22',
    days: '2.5',
    ...overrides,
  };
}

function makePolicyItem(overrides: Partial<HrSelfPolicyItem> = {}): HrSelfPolicyItem {
  return {
    id: POLICY_ACK_1,
    noteId: POLICY_NOTE_1,
    policyTitle: 'Company Handbook 2026',
    policyVersion: 'v2.1',
    noteBody: 'Work hours and leave rules for all staff.',
    noteAvailable: true,
    status: 'pending',
    acknowledgedAt: null,
    createdAt: '2026-12-01T02:00:00.000Z',
    ...overrides,
  };
}

function makeAssetItem(overrides: Partial<HrSelfAssetItem> = {}): HrSelfAssetItem {
  return {
    id: ASSET_1,
    assetCode: 'LAP-001',
    assetName: 'ThinkPad X1 Carbon',
    serialNumber: 'SN-2026-001',
    conditionOnIssue: 'New in box',
    conditionOnReturn: null,
    warrantyExpiresOn: '2028-12-01',
    returnDueOn: null,
    acknowledgedByEmployeeAt: null,
    acknowledgedNote: null,
    onboardingSubmissionId: null,
    overdue: false,
    handedOverOn: '2026-12-01',
    returnedOn: null,
    status: 'assigned',
    ...overrides,
  };
}

describe('RBAC visibility and unlinked/ended handling', () => {
  it('enforces viewer exclusion and exposes people-docs for staff, managers, and unlinked owner/admin', () => {
    expect(
      canOpenPeopleDocsSubTab({
        role: 'viewer',
        profile: { linked: true, status: 'active', managesDepartmentCount: 1 },
        canOpenAttendance: true,
        canOpenTeam: true,
      }),
    ).toBe(false);

    expect(
      canOpenPeopleDocsSubTab({
        role: 'member',
        profile: { linked: true, status: 'active', managesDepartmentCount: 0 },
        canOpenAttendance: true,
        canOpenTeam: false,
      }),
    ).toBe(true);

    expect(
      canOpenPeopleDocsSubTab({
        role: 'owner',
        profile: { linked: false, status: null, managesDepartmentCount: 0 },
        canOpenAttendance: false,
        canOpenTeam: false,
      }),
    ).toBe(true);

    expect(
      canOpenPeopleDocsSubTab({
        role: 'admin',
        profile: { linked: false, status: null, managesDepartmentCount: 0 },
        canOpenAttendance: false,
        canOpenTeam: false,
      }),
    ).toBe(true);

    expect(
      canOpenPeopleDocsSubTab({
        role: 'member',
        profile: { linked: false, status: null, managesDepartmentCount: 0 },
        canOpenAttendance: false,
        canOpenTeam: false,
      }),
    ).toBe(false);

    // Unlinked L1 delegate (managesTeam via delegation, not direct dept manager) has neither team directory nor self-docs access.
    expect(
      canOpenPeopleDocsSubTab({
        role: 'member',
        profile: { linked: false, status: null, managesDepartmentCount: 0 },
        canOpenAttendance: false,
        canOpenTeam: true,
      }),
    ).toBe(false);

    // Unlinked direct department manager has team directory & absences visibility.
    expect(
      canOpenPeopleDocsSubTab({
        role: 'member',
        profile: { linked: false, status: null, managesDepartmentCount: 1 },
        canOpenAttendance: false,
        canOpenTeam: true,
      }),
    ).toBe(true);

    // Ended employee still sees personal policies and assigned assets.
    expect(
      canOpenPeopleDocsSubTab({
        role: 'member',
        profile: { linked: true, status: 'ended', managesDepartmentCount: 0 },
        canOpenAttendance: true,
        canOpenTeam: false,
      }),
    ).toBe(true);
  });

  it('splits team visibility from personal self-docs visibility for unlinked owner/admin and ended members', () => {
    const unlinkedOwner = { linked: false, status: null, managesDepartmentCount: 0 };
    expect(canAccessTeamPeopleData({ role: 'owner', profile: unlinkedOwner })).toBe(true);
    expect(canAccessSelfDocsData({ role: 'owner', profile: unlinkedOwner })).toBe(false);

    const endedMember = { linked: true, status: 'ended' as const, managesDepartmentCount: 0 };
    expect(canAccessTeamPeopleData({ role: 'member', profile: endedMember })).toBe(false);
    expect(canAccessSelfDocsData({ role: 'member', profile: endedMember })).toBe(true);
    expect(
      resolveDefaultPeopleDocsSection({
        initialEmployeeId: null,
        canViewTeam: false,
        canViewSelfDocs: true,
      }),
    ).toBe('policies');

    const activeMember = { linked: true, status: 'active' as const, managesDepartmentCount: 0 };
    expect(canAccessTeamPeopleData({ role: 'member', profile: activeMember })).toBe(true);
    expect(canAccessSelfDocsData({ role: 'member', profile: activeMember })).toBe(true);
    expect(
      resolveDefaultPeopleDocsSection({
        initialEmployeeId: EMP_B,
        canViewTeam: true,
        canViewSelfDocs: true,
      }),
    ).toBe('directory');

    expect(canAccessTeamPeopleData({ role: 'viewer', profile: activeMember })).toBe(false);
    expect(canAccessSelfDocsData({ role: 'viewer', profile: activeMember })).toBe(false);
  });
});

describe('Salary-safe Team Directory projection and highlight ordering', () => {
  it('projects strictly non-sensitive directory fields and strips any unexpected salary or sealed PII keys', () => {
    const taintedInput = {
      ...makeDirectoryMember(),
      baseWage: '35000000',
      hourlyRate: '200000',
      pieceRate: '15000',
      grossPay: '40000000',
      netPay: '32000000',
      idNumber: '000000000000',
      cccd: '000000000000',
      taxCode: '8012345678',
      bankAccount: '190012345678',
      phone: '0901234567',
      address: '123 Le Loi',
      birthDate: '1995-05-01',
    } as unknown as HrTeamDirectoryMember;

    const card = toSafeDirectoryCard(taintedInput, EMP_A);
    expect(Object.keys(card).sort()).toEqual([
      'departmentId',
      'departmentName',
      'displayName',
      'highlighted',
      'id',
      'isManager',
      'jobTitle',
      'tenureBucket',
      'workEmail',
    ]);
    expect(card.highlighted).toBe(true);
    const rawJson = JSON.stringify(card);
    for (const forbidden of [
      'baseWage',
      'hourlyRate',
      'pieceRate',
      'grossPay',
      'netPay',
      'idNumber',
      'cccd',
      'taxCode',
      'bankAccount',
      'phone',
      'address',
      'birthDate',
      '35000000',
      '000000000000',
    ]) {
      expect(rawJson).not.toContain(forbidden);
    }
  });

  it('promotes highlighted initialEmployeeId to the top and extracts sorted department choices', () => {
    const members = [
      makeDirectoryMember({ id: EMP_A, displayName: 'An', departmentId: DEPT_OPS, departmentName: 'Operations' }),
      makeDirectoryMember({
        id: EMP_B,
        displayName: 'Binh',
        departmentId: DEPT_ENG,
        departmentName: 'Engineering',
        isManager: true,
        tenureBucket: '5y_plus',
      }),
    ];
    const cards = buildSafeDirectoryCards(members, EMP_B.toUpperCase());
    expect(cards.map((c) => c.id)).toEqual([EMP_B, EMP_A]);
    expect(cards[0]?.highlighted).toBe(true);
    expect(cards[1]?.highlighted).toBe(false);

    expect(extractDirectoryDepartments(members)).toEqual([
      { id: DEPT_ENG, name: 'Engineering', count: 1 },
      { id: DEPT_OPS, name: 'Operations', count: 1 },
    ]);

    expect(tenureBucketMessageKey('under_1y')).toBe('hr.peopleDocs.directory.tenure.under_1y');
    expect(tenureBucketMessageKey('5y_plus')).toBe('hr.peopleDocs.directory.tenure.5y_plus');
    expect(tenureBucketMessageKey('unknown')).toBe('hr.peopleDocs.directory.tenure.unknown');
  });

  it('trims and caps search queries at 120 characters and strips NUL characters', () => {
    expect(cleanDirectorySearch('   ')).toBeUndefined();
    expect(cleanDirectorySearch('  nguyen\u0000 an  ')).toBe('nguyen an');
    const longSearch = 'a'.repeat(HR_DIRECTORY_SEARCH_MAX + 25);
    expect(cleanDirectorySearch(longSearch)?.length).toBe(HR_DIRECTORY_SEARCH_MAX);
    expect(buildDirectoryAskInput({ search: '  an  ', departmentId: DEPT_ENG })).toEqual({
      departmentId: DEPT_ENG,
      search: 'an',
    });
  });
});

describe('Who\'s Out <=93-day window math and validation', () => {
  it('computes 14d and 30d windows and strictly enforces endOn >= startOn and span <= 93 days', () => {
    expect(parseLocalDateUtcMs('2026-02-28')).not.toBeNull();
    expect(parseLocalDateUtcMs('2026-02-31')).toBeNull();
    expect(addLocalDays('2026-12-17', 14)).toBe('2026-12-31');
    expect(addLocalDays('2026-12-17', 30)).toBe('2027-01-16');
    expect(diffLocalCalendarDays('2026-12-17', '2026-12-31')).toBe(14);

    expect(buildAbsenceWindow('2026-12-17', 14)).toEqual({
      startOn: '2026-12-17',
      endOn: '2026-12-31',
      spanDays: 14,
    });
    expect(buildAbsenceWindow('2026-12-17', 30)).toEqual({
      startOn: '2026-12-17',
      endOn: '2027-01-16',
      spanDays: 30,
    });
    expect(buildAbsenceWindow('2026-01-01', 150).spanDays).toBe(HR_TEAM_ABSENCE_MAX_SPAN_DAYS);

    expect(validateAbsenceRange('2026-01-01', '2026-01-01')).toEqual({
      ok: true,
      startOn: '2026-01-01',
      endOn: '2026-01-01',
      spanDays: 0,
    });
    expect(validateAbsenceRange('2026-01-01', '2026-04-04')).toEqual({
      ok: true,
      startOn: '2026-01-01',
      endOn: '2026-04-04',
      spanDays: 93,
    });
    expect(validateAbsenceRange('2026-01-01', '2026-04-05')).toEqual({
      ok: false,
      reason: 'absence-range-too-long',
    });
    expect(validateAbsenceRange('2026-04-05', '2026-04-04')).toEqual({
      ok: false,
      reason: 'invalid-date-range',
    });
    expect(validateAbsenceRange('2026-02-30', '2026-03-01')).toEqual({
      ok: false,
      reason: 'invalid-date-range',
    });

    expect(absenceSourceMessageKey('leave')).toBe('hr.peopleDocs.absences.source.leave');
    expect(absenceSourceMessageKey('trip')).toBe('hr.peopleDocs.absences.source.trip');
  });
});

describe('Policy acknowledgements, assigned assets, query keys, and actions', () => {
  it('computes policy & asset summaries, acknowledge eligibility, and query keys', () => {
    const policies = [
      makePolicyItem({ id: POLICY_ACK_1, status: 'pending' }),
      makePolicyItem({
        id: '00000000-0000-4000-8000-000000009639',
        status: 'acknowledged',
        acknowledgedAt: '2026-12-02T03:00:00.000Z',
      }),
    ];
    expect(summarizePolicies(policies)).toEqual({
      total: 2,
      pendingCount: 1,
      acknowledgedCount: 1,
    });
    expect(policyStatusMessageKey('pending')).toBe('hr.peopleDocs.policies.status.pending');
    expect(policyStatusMessageKey('acknowledged')).toBe(
      'hr.peopleDocs.policies.status.acknowledged',
    );

    const assignedUnacked = makeAssetItem({ id: ASSET_1, status: 'assigned', overdue: true });
    const assignedAcked = makeAssetItem({
      id: ASSET_2,
      status: 'assigned',
      acknowledgedByEmployeeAt: '2026-12-03T01:00:00.000Z',
    });
    const returnedAsset = makeAssetItem({
      id: '00000000-0000-4000-8000-000000009643',
      status: 'returned',
      returnedOn: '2026-12-10',
    });

    expect(canAcknowledgeAsset(assignedUnacked)).toBe(true);
    expect(canAcknowledgeAsset(assignedAcked)).toBe(false);
    expect(canAcknowledgeAsset(returnedAsset)).toBe(false);
    expect(summarizeAssets([assignedUnacked, assignedAcked, returnedAsset])).toEqual({
      total: 3,
      assignedCount: 2,
      unacknowledgedCount: 1,
      overdueCount: 1,
    });
    expect(assetStatusBadgeTone('assigned')).toBe('info');
    expect(assetStatusBadgeTone('returned')).toBe('success');
    expect(assetStatusBadgeTone('lost_waived')).toBe('warn');
    expect(assetStatusMessageKey('lost_waived')).toBe('hr.peopleDocs.assets.status.lost_waived');

    expect(cleanAssetAckNote('   ')).toBeUndefined();
    expect(cleanAssetAckNote('x'.repeat(HR_ASSET_ACK_NOTE_MAX + 50))?.length).toBe(
      HR_ASSET_ACK_NOTE_MAX,
    );

    expect(hrDirectoryQueryKey('https://ludy.example', 'acme', 'u1', DEPT_ENG, 'an').slice(0, 4)).toEqual([
      'hr',
      'directory',
      'https://ludy.example',
      'acme',
    ]);
    expect(
      hrAbsencesQueryKey('https://ludy.example', 'acme', 'u1', '2026-12-17', '2026-12-31', '').slice(0, 4),
    ).toEqual(['hr', 'absences', 'https://ludy.example', 'acme']);
    expect(hrPoliciesQueryKey('https://ludy.example', 'acme', 'u1', 'pending').slice(0, 4)).toEqual([
      'hr',
      'policies',
      'https://ludy.example',
      'acme',
    ]);
    expect(hrAssetsQueryKey('https://ludy.example', 'acme', 'u1').slice(0, 4)).toEqual([
      'hr',
      'assets',
      'https://ludy.example',
      'acme',
    ]);
  });

  it('executes typed RPC actions and maps domain errors cleanly', async () => {
    expect(classifyPeopleDocsError({ code: 'HR_ABSENCE_RANGE_TOO_LONG', status: 422 }).reason).toBe(
      'absence-range-too-long',
    );
    expect(classifyPeopleDocsError({ code: 'HR_SELF_NOT_LINKED', status: 403 }).reason).toBe(
      'not-linked',
    );
    expect(classifyPeopleDocsError({ code: 'HR_POLICY_ACK_NOT_FOUND', status: 404 }).reason).toBe(
      'policy-not-found',
    );
    expect(classifyPeopleDocsError({ code: 'HR_ASSET_NOT_FOUND', status: 404 }).reason).toBe(
      'asset-not-found',
    );
    expect(classifyPeopleDocsError({ code: 'HR_ASSET_ALREADY_CLEARED', status: 409 }).reason).toBe(
      'asset-already-cleared',
    );
    expect(classifyPeopleDocsError({ code: 'HR_EMPLOYEE_ERASED', status: 409 }).reason).toBe(
      'employee-erased',
    );
    expect(peopleDocsFailureMessageKey('absence-range-too-long')).toBe(
      'hr.peopleDocs.error.absenceRangeTooLong',
    );
    expect(peopleDocsFailureMessageKey('asset-already-cleared')).toBe(
      'hr.peopleDocs.error.assetAlreadyCleared',
    );
    expect(peopleDocsFailureMessageKey('forbidden')).toBe('hr.peopleDocs.error.forbidden');

    const directory = vi.fn(async () => ({ items: [makeDirectoryMember()], totalActive: 1 }));
    const absences = vi.fn(async () => ({
      startOn: '2026-12-17',
      endOn: '2026-12-31',
      items: [makeAbsenceItem()],
    }));
    const policiesList = vi.fn(async () => [makePolicyItem()]);
    const policiesAck = vi.fn(async () =>
      makePolicyItem({ status: 'acknowledged', acknowledgedAt: '2026-12-17T08:00:00.000Z' }),
    );
    const assetsList = vi.fn(async () => [makeAssetItem()]);
    const assetsAck = vi.fn(async () => ({
      assetId: ASSET_1,
      status: 'assigned' as const,
      acknowledgedAt: '2026-12-17T08:05:00.000Z',
      acknowledgedNote: 'Received with charger',
    }));

    const client = {
      hr: {
        team: { directory, absences },
        self: {
          policies: { list: policiesList, acknowledge: policiesAck },
          assets: { list: assetsList, acknowledge: assetsAck },
        },
      },
    } as unknown as LudyClient;

    expect(await loadHrTeamDirectory({ client, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(directory).not.toHaveBeenCalled();

    const dirRes = await loadHrTeamDirectory({ client }, { search: ' An ', departmentId: DEPT_ENG });
    expect(dirRes.ok).toBe(true);
    expect(directory).toHaveBeenCalledWith({ departmentId: DEPT_ENG, search: 'An' });

    const tooLongAbs = await loadHrTeamAbsences(
      { client },
      { startOn: '2026-01-01', endOn: '2026-05-01' },
    );
    expect(tooLongAbs).toEqual({ ok: false, reason: 'absence-range-too-long' });
    expect(absences).not.toHaveBeenCalled();

    const absRes = await loadHrTeamAbsences(
      { client },
      { startOn: '2026-12-17', endOn: '2026-12-31' },
    );
    expect(absRes.ok).toBe(true);
    expect(absences).toHaveBeenCalledWith({ startOn: '2026-12-17', endOn: '2026-12-31' });

    const polListRes = await loadHrSelfPolicies({ client }, { status: 'all' });
    expect(polListRes.ok).toBe(true);
    expect(policiesList).toHaveBeenCalledWith({ limit: 100 });

    const polAckRes = await submitHrSelfPolicyAcknowledge(
      { client },
      { acknowledgementId: POLICY_ACK_1 },
    );
    expect(polAckRes.ok).toBe(true);
    expect(policiesAck).toHaveBeenCalledWith({ acknowledgementId: POLICY_ACK_1 });

    const assetListRes = await loadHrSelfAssets({ client });
    expect(assetListRes.ok).toBe(true);
    expect(assetsList).toHaveBeenCalledWith({});

    const assetAckRes = await submitHrSelfAssetAcknowledge(
      { client },
      { assetId: ASSET_1, note: ' Received with charger ' },
    );
    expect(assetAckRes.ok).toBe(true);
    expect(assetsAck).toHaveBeenCalledWith({
      assetId: ASSET_1,
      note: 'Received with charger',
    });

    policiesList.mockRejectedValueOnce({ code: 'HR_SELF_NOT_LINKED', status: 403 });
    expect(await loadHrSelfPolicies({ client })).toMatchObject({
      ok: false,
      reason: 'not-linked',
    });

    const onKernelError = vi.fn();
    assetsAck.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', status: 403 });
    expect(
      await submitHrSelfAssetAcknowledge({ client, onKernelError }, { assetId: ASSET_1 }),
    ).toMatchObject({ ok: false, reason: 'kernel-step-up' });
    expect(onKernelError).toHaveBeenCalledTimes(1);
  });
});

describe('Stage 35 Zod contract sync, wiring, copy, and mobile hygiene invariants', () => {
  it('validates all People & Docs inputs and outputs against @ludy/kernel-contract Zod schemas', async () => {
    const contract = await loadPeopleDocsContract();

    expect(
      contract.zHrTeamDirectoryAsk.safeParse(
        buildDirectoryAskInput({ departmentId: DEPT_ENG, search: 'nguyen' }),
      ).success,
    ).toBe(true);
    expect(contract.zHrTeamDirectoryAsk.safeParse(buildDirectoryAskInput({})).success).toBe(true);
    expect(
      contract.zHrTeamDirectoryResult.safeParse({
        items: [makeDirectoryMember()],
        totalActive: 1,
      }).success,
    ).toBe(true);

    const absPayload = buildAbsencesAskInput({
      startOn: '2026-12-17',
      endOn: '2026-12-31',
      departmentId: DEPT_ENG,
    });
    expect(absPayload.ok).toBe(true);
    if (absPayload.ok) {
      expect(contract.zHrTeamAbsencesAsk.safeParse(absPayload.payload).success).toBe(true);
    }
    expect(
      contract.zHrTeamAbsencesResult.safeParse({
        startOn: '2026-12-17',
        endOn: '2026-12-31',
        items: [makeAbsenceItem(), makeAbsenceItem({ requestId: REQ_TRIP, source: 'trip', days: '3' })],
      }).success,
    ).toBe(true);

    expect(
      contract.zHrSelfPolicyList.safeParse(buildSelfPolicyListInput({ status: 'pending', limit: 50 }))
        .success,
    ).toBe(true);
    expect(
      contract.zHrSelfPolicyList.safeParse(buildSelfPolicyListInput({ status: 'all' })).success,
    ).toBe(true);
    expect(contract.zHrSelfPolicyAcknowledgementView.safeParse(makePolicyItem()).success).toBe(true);

    const policyAckPayload = buildSelfPolicyAcknowledgeInput(POLICY_ACK_1);
    expect(policyAckPayload.ok).toBe(true);
    if (policyAckPayload.ok) {
      expect(contract.zHrSelfPolicyAcknowledge.safeParse(policyAckPayload.payload).success).toBe(
        true,
      );
    }

    expect(contract.zHrSelfAssetsAsk.safeParse(buildSelfAssetsListInput()).success).toBe(true);
    expect(contract.zHrSelfAssetView.safeParse(makeAssetItem()).success).toBe(true);

    const assetAckWithNote = buildSelfAssetAcknowledgeInput({
      assetId: ASSET_1,
      note: 'All accessories verified',
    });
    expect(assetAckWithNote.ok).toBe(true);
    if (assetAckWithNote.ok) {
      expect(contract.zHrSelfAssetAcknowledge.safeParse(assetAckWithNote.payload).success).toBe(
        true,
      );
    }

    const assetAckNoNote = buildSelfAssetAcknowledgeInput({ assetId: ASSET_1, note: '   ' });
    expect(assetAckNoNote.ok).toBe(true);
    if (assetAckNoNote.ok) {
      expect(assetAckNoNote.payload).toEqual({ assetId: ASSET_1 });
      expect(contract.zHrSelfAssetAcknowledge.safeParse(assetAckNoNote.payload).success).toBe(true);
    }

    expect(
      contract.zHrSelfAssetAcknowledgeResult.safeParse({
        assetId: ASSET_1,
        status: 'assigned',
        acknowledgedAt: '2026-12-17T09:00:00.000Z',
        acknowledgedNote: null,
      }).success,
    ).toBe(true);
  });

  it('enforces exact vi/en parity, wiring, zero dashes, zero forbidden coworker wording, and hygiene across Stage 35 HR files', () => {
    const viKeys = Object.keys(HR_PEOPLE_DOCS_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_PEOPLE_DOCS_MESSAGES.en).sort();
    expect(enKeys).toEqual(viKeys);

    for (const [key, viVal] of Object.entries(HR_PEOPLE_DOCS_MESSAGES.vi)) {
      const enVal =
        HR_PEOPLE_DOCS_MESSAGES.en[key as keyof typeof HR_PEOPLE_DOCS_MESSAGES.en];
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

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain("id: 'people-docs'");
    expect(workspaceSrc).toContain('HrPeopleDocsView');
    expect(workspaceSrc).toContain('canOpenPeopleDocsSubTab');
    expect(workspaceSrc).toContain("['hr', 'directory', serverUrl, orgSlug]");
    expect(workspaceSrc).toContain("['hr', 'absences', serverUrl, orgSlug]");
    expect(workspaceSrc).toContain("['hr', 'policies', serverUrl, orgSlug]");
    expect(workspaceSrc).toContain("['hr', 'assets', serverUrl, orgSlug]");

    const i18nSrc = readFileSync(join(MOBILE_ROOT, 'src', 'i18n.ts'), 'utf8');
    expect(i18nSrc).toContain('...HR_PEOPLE_DOCS_MESSAGES.vi');
    expect(i18nSrc).toContain('...HR_PEOPLE_DOCS_MESSAGES.en');

    const viewSrc = readFileSync(
      join(MOBILE_ROOT, 'src', 'screens', 'hr', 'HrPeopleDocsView.tsx'),
      'utf8',
    );
    expect(viewSrc).not.toMatch(/ListEmptyComponent=\{null\}|ListFooterComponent=\{null\}/);
    expect(viewSrc).toContain('keyboardShouldPersistTaps="handled"');
    expect(viewSrc).toContain('onInitialEmployeeConsumed');
    expect(viewSrc).toContain('canViewSelfDocs');
    expect(viewSrc).toContain('canViewTeam');
    expect(viewSrc).not.toMatch(/baseWage|hourlyRate|pieceRate|idNumber|taxCode|bankAccount/);

    const hrDir = join(MOBILE_ROOT, 'src', 'screens', 'hr');
    const hrFiles = readdirSync(hrDir).filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'));
    expect(hrFiles.length).toBeGreaterThanOrEqual(4);

    for (const fileName of hrFiles) {
      const rel = `src/screens/hr/${fileName}`;
      const content = readFileSync(join(hrDir, fileName), 'utf8');
      const firstLine = content.split('\n', 1)[0] ?? '';
      const codeOnly = content
        .split('\n')
        .filter((line) => !line.trim().startsWith('//'))
        .join('\n');

      expect(firstLine, rel).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(codeOnly, rel).not.toMatch(/assistant|trợ lý|chatbot|Hỏi Ly|Ask Ly/i);
      expect(content, rel).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(content, rel).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(codeOnly, rel).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(codeOnly, rel).not.toMatch(
        /AsyncStorage|async-storage|localStorage|sessionStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
    }
  });
});
