// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS domain models, VN vs Global localization rules, Quick-Add input builders,
// capability URL validation, roster completeness badges/filters, masked review indicators,
// volatile token/PII wipe helpers, and 5-trigger cache purge for Stage 41 S41-4 (issue #11947).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import {
  normalizeServerUrl,
  resolveWebAppOrigin,
  serverAllowed,
  type ServerPolicy,
} from '../../config.ts';
import type { MessageKey, Translate } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import { isGlobalHrPack, type HrLocalizationPack } from './currency.ts';
import {
  classifyHrActionError,
  hrFailureMessageKey,
  vietnamTodayDate,
  type HrActionFailureReason,
} from './model.ts';

export type HrEmployeeListInput = Parameters<LudyClient['hr']['payroll']['employees']['list']>[0];
export type HrEmployeeListResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['employees']['list']>
>;
export type HrEmployeeSummary = HrEmployeeListResult[number];

export type HrEmployeeAddInput = Parameters<LudyClient['hr']['payroll']['employees']['add']>[0];
export type HrEmployeeAddResult = Awaited<
  ReturnType<LudyClient['hr']['payroll']['employees']['add']>
>;

export type HrPreboardingInviteListInput = Parameters<
  LudyClient['hr']['preboarding']['list']
>[0];
export type HrPreboardingInviteListResult = Awaited<
  ReturnType<LudyClient['hr']['preboarding']['list']>
>;
export type HrPreboardingInviteSummary = HrPreboardingInviteListResult[number];

export type HrPreboardingInviteCreateInput = Parameters<
  LudyClient['hr']['preboarding']['create']
>[0];
export type HrPreboardingInviteCreated = Awaited<
  ReturnType<LudyClient['hr']['preboarding']['create']>
>;

export type HrPreboardingInviteDetail = Awaited<
  ReturnType<LudyClient['hr']['preboarding']['get']>
>;
export type HrPreboardingInviteApproveResult = Awaited<
  ReturnType<LudyClient['hr']['preboarding']['approve']>
>;
export type HrPreboardingInviteActionResult = Awaited<
  ReturnType<LudyClient['hr']['preboarding']['reject']>
>;

export type HrSelfOnboardingPayrollBlockingField = NonNullable<
  HrEmployeeSummary['payrollBlockingMissing']
>[number];
export type HrSelfOnboardingProfileDocMissing = NonNullable<
  HrEmployeeSummary['profileDocsMissing']
>[number];
export type HrSelfOnboardingStatus = NonNullable<
  HrEmployeeSummary['latestSelfOnboardingStatus']
>;
export type HrSelfOnboardingContractType = HrEmployeeAddInput['employment']['contractType'];
export type HrSelfOnboardingVnRegion = HrEmployeeAddInput['employment']['region'];

export const HR_PREBOARDING_PAGE_PATH = '/-/preboard';
export const HR_PREBOARDING_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const HR_PREBOARDING_DEFAULT_EXPIRY_HOURS = 24 * 7;

export const HR_SELF_ONBOARDING_CONTRACT_TYPES = [
  'indefinite',
  'fixed_term',
  'none',
] as const satisfies readonly HrSelfOnboardingContractType[];

export const HR_SELF_ONBOARDING_VN_REGIONS = [
  'I',
  'II',
  'III',
  'IV',
] as const satisfies readonly HrSelfOnboardingVnRegion[];

export const HR_SELF_ONBOARDING_ROSTER_FILTERS = [
  'all',
  'payroll_blocking',
  'docs',
  'pending_review',
  'complete',
] as const;
export type HrSelfOnboardingRosterFilter = (typeof HR_SELF_ONBOARDING_ROSTER_FILTERS)[number];

export const HR_SELF_ONBOARDING_QUERY_PREFIX = ['hr', 'self-onboarding'] as const;

export const SELF_ONBOARDING_CACHE_PURGE_TRIGGERS = [
  'hide',
  'tab-leave',
  'app-background',
  'org-switch',
  'session-revoked',
] as const;
export type SelfOnboardingCachePurgeTrigger =
  (typeof SELF_ONBOARDING_CACHE_PURGE_TRIGGERS)[number];

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PHONE_RE = /^[+0-9][0-9\s().-]{4,38}$/;
const CANONICAL_WAGE_RE = /^\d{1,16}(\.\d{1,4})?$/;

function isValidCalendarIsoDate(raw: string): boolean {
  if (!DATE_RE.test(raw)) return false;
  const [yStr, mStr, dStr] = raw.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() + 1 === month &&
    dt.getUTCDate() === day
  );
}

/**
 * Strictly gates Quick-Add, self-onboarding magic links, missing-docs roster badges,
 * and 1-tap self-onboarding review to organization owners and admins.
 */
export function canManageHrSelfOnboarding(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function shouldShowVnRegionField(localizationPack?: HrLocalizationPack | null): boolean {
  return !isGlobalHrPack(localizationPack);
}

export function hrSelfOnboardingScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'self-onboarding', serverUrl, orgSlug] as const;
}

export function hrSelfOnboardingEmployeesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  filter: HrSelfOnboardingRosterFilter,
) {
  return [
    'hr',
    'self-onboarding',
    serverUrl,
    orgSlug,
    userId ?? '',
    'employees',
    filter,
  ] as const;
}

export function hrSelfOnboardingInvitesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'self-onboarding', serverUrl, orgSlug, userId ?? '', 'invites'] as const;
}

export function hrSelfOnboardingPendingInvitesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  employeeId: string,
) {
  return [
    'hr',
    'self-onboarding',
    serverUrl,
    orgSlug,
    userId ?? '',
    'pending-invites',
    employeeId,
  ] as const;
}

export function purgeSelfOnboardingQueries(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
): void {
  void qc.cancelQueries({ queryKey: HR_SELF_ONBOARDING_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_SELF_ONBOARDING_QUERY_PREFIX });
}

export function purgeSelfOnboardingQueriesForTrigger(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  trigger: SelfOnboardingCachePurgeTrigger,
): SelfOnboardingCachePurgeTrigger {
  purgeSelfOnboardingQueries(qc);
  return trigger;
}

/**
 * Volatile in-memory-only representation of a one-time self-onboarding magic link.
 * Never persisted to SecureStore, disk, query cache, or logs.
 */
export interface EphemeralPreboardingLink {
  inviteId: string;
  employeeId: string;
  displayName: string;
  url: string;
  expiresAt: string;
}

/**
 * Volatile in-memory state for newly created one-time magic links, retry-without-duplicate
 * tracking, and revealed plaintext invite details (cleared on all 5 purge triggers).
 */
export interface SelfOnboardingVolatileState {
  quickAddLink: EphemeralPreboardingLink | null;
  pendingRetryEmployee: {
    employeeId: string;
    displayName: string;
    effectiveFrom?: string;
  } | null;
  revealedByInviteId: Readonly<Record<string, HrPreboardingInviteDetail>>;
}

export function createEmptySelfOnboardingVolatileState(): SelfOnboardingVolatileState {
  return {
    quickAddLink: null,
    pendingRetryEmployee: null,
    revealedByInviteId: {},
  };
}

export function wipeSelfOnboardingVolatileState(
  _previous?: SelfOnboardingVolatileState | null,
): SelfOnboardingVolatileState {
  return createEmptySelfOnboardingVolatileState();
}

/**
 * Wipes one-time capability links and revealed plaintext PII while optionally
 * retaining the non-secret `pendingRetryEmployee` ID across transient wipes
 * (such as system-browser MFA backgrounding) so retrying cannot duplicate the employee.
 * Plaintext PII (`revealedByInviteId`) is ALWAYS wiped unconditionally; `quickAddLink`
 * may only be deferred while the native share sheet is actively open (`preserveQuickAddLink`).
 */
export function wipeSelfOnboardingSecretsOnly(
  previous?: SelfOnboardingVolatileState | null,
  options?: { preserveQuickAddLink?: boolean },
): SelfOnboardingVolatileState {
  return {
    quickAddLink: options?.preserveQuickAddLink ? (previous?.quickAddLink ?? null) : null,
    pendingRetryEmployee: previous?.pendingRetryEmployee ?? null,
    revealedByInviteId: {},
  };
}

/**
 * Guards async volatile writes (revealed PII or newly generated capability links)
 * so an in-flight RPC that resolves after a wipe, background transition, or tenant
 * switch can never restore secrets into component state.
 */
export function canCommitVolatileSecretWrite(params: {
  capturedEpoch: number;
  currentEpoch: number;
  isMounted: boolean;
  isAppActive: boolean;
  isTenantCurrent: boolean;
}): boolean {
  return (
    params.isMounted &&
    params.isAppActive &&
    params.isTenantCurrent &&
    params.capturedEpoch === params.currentEpoch
  );
}

export type SelfOnboardingFailureReason =
  | HrActionFailureReason
  | 'validation'
  | 'validation-name'
  | 'validation-wage'
  | 'validation-date'
  | 'validation-phone'
  | 'validation-term'
  | 'rate-limited'
  | 'invite-limit'
  | 'conflict'
  | 'invalid-origin';

export function classifySelfOnboardingError(error: unknown): {
  reason: SelfOnboardingFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled' ||
    base.reason === 'employee-ended'
  ) {
    return base;
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'HR_PREBOARDING_LIMIT' || message.includes('HR_PREBOARDING_LIMIT')) {
    return { reason: 'invite-limit', code, status, message };
  }
  if (code === 'CONFLICT' || status === 409) {
    return { reason: 'conflict', code, status, message };
  }
  if (code === 'VALIDATION' || status === 422 || status === 400) {
    return { reason: 'validation', code, status, message };
  }
  return base;
}

/**
 * Returns true when an `employees.add` failure might have committed on the server
 * before the response reached the mobile client (network drop, timeout, 5xx, or unknown).
 * Callers must refetch the roster and require explicit confirmation or existing-employee
 * selection before calling `employees.add` again to avoid duplicate payroll employees.
 */
export function isAmbiguousEmployeeAddFailure(
  reason: SelfOnboardingFailureReason,
  status?: number | null,
): boolean {
  if (reason === 'offline') return true;
  if (reason === 'refused') {
    return status === undefined || status === null || status >= 500;
  }
  return false;
}

export interface AmbiguousEmployeeDraftHint {
  displayName: string;
  jobTitle?: string | null;
  effectiveFrom?: string | null;
  baseWage?: string | null;
}

export interface AmbiguousEmployeeMatch {
  employee: HrEmployeeSummary;
  likelyPreExisting: boolean;
}

function canonicalDecimalEquals(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const norm = (v: string | null | undefined): string | null => {
    if (!v) return null;
    const trimmed = v.trim();
    if (!CANONICAL_WAGE_RE.test(trimmed)) return null;
    const [intRaw = '0', fracRaw] = trimmed.split('.');
    const intPart = intRaw.replace(/^0+(?=\d)/, '') || '0';
    const fracPart = fracRaw ? fracRaw.replace(/0+$/, '') : '';
    return fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  };
  const na = norm(a);
  const nb = norm(b);
  return na !== null && nb !== null && na === nb;
}

export function findMatchingEmployeesByDisplayName(
  employees: readonly HrEmployeeSummary[],
  displayName: string,
): HrEmployeeSummary[] {
  const target = displayName.trim().toLocaleLowerCase();
  if (!target) return [];
  return employees.filter((emp) => emp.displayName.trim().toLocaleLowerCase() === target);
}

/**
 * Matches same-name active employees and flags profiles that almost certainly existed
 * prior to the failed Quick-Add attempt (already have ID/bank data, prior self-onboarding
 * invite, or mismatched job title / start date / base wage) so the UI warns the owner and
 * never offers a pre-existing employee as a primary button.
 */
export function classifyAmbiguousEmployeeMatches(
  employees: readonly HrEmployeeSummary[],
  hint: AmbiguousEmployeeDraftHint,
): AmbiguousEmployeeMatch[] {
  const matched = findMatchingEmployeesByDisplayName(employees, hint.displayName);
  const draftJob = hint.jobTitle?.trim().toLocaleLowerCase() ?? '';
  const draftDate = hint.effectiveFrom?.trim() ?? '';
  const draftWage = hint.baseWage?.trim() ?? '';

  return matched
    .map((employee): AmbiguousEmployeeMatch => {
      const hasExistingSensitiveData =
        employee.hasIdentityNumber ||
        employee.hasAccountNumber ||
        Boolean(employee.latestSelfOnboardingStatus);
      const empJob = (employee.jobTitle ?? '').trim().toLocaleLowerCase();
      const jobMismatch = draftJob.length > 0 && empJob !== draftJob;
      const empDate = employee.current?.effectiveFrom?.trim() ?? '';
      const dateMismatch = draftDate.length > 0 && empDate.length > 0 && empDate !== draftDate;
      const wageMismatch =
        draftWage.length > 0 &&
        employee.current?.baseWage !== undefined &&
        !canonicalDecimalEquals(employee.current.baseWage, draftWage);

      return {
        employee,
        likelyPreExisting:
          hasExistingSensitiveData || jobMismatch || dateMismatch || wageMismatch,
      };
    })
    .sort((a, b) => Number(a.likelyPreExisting) - Number(b.likelyPreExisting));
}

export type HrPreboardingDependentRelation =
  HrPreboardingInviteDetail['dependents'][number]['relationship'];

export function dependentRelationshipLabelKey(
  relationship: HrPreboardingDependentRelation,
): MessageKey {
  switch (relationship) {
    case 'child':
      return 'hr.selfOnboarding.review.relation.child';
    case 'spouse':
      return 'hr.selfOnboarding.review.relation.spouse';
    case 'parent':
      return 'hr.selfOnboarding.review.relation.parent';
    case 'other':
    default:
      return 'hr.selfOnboarding.review.relation.other';
  }
}

export const HR_SELF_ONBOARDING_ROSTER_PREVIEW_LIMIT = 10;
export const HR_SELF_ONBOARDING_VERIFY_LIMIT = 500;

export function selfOnboardingFailureMessageKey(
  reason: SelfOnboardingFailureReason,
): MessageKey {
  switch (reason) {
    case 'forbidden':
      return 'hr.selfOnboarding.error.forbidden';
    case 'validation':
      return 'hr.selfOnboarding.error.validation';
    case 'validation-name':
      return 'hr.selfOnboarding.error.validationName';
    case 'validation-wage':
      return 'hr.selfOnboarding.error.validationWage';
    case 'validation-date':
      return 'hr.selfOnboarding.error.validationDate';
    case 'validation-phone':
      return 'hr.selfOnboarding.error.validationPhone';
    case 'validation-term':
      return 'hr.selfOnboarding.error.validationTerm';
    case 'rate-limited':
      return 'hr.selfOnboarding.error.rateLimited';
    case 'invite-limit':
      return 'hr.selfOnboarding.error.inviteLimit';
    case 'conflict':
      return 'hr.selfOnboarding.error.conflict';
    case 'invalid-origin':
      return 'hr.selfOnboarding.error.invalidOrigin';
    case 'refused':
      return 'hr.selfOnboarding.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

/**
 * Normalizes a user-typed wage string into a canonical decimal string matching `zHrWage`
 * (`/^\d{1,16}(\.\d{1,4})?$/`) without ever converting through JS floating-point `number`.
 */
export function normalizeQuickAddWage(raw: string, locale: Locale = 'vi'): string | null {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact || compact.startsWith('-') || compact.startsWith('+')) return null;

  const hasDot = compact.includes('.');
  const hasComma = compact.includes(',');

  let canonical = compact;
  if (hasDot && hasComma) {
    const lastDot = compact.lastIndexOf('.');
    const lastComma = compact.lastIndexOf(',');
    if (lastComma > lastDot) {
      // Vietnamese/European grouping: 4.500,50 -> 4500.50
      if (!/^\d{1,3}(?:\.\d{3})+,\d{1,4}$/.test(compact)) return null;
      canonical = compact.replace(/\./g, '').replace(',', '.');
    } else {
      // English grouping: 4,500.50 -> 4500.50
      if (!/^\d{1,3}(?:,\d{3})+\.\d{1,4}$/.test(compact)) return null;
      canonical = compact.replace(/,/g, '');
    }
  } else if (hasDot) {
    if (/^\d{1,3}(?:\.\d{3})+$/.test(compact) && locale === 'vi') {
      canonical = compact.replace(/\./g, '');
    } else if (/^\d{1,3}(?:\.\d{3}){2,}$/.test(compact)) {
      canonical = compact.replace(/\./g, '');
    } else if (/^\d+\.\d{3}$/.test(compact)) {
      // Reject ambiguous single dot followed by 3 digits in non-vi locales (e.g. "500.000")
      // so thousands grouping is never silently saved as 1000x smaller.
      return null;
    }
  } else if (hasComma) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(compact) && locale === 'en') {
      canonical = compact.replace(/,/g, '');
    } else if (/^\d{1,3}(?:,\d{3}){2,}$/.test(compact)) {
      canonical = compact.replace(/,/g, '');
    } else if (/^\d+,\d{3}$/.test(compact)) {
      // Reject ambiguous single comma followed by 3 digits in non-en locales (e.g. "4,500")
      // so thousands grouping is never silently saved as 1000x smaller.
      return null;
    } else if (/^\d+,\d{1,4}$/.test(compact)) {
      canonical = compact.replace(',', '.');
    } else {
      return null;
    }
  }

  if (!CANONICAL_WAGE_RE.test(canonical)) return null;
  // Strip redundant leading zeros in the integer part while keeping at least one digit.
  const [intPartRaw = '0', fracPart] = canonical.split('.');
  const intPart = intPartRaw.replace(/^0+(?=\d)/, '') || '0';
  const normalized = fracPart !== undefined ? `${intPart}.${fracPart}` : intPart;
  return CANONICAL_WAGE_RE.test(normalized) ? normalized : null;
}

export interface QuickAddEmployeeDraft {
  displayName: string;
  jobTitle?: string | null;
  phone?: string | null;
  baseWage: string;
  effectiveFrom?: string | null;
  contractType?: HrSelfOnboardingContractType;
  termMonths?: string | number | null;
  region?: HrSelfOnboardingVnRegion;
  localizationPack?: HrLocalizationPack;
}

export type BuiltQuickAddEmployeeInput =
  | { ok: true; payload: HrEmployeeAddInput }
  | {
      ok: false;
      reason:
        | 'validation-name'
        | 'validation-wage'
        | 'validation-date'
        | 'validation-phone'
        | 'validation-term';
    };

export function parseFixedTermMonths(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'number' ? String(raw) : raw.trim();
  if (!/^\d{1,2}$/.test(text)) return null;
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 36) return null;
  return parsed;
}

function cleanNoNul(raw: string | null | undefined, maxLen: number): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\u0000')) return undefined;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen).trim();
}

/**
 * Builds a contract-aligned `hr.payroll.employee.add` payload for Quick-Add.
 * On Global orgs (`localizationPack === 'global'`), the VN wage region selector is hidden
 * and `region: 'I'` is passed silently to satisfy the shared contract schema.
 */
export function buildQuickAddEmployeeInput(
  draft: QuickAddEmployeeDraft,
  locale: Locale = 'vi',
  todayOverride?: string,
): BuiltQuickAddEmployeeInput {
  const displayName = cleanNoNul(draft.displayName, 200);
  if (!displayName) {
    return { ok: false, reason: 'validation-name' };
  }

  const baseWage = normalizeQuickAddWage(draft.baseWage, locale);
  if (!baseWage) {
    return { ok: false, reason: 'validation-wage' };
  }

  const rawDate = draft.effectiveFrom?.trim() || todayOverride || vietnamTodayDate();
  if (!isValidCalendarIsoDate(rawDate)) {
    return { ok: false, reason: 'validation-date' };
  }

  const rawPhone = draft.phone?.trim() ?? '';
  let phone: string | undefined;
  if (rawPhone.length > 0) {
    if (rawPhone.length < 6 || rawPhone.length > 40 || !PHONE_RE.test(rawPhone)) {
      return { ok: false, reason: 'validation-phone' };
    }
    phone = rawPhone;
  }

  const jobTitle = cleanNoNul(draft.jobTitle, 160);
  const contractType: HrSelfOnboardingContractType = draft.contractType ?? 'indefinite';
  let termMonths: number | undefined;
  if (contractType === 'fixed_term') {
    const parsedTerm = parseFixedTermMonths(draft.termMonths);
    if (parsedTerm === null) {
      return { ok: false, reason: 'validation-term' };
    }
    termMonths = parsedTerm;
  }
  const region: HrSelfOnboardingVnRegion = shouldShowVnRegionField(draft.localizationPack)
    ? (draft.region ?? 'I')
    : 'I';

  return {
    ok: true,
    payload: {
      displayName,
      ...(jobTitle ? { jobTitle } : {}),
      ...(phone ? { phone } : {}),
      isForeign: false,
      workPermitExempt: false,
      employment: {
        effectiveFrom: rawDate,
        contractType,
        ...(termMonths !== undefined ? { termMonths } : {}),
        region,
        baseWage,
        payBasis: 'monthly',
        taxResident: true,
      },
    },
  };
}

export function buildSelfOnboardingInviteListInput(options?: {
  status?: HrSelfOnboardingStatus;
  employeeId?: string | null;
}): HrPreboardingInviteListInput {
  const cleanEmployeeId = options?.employeeId?.trim();
  return {
    inviteKind: 'employee_self_onboarding',
    ...(options?.status ? { status: options.status } : {}),
    ...(cleanEmployeeId ? { employeeId: cleanEmployeeId } : {}),
  };
}

export function buildSelfOnboardingInviteCreateInput(params: {
  employeeId: string;
  displayName?: string | null;
  phone?: string | null;
  expectedStartDate?: string | null;
  expiresInHours?: number;
}): HrPreboardingInviteCreateInput {
  const displayName = cleanNoNul(params.displayName, 200);
  const rawPhone = params.phone?.trim() ?? '';
  const phone =
    rawPhone.length >= 6 && rawPhone.length <= 40 && PHONE_RE.test(rawPhone)
      ? rawPhone
      : undefined;
  const rawStart = params.expectedStartDate?.trim() ?? '';
  const expectedStartDate = DATE_RE.test(rawStart) ? rawStart : undefined;
  const expiresInHours =
    params.expiresInHours !== undefined && Number.isInteger(params.expiresInHours)
      ? Math.max(1, Math.min(24 * 30, params.expiresInHours))
      : HR_PREBOARDING_DEFAULT_EXPIRY_HOURS;

  return {
    employeeId: params.employeeId.trim(),
    inviteKind: 'employee_self_onboarding',
    ...(displayName ? { displayName } : {}),
    ...(phone ? { phone } : {}),
    ...(expectedStartDate ? { expectedStartDate } : {}),
    expiresInHours,
  };
}

/**
 * Strictly validates and constructs a one-time self-onboarding capability URL (`/-/preboard#<token>`).
 * Keeps the raw 256-bit token strictly in the URL fragment and enforces SERVER_POLICY origin checks.
 */
export function buildPreboardingShareUrl(
  serverUrl: string,
  target: { path?: string | null | undefined; token?: string | null | undefined },
  options?: { policy?: ServerPolicy; explicitAppUrl?: string | null },
): string | null {
  const apiOrigin = normalizeServerUrl(serverUrl);
  if (!apiOrigin) return null;
  if (options?.policy && !serverAllowed(options.policy, apiOrigin)) return null;
  const webOrigin = resolveWebAppOrigin(apiOrigin, options?.explicitAppUrl);
  if (!webOrigin) return null;

  let pathToken: string | null = null;
  if (typeof target.path === 'string') {
    const trimmed = target.path.trim();
    const expectedPrefix = `${HR_PREBOARDING_PAGE_PATH}#`;
    if (!trimmed.startsWith(expectedPrefix)) return null;
    const candidate = trimmed.slice(expectedPrefix.length);
    if (!HR_PREBOARDING_TOKEN_PATTERN.test(candidate)) return null;
    pathToken = candidate;
  }

  let explicitToken: string | null = null;
  if (typeof target.token === 'string') {
    const candidate = target.token.trim();
    if (!HR_PREBOARDING_TOKEN_PATTERN.test(candidate)) return null;
    explicitToken = candidate;
  }

  if (pathToken && explicitToken && pathToken !== explicitToken) return null;
  const resolvedToken = pathToken ?? explicitToken;
  if (!resolvedToken) return null;

  const candidateUrl = `${webOrigin}${HR_PREBOARDING_PAGE_PATH}#${resolvedToken}`;
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== webOrigin) return null;
  if (parsed.pathname !== HR_PREBOARDING_PAGE_PATH) return null;
  if (parsed.search !== '' || parsed.hash !== `#${resolvedToken}`) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  return parsed.toString();
}

export function formatPreboardingShareMessage(params: {
  displayName: string;
  url: string;
  translate: Translate;
}): string {
  const cleanName = cleanNoNul(params.displayName, 200) ?? '';
  return params.translate('hr.selfOnboarding.share.messageTemplate', {
    name: cleanName,
    url: params.url,
  });
}

export function resolveInitialSelfOnboardingFilter(
  focusedFilter: 'payroll_blocking' | 'pending_review' | null | undefined,
  focusSignal = 0,
): HrSelfOnboardingRosterFilter {
  if (focusSignal > 0 && focusedFilter) {
    return focusedFilter;
  }
  return 'all';
}

export function buildEmployeeRosterListInput(
  filter: HrSelfOnboardingRosterFilter,
  limit = HR_SELF_ONBOARDING_VERIFY_LIMIT,
): HrEmployeeListInput {
  const safeLimit = Math.max(1, Math.min(HR_SELF_ONBOARDING_VERIFY_LIMIT, Math.trunc(limit)));
  switch (filter) {
    case 'payroll_blocking':
      return { status: 'active', missing: 'payroll_blocking', limit: safeLimit };
    case 'docs':
      return { status: 'active', missing: 'docs', limit: safeLimit };
    case 'pending_review':
      return { status: 'active', onboarding: 'submitted', limit: safeLimit };
    case 'complete':
      return { status: 'active', missing: 'complete', limit: safeLimit };
    case 'all':
    default:
      return { status: 'active', limit: safeLimit };
  }
}

export interface EmployeeCompletenessView {
  done: number;
  total: number;
  payrollBlockingMissing: readonly HrSelfOnboardingPayrollBlockingField[];
  profileDocsMissing: readonly HrSelfOnboardingProfileDocMissing[];
  hasPayrollBlocker: boolean;
  hasMissingDocs: boolean;
  isComplete: boolean;
  isPendingReview: boolean;
  hasPendingInvite: boolean;
  latestStatus: HrSelfOnboardingStatus | null;
  latestInviteId: string | null;
}

/**
 * Deterministic VN vs Global onboarding completeness summary for an HR Ops employee row.
 * Suppresses VN-only fields (`insuranceNumber`, `tax_commitment_08`) on Global orgs as defense-in-depth.
 */
export function resolveEmployeeCompletenessView(
  emp: HrEmployeeSummary,
  localizationPack: HrLocalizationPack = 'vn',
): EmployeeCompletenessView {
  const isGlobal = isGlobalHrPack(localizationPack);
  const rawPayrollMissing = emp.payrollBlockingMissing ?? [];
  const payrollBlockingMissing = isGlobal
    ? rawPayrollMissing.filter((key) => key !== 'insuranceNumber')
    : rawPayrollMissing;

  const rawDocsMissing = emp.profileDocsMissing ?? [];
  const profileDocsMissing = isGlobal
    ? rawDocsMissing.filter((key) => key !== 'tax_commitment_08')
    : rawDocsMissing;

  const total =
    typeof emp.completenessTotal === 'number' && emp.completenessTotal > 0
      ? emp.completenessTotal
      : Math.max(1, payrollBlockingMissing.length + profileDocsMissing.length);

  const fallbackDone = Math.max(
    0,
    total - payrollBlockingMissing.length - profileDocsMissing.length,
  );
  const done =
    typeof emp.completenessDone === 'number' && emp.completenessDone >= 0
      ? Math.min(total, emp.completenessDone)
      : fallbackDone;

  const hasPayrollBlocker = payrollBlockingMissing.length > 0;
  const hasMissingDocs = profileDocsMissing.length > 0;
  const isComplete = !hasPayrollBlocker && !hasMissingDocs && done >= total;
  const latestStatus = emp.latestSelfOnboardingStatus ?? null;

  return {
    done,
    total,
    payrollBlockingMissing,
    profileDocsMissing,
    hasPayrollBlocker,
    hasMissingDocs,
    isComplete,
    isPendingReview: latestStatus === 'submitted',
    hasPendingInvite: latestStatus === 'pending',
    latestStatus,
    latestInviteId: emp.latestSelfOnboardingInviteId ?? null,
  };
}

export function matchesEmployeeRosterFilter(
  emp: HrEmployeeSummary,
  filter: HrSelfOnboardingRosterFilter,
  localizationPack: HrLocalizationPack = 'vn',
): boolean {
  const view = resolveEmployeeCompletenessView(emp, localizationPack);
  switch (filter) {
    case 'all':
      return true;
    case 'payroll_blocking':
      return view.hasPayrollBlocker;
    case 'docs':
      return view.hasMissingDocs;
    case 'pending_review':
      return view.isPendingReview;
    case 'complete':
      return view.isComplete;
  }
}

export function rosterFilterLabelKey(filter: HrSelfOnboardingRosterFilter): MessageKey {
  switch (filter) {
    case 'all':
      return 'hr.selfOnboarding.roster.filters.all';
    case 'payroll_blocking':
      return 'hr.selfOnboarding.roster.filters.payrollBlocking';
    case 'docs':
      return 'hr.selfOnboarding.roster.filters.docs';
    case 'pending_review':
      return 'hr.selfOnboarding.roster.filters.pendingReview';
    case 'complete':
      return 'hr.selfOnboarding.roster.filters.complete';
  }
}

export function payrollBlockingFieldLabelKey(
  field: HrSelfOnboardingPayrollBlockingField,
  localizationPack: HrLocalizationPack = 'vn',
): MessageKey {
  switch (field) {
    case 'nationalId':
      return isGlobalHrPack(localizationPack)
        ? 'hr.selfOnboarding.fields.nationalIdGlobal'
        : 'hr.selfOnboarding.fields.nationalIdVn';
    case 'bankPayout':
      return 'hr.selfOnboarding.fields.bankPayout';
    case 'taxCode':
      return isGlobalHrPack(localizationPack)
        ? 'hr.selfOnboarding.fields.taxCodeGlobal'
        : 'hr.selfOnboarding.fields.taxCodeVn';
    case 'insuranceNumber':
      return 'hr.selfOnboarding.fields.insuranceNumberVn';
  }
}

export function profileDocMissingLabelKey(
  docKey: HrSelfOnboardingProfileDocMissing,
  localizationPack: HrLocalizationPack = 'vn',
): MessageKey {
  switch (docKey) {
    case 'birthDate':
      return 'hr.selfOnboarding.docs.birthDate';
    case 'phone':
      return 'hr.selfOnboarding.docs.phone';
    case 'address':
      return 'hr.selfOnboarding.docs.address';
    case 'emergencyContact':
      return 'hr.selfOnboarding.docs.emergencyContact';
    case 'cccd_id':
      return isGlobalHrPack(localizationPack)
        ? 'hr.selfOnboarding.docs.cccdIdGlobal'
        : 'hr.selfOnboarding.docs.cccdIdVn';
    case 'tax_commitment_08':
      return 'hr.selfOnboarding.docs.taxCommitment08';
    case 'health_check':
      return 'hr.selfOnboarding.docs.healthCheck';
    case 'degree_certificate':
      return 'hr.selfOnboarding.docs.degreeCertificate';
  }
}

export function selfOnboardingStatusLabelKey(status: HrSelfOnboardingStatus): MessageKey {
  switch (status) {
    case 'pending':
      return 'hr.selfOnboarding.status.pending';
    case 'submitted':
      return 'hr.selfOnboarding.status.submitted';
    case 'approved':
      return 'hr.selfOnboarding.status.approved';
    case 'rejected':
      return 'hr.selfOnboarding.status.rejected';
    case 'revoked':
      return 'hr.selfOnboarding.status.revoked';
  }
}

export function selfOnboardingStatusBadgeTone(
  status: HrSelfOnboardingStatus,
): 'info' | 'warn' | 'success' | 'danger' {
  switch (status) {
    case 'submitted':
      return 'warn';
    case 'approved':
      return 'success';
    case 'rejected':
    case 'revoked':
      return 'danger';
    case 'pending':
    default:
      return 'info';
  }
}

export function contractTypeLabelKey(contractType: HrSelfOnboardingContractType): MessageKey {
  switch (contractType) {
    case 'indefinite':
      return 'hr.selfOnboarding.quickAdd.contract.indefinite';
    case 'fixed_term':
      return 'hr.selfOnboarding.quickAdd.contract.fixedTerm';
    case 'none':
      return 'hr.selfOnboarding.quickAdd.contract.none';
  }
}

export function filterSubmittedSelfOnboardingInvites(
  invites: readonly HrPreboardingInviteSummary[],
): HrPreboardingInviteSummary[] {
  return invites
    .filter(
      (invite) =>
        invite.status === 'submitted' && invite.inviteKind === 'employee_self_onboarding',
    )
    .sort((a, b) => {
      const aTime = a.submittedAt ?? a.createdAt;
      const bTime = b.submittedAt ?? b.createdAt;
      return bTime.localeCompare(aTime);
    });
}

export type MaskedIndicatorKey =
  | 'nationalId'
  | 'taxCode'
  | 'insuranceNumber'
  | 'bankAccount'
  | 'emergencyContact';

export interface MaskedPresenceIndicator {
  key: MaskedIndicatorKey;
  present: boolean;
  labelKey: MessageKey;
}

/**
 * Returns default masked presence badges for a submitted self-onboarding review card.
 * Plaintext PII is never shown by default, and VN social insurance (`insuranceNumber`)
 * is hidden on Global orgs.
 */
export function getVisibleMaskedIndicators(
  invite: HrPreboardingInviteSummary,
  localizationPack: HrLocalizationPack = 'vn',
): MaskedPresenceIndicator[] {
  const isGlobal = isGlobalHrPack(localizationPack);
  const items: MaskedPresenceIndicator[] = [
    {
      key: 'nationalId',
      present: invite.hasNationalId,
      labelKey: isGlobal
        ? 'hr.selfOnboarding.fields.nationalIdGlobal'
        : 'hr.selfOnboarding.fields.nationalIdVn',
    },
    {
      key: 'taxCode',
      present: invite.hasTaxCode,
      labelKey: isGlobal
        ? 'hr.selfOnboarding.fields.taxCodeGlobal'
        : 'hr.selfOnboarding.fields.taxCodeVn',
    },
    {
      key: 'bankAccount',
      present: invite.hasBankAccount,
      labelKey: 'hr.selfOnboarding.fields.bankPayout',
    },
  ];
  if (!isGlobal) {
    items.push({
      key: 'insuranceNumber',
      present: invite.hasInsuranceNumber,
      labelKey: 'hr.selfOnboarding.fields.insuranceNumberVn',
    });
  }
  if (invite.hasEmergencyContact !== undefined) {
    items.push({
      key: 'emergencyContact',
      present: invite.hasEmergencyContact,
      labelKey: 'hr.selfOnboarding.docs.emergencyContact',
    });
  }
  return items;
}

export function canReviewSelfOnboardingInvite(
  role: OrgRole,
  invite: Pick<HrPreboardingInviteSummary, 'status' | 'inviteKind'>,
): boolean {
  return (
    canManageHrSelfOnboarding(role) &&
    invite.status === 'submitted' &&
    invite.inviteKind === 'employee_self_onboarding'
  );
}

export function canRevokeSelfOnboardingInvite(
  role: OrgRole,
  invite: Pick<HrPreboardingInviteSummary, 'status' | 'inviteKind'>,
): boolean {
  return (
    canManageHrSelfOnboarding(role) &&
    invite.status === 'pending' &&
    invite.inviteKind === 'employee_self_onboarding'
  );
}

export function isPendingSelfOnboardingInviteExpired(
  invite: Pick<HrPreboardingInviteSummary, 'expiresAt'>,
  nowMs = Date.now(),
): boolean {
  const expMs = Date.parse(invite.expiresAt);
  return Number.isFinite(expMs) && expMs <= nowMs;
}

export function filterPendingSelfOnboardingInvites(
  invites: readonly HrPreboardingInviteSummary[],
  employeeId?: string | null,
  nowMs = Date.now(),
): HrPreboardingInviteSummary[] {
  const targetEmployeeId = employeeId?.trim() || null;
  return invites
    .filter(
      (invite) =>
        invite.status === 'pending' &&
        invite.inviteKind === 'employee_self_onboarding' &&
        (targetEmployeeId === null || invite.employeeId === targetEmployeeId),
    )
    .sort((a, b) => {
      const aExpired = isPendingSelfOnboardingInviteExpired(a, nowMs) ? 1 : 0;
      const bExpired = isPendingSelfOnboardingInviteExpired(b, nowMs) ? 1 : 0;
      if (aExpired !== bExpired) return aExpired - bExpired;
      return b.createdAt.localeCompare(a.createdAt);
    });
}
