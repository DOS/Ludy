// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight recruiting (#3425, part of #3403 Stage 3 slice 3b-2): openings, candidate pipeline,
// calendar interview scheduling, 1-click hire to payroll_employee + payroll_employment, PDPL erase,
// and pseudonymized brief reads for recruiting coworker Ly (hr.recruiting_brief).
//
// Owners and admins only (MANAGERS / OWNERS), reinforced by RESTRICTIVE le_scope + owner_admin RLS policies.
// Audit facts carry IDs, stages, counts, and changed field names (plus auditValue on payroll baseWage),
// never candidate PII or raw notes. Calendar interview event titles carry the opening role only, never candidate PII.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { acquireAdvisoryXactLock, busyOf, hostCalendarLockKey, kernelManifest, workingHoursOf } from '@ludy/kernel';
import {
  CALENDAR_RANGE_MAX_DAYS,
  HR_ERASED_NAME,
  HR_INTERVIEW_BOOKING_PAGE_PATH,
  HR_PDPL_CONSENT_VERSION,
  auditValue,
  isEffectiveHoliday,
  isGlobalPack,
  tableWrite,
  weekdayOf,
  zHrCandidateAdd,
  zHrCandidateEdit,
  zHrCandidateHire,
  zHrCandidateList,
  zHrCandidateMoveStage,
  zHrCandidateRef,
  zHrCandidateScheduleInterview,
  zHrCandidateSourceChannel,
  zHrInterviewerList,
  zHrInterviewBookingLinkCancel,
  zHrInterviewBookingLinkCreate,
  zHrInterviewSlotsAsk,
  zHrOpeningAdd,
  zHrOpeningClose,
  zHrOpeningEdit,
  zHrOpeningList,
  zHrRecruitingBriefAsk,
  zHrRecruitingBriefAudit,
  zonedDate,
  zonedInstant,
  type HrCandidateEraseResult,
  type HrCandidateHireResult,
  type HrCandidateInterviewCancelled,
  type HrCandidateInterviewScheduled,
  type HrCandidateReturningHistory,
  type HrCandidateSource,
  type HrCandidateSourceChannel,
  type HrCandidateStage,
  type HrCandidateView,
  type HrCandidateWritten,
  type HrContractType,
  type HrInterviewerOption,
  type HrInterviewBookingLinkCancelled,
  type HrInterviewBookingLinkCreated,
  type HrInterviewBookingLinkItem,
  type HrInterviewBookingLinkStatus,
  type HrInterviewSlotsResult,
  type HrJobOpeningStatus,
  type HrOpeningView,
  type HrOpeningWritten,
  type HrPayFunction,
  type HrRegion,
  type HrReturningApplicationItem,
  type HrReturningMatchMode,
  type HrScorecardRecommendation,
  type LocalizationPack,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, sha256Hex, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  INTERVIEW_DURATION_MAX_MINUTES,
  INTERVIEW_DURATION_MIN_MINUTES,
  candidatePhoneLookupVariants,
  checkCandidateTransition,
  money,
  normalizeCandidateEmail,
  normalizeCandidatePhone,
  rankInterviewSlots,
  type InterviewInterval,
} from '@ludy/l10n-vn';
import {
  DEPENDENT_COLUMNS,
  EMPLOYEE_COLUMNS,
  EMPLOYMENT,
  EMPLOYMENT_COLUMNS,
  MANAGERS,
  OWNERS,
  assertLegalEntityAllowed,
  prepareEmploymentTerms,
  resolveDepartment,
  resolveEntity,
  userOf,
} from './employees.ts';
import { orgIncludeVietnamHolidays } from './holidays.ts';
import { hrManifest } from './manifest.ts';
import {
  computeSuggestedProbationEndOn,
  loadActiveDepartmentIdByName,
  loadHandoverOffer,
  lockHandoverPreboardingInvite,
  syncPreboardingEmployeeForHire,
} from './recruiting-handover.ts';

const OPENING_INSERT_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'department_id',
  'title',
  'department_name',
  'contract_type',
  'region',
  'pay_function',
  'budget_min_wage',
  'budget_max_wage',
  'required_skills',
  'public_enabled',
  'public_description',
  'work_location',
  'status',
  'closed_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const OPENING_EDIT_COLUMNS = [
  'department_id',
  'title',
  'department_name',
  'contract_type',
  'region',
  'pay_function',
  'budget_min_wage',
  'budget_max_wage',
  'required_skills',
  'public_enabled',
  'public_description',
  'work_location',
  'updated_at',
] as const;

export const CANDIDATE = hrManifest.tables.ludy_hr.candidate;

function sourceFromChannel(channel: HrCandidateSourceChannel): HrCandidateSource {
  switch (channel) {
    case 'topcv':
    case 'linkedin':
    case 'vietnamworks':
    case 'itviec':
    case 'careerviet':
      return 'job_board';
    case 'zalo_oa':
      return 'zalo_oa';
    case 'facebook':
      return 'facebook';
    case 'referral':
      return 'referral';
    case 'other':
      return 'other';
    case 'careers_site':
    case 'direct':
      return 'direct';
  }
}
const CANDIDATE_INSERT_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'opening_id',
  'source',
  'source_channel',
  'referred_by_employee_id',
  'display_name',
  'email',
  'phone',
  'stage',
  'years_experience',
  'matched_skills',
  'expected_wage',
  'agreed_wage',
  'planned_start_on',
  'notes',
  'pdpl_consented_at',
  'pdpl_consent_version',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const CANDIDATE_EDIT_COLUMNS = [
  'opening_id',
  'source',
  'source_channel',
  'referred_by_employee_id',
  'display_name',
  'email',
  'phone',
  'years_experience',
  'matched_skills',
  'expected_wage',
  'agreed_wage',
  'planned_start_on',
  'notes',
  'updated_at',
] as const;

const BOOKING_LINK_INSERT_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'candidate_id',
  'job_opening_id',
  'interviewer_user_id',
  'token_hash',
  'slot_options',
  'time_zone',
  'expires_at',
  'status',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const BOOKING_LINK_CANCEL_COLUMNS = ['status', 'cancelled_at', 'cancelled_by', 'updated_at'] as const;
const MAX_ACTIVE_BOOKING_LINKS_PER_CANDIDATE = 5;

const CALENDAR_EVENT_COLUMNS = [
  'org_id',
  'id',
  'user_id',
  'starts_at',
  'ends_at',
  'time_zone',
  'title',
  'kind',
  'status',
  'cancelled_by',
  'cancelled_at',
  'created_by',
  'created_at',
] as const;

const isoInstant = (value: Date | string): string => (typeof value === 'string' ? value : value.toISOString());
const isoInstantNullable = (value: Date | string | null): string | null => (value === null ? null : isoInstant(value));
const isoDateNullable = (value: Date | string | null): string | null =>
  value === null ? null : typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);

function normalizeSkills(skills: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of skills) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function assertBudgetOrder(minWage: string | null, maxWage: string | null): void {
  if (minWage !== null && maxWage !== null && money(maxWage).lessThan(money(minWage))) {
    throw new DomainError('HR_OPENING_BUDGET_ORDER', 422, 'Mức lương tối đa phải lớn hơn hoặc bằng tối thiểu');
  }
}

export const openingNotFound = () => new DomainError('HR_OPENING_NOT_FOUND', 404, 'Không tìm thấy vị trí tuyển dụng này');
export const candidateNotFound = () => new DomainError('HR_CANDIDATE_NOT_FOUND', 404, 'Không tìm thấy ứng viên này');
export const candidateErased = () => new DomainError('HR_CANDIDATE_ERASED', 409, 'Hồ sơ ứng viên này đã được xóa theo yêu cầu');

const INTERVIEWER_ROLES = ['owner', 'admin', 'member'] as const;
type InterviewerRole = (typeof INTERVIEWER_ROLES)[number];
const INTERVIEWER_ROLE_ORDER: Record<InterviewerRole, number> = { owner: 0, admin: 1, member: 2 };

export async function resolveInterviewerUserId(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor'>,
  requestedUserId?: string,
): Promise<string> {
  if (requestedUserId === undefined) return userOf(ctx.actor);
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', requestedUserId)
    .where('role', 'in', [...INTERVIEWER_ROLES])
    .executeTakeFirst();
  if (!member) {
    throw new DomainError(
      'HR_INTERVIEWER_INVALID',
      422,
      'Người phỏng vấn phải là thành viên hoạt động của tổ chức (không phải người chỉ xem)',
    );
  }
  return member.user_id;
}

export async function loadInterviewerNames(
  ctx: Pick<QueryContext, 'trx'>,
  userIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const names = new Map<string, string>();
  if (unique.length === 0) return names;
  // Member names/emails come from the control plane solely through ludy_kernel.member_profiles(uuid[]).
  const { rows } = await sql<{ user_id: string; email: string; display_name: string | null }>`
    SELECT user_id, email, display_name
      FROM ludy_kernel.member_profiles(${unique}::uuid[])`.execute(ctx.trx);
  for (const r of rows) {
    const label = r.display_name?.trim() || r.email?.trim() || r.user_id;
    names.set(r.user_id, label);
  }
  return names;
}

async function hasActiveInterview(ctx: Pick<CommandContext, 'trx' | 'orgId'>, interviewEventId: string | null): Promise<boolean> {
  if (!interviewEventId) return false;
  const row = await ctx.trx
    .selectFrom('ludy_kernel.calendar_event')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', interviewEventId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  return Boolean(row);
}

type LockedInterviewEvent = {
  id: string;
  user_id: string;
  kind: string;
  status: string;
};

/**
 * Recruiting interviews are org-owned hiring invites linked from a locked `ludy_hr.candidate` row and managed by
 * org `owner` and `admin` roles (`MANAGERS`, reinforced by RESTRICTIVE `owner_admin` + `le_scope` RLS on
 * `ludy_hr.candidate`, and `OWNERS` for `candidate.erase`). Unlike `kernel.calendar.event.cancel` (which is open
 * to `member` editors for their own personal calendar blocks and therefore requires `user_id = actor.userId`), any
 * `owner` or `admin` managing the candidate within `ctx.orgId` and the candidate's legal-entity scope may reschedule
 * or cancel that candidate's linked `kind = 'manual'` interview event, even when another `owner` or `admin` booked it.
 * Lookup and cancellation are strictly scoped to `(org_id = ctx.orgId AND id = candidate.interview_event_id)` from the
 * locked candidate row, never a caller-supplied `eventId`.
 */
async function lockLinkedInterviewEvent(ctx: CommandContext, interviewEventId: string | null): Promise<LockedInterviewEvent | undefined> {
  if (!interviewEventId) return undefined;
  return ctx.trx
    .selectFrom('ludy_kernel.calendar_event')
    .select(['id', 'user_id', 'kind', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', interviewEventId)
    .forUpdate()
    .executeTakeFirst();
}

async function cancelLockedInterviewEvent(
  ctx: CommandContext,
  cancelledByUserId: string,
  event: LockedInterviewEvent | undefined,
): Promise<string | null> {
  if (!event || (event.kind !== 'manual' && event.kind !== 'booking') || event.status !== 'active') return null;
  await ctx.trx
    .updateTable('ludy_kernel.calendar_event')
    .set({ status: 'cancelled', cancelled_by: cancelledByUserId, cancelled_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', event.id)
    .where('kind', 'in', ['manual', 'booking'])
    .where('status', '=', 'active')
    .execute();
  return event.id;
}

async function cancelLinkedInterviewEvent(
  ctx: CommandContext,
  cancelledByUserId: string,
  interviewEventId: string | null,
): Promise<string | null> {
  const event = await lockLinkedInterviewEvent(ctx, interviewEventId);
  return cancelLockedInterviewEvent(ctx, cancelledByUserId, event);
}

const CANDIDATE_STAGE_TRANSITION_INSERT_COLUMNS = [
  'org_id',
  'legal_entity_id',
  'candidate_id',
  'from_stage',
  'to_stage',
  'occurred_at',
  'created_by',
  'created_at',
] as const;

export const CANDIDATE_STAGE_TRANSITION_WRITE = tableWrite(
  hrManifest.tables,
  'ludy_hr',
  'candidate_stage_transition',
  CANDIDATE_STAGE_TRANSITION_INSERT_COLUMNS,
);

export async function recordCandidateStageTransition(
  ctx: CommandContext,
  params: {
    legalEntityId: string;
    candidateId: string;
    fromStage: HrCandidateStage | null;
    toStage: HrCandidateStage;
    createdBy: string | null;
  },
): Promise<void> {
  await ctx.trx
    .insertInto('ludy_hr.candidate_stage_transition')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: params.legalEntityId,
      candidate_id: params.candidateId,
      from_stage: params.fromStage,
      to_stage: params.toStage,
      occurred_at: ctx.now,
      created_by: params.createdBy,
      created_at: ctx.now,
    })
    .execute();
}

export async function lockOpening(ctx: CommandContext, openingId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_hr.job_opening')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', openingId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw openingNotFound();
  return row;
}

export async function lockCandidate(ctx: CommandContext, candidateId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_hr.candidate')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', candidateId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw candidateNotFound();
  return row;
}

async function resolveReferrerEmployee(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  referredByEmployeeId: string,
  legalEntityId: string,
): Promise<string> {
  const emp = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'legal_entity_id', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', referredByEmployeeId)
    .executeTakeFirst();
  if (!emp || emp.erased_at !== null) {
    throw new DomainError('HR_REFERRER_NOT_FOUND', 422, 'Không tìm thấy nhân viên giới thiệu hoạt động trong tổ chức');
  }
  if (emp.legal_entity_id !== legalEntityId) {
    throw new DomainError('HR_REFERRER_WRONG_ENTITY', 422, 'Nhân viên giới thiệu không thuộc cùng pháp nhân với ứng viên');
  }
  return emp.id;
}

async function loadOpeningForCandidate(ctx: CommandContext, openingId: string, expectedLegalEntityId?: string, allowClosed = false) {
  const opening = await ctx.trx
    .selectFrom('ludy_hr.job_opening')
    .select(['id', 'legal_entity_id', 'department_id', 'department_name', 'title', 'status', 'contract_type', 'region', 'pay_function', 'required_skills', 'budget_min_wage', 'budget_max_wage'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', openingId)
    .forShare()
    .executeTakeFirst();
  if (!opening) throw openingNotFound();
  if (expectedLegalEntityId !== undefined && opening.legal_entity_id !== expectedLegalEntityId) {
    throw new DomainError('HR_CANDIDATE_WRONG_ENTITY', 422, 'Vị trí tuyển dụng không thuộc pháp nhân của ứng viên');
  }
  if (!allowClosed && opening.status !== 'open') {
    throw new DomainError('HR_OPENING_CLOSED', 409, 'Vị trí tuyển dụng này đã đóng, không thể nhận thêm ứng viên');
  }
  return opening;
}

function workingWindowsInRange(
  hours: WorkingHours,
  fromMs: number,
  toMs: number,
  includeVietnamDefaults = true,
): InterviewInterval[] {
  if (toMs <= fromMs) return [];
  const out: InterviewInterval[] = [];
  let date = zonedDate(hours.timeZone, fromMs - DAY_MS);
  const lastDate = zonedDate(hours.timeZone, toMs + DAY_MS);
  const nextDate = (isoDay: string): string => {
    const [y, m, d] = isoDay.split('-').map(Number) as [number, number, number];
    return new Date(Date.UTC(y, m - 1, d) + DAY_MS).toISOString().slice(0, 10);
  };
  for (let guard = 0; date <= lastDate && guard < CALENDAR_RANGE_MAX_DAYS + 3; guard++, date = nextDate(date)) {
    if (isEffectiveHoliday(date, undefined, includeVietnamDefaults)) continue;
    const weekday = weekdayOf(date);
    const dayWindows = hours.windows.filter((w) => w.weekday === weekday).sort((a, b) => a.start - b.start);
    for (const w of dayWindows) {
      const startMs = Math.max(fromMs, zonedInstant(hours.timeZone, date, w.start));
      const endMs = Math.min(toMs, zonedInstant(hours.timeZone, date, w.end));
      if (endMs > startMs) {
        out.push({ startIso: new Date(startMs).toISOString(), endIso: new Date(endMs).toISOString() });
      }
    }
  }
  return out;
}

const DAY_MS = 86_400_000;

export interface HrRecruitingBriefReturningApplicant {
  priorApplicationCount: number;
  previousOpeningTitle: string | null;
  previousStage: HrCandidateStage;
  previousAppliedDate: string;
  previousYearsExperience: number | null;
  previousMatchedSkills: string[];
  previousScorecardCount: number;
  previousRecommendations: HrScorecardRecommendation[];
  previousAverageScore: string | null;
  previousNotes: string[];
}

export interface HrRecruitingBriefReadInput {
  language: 'vi' | 'en';
  openingTitle: string;
  departmentName: string | null;
  stage: HrCandidateStage;
  yearsExperience: number | null;
  matchedSkills: string[];
  missingSkills: string[];
  skillsRequiredCount: number;
  expectedWage: string | null;
  budgetMinWage: string | null;
  budgetMaxWage: string | null;
  agreedWage: string | null;
  startDate: string | null;
  hasScheduledInterview: boolean;
  notes: string[];
  returningApplicant?: HrRecruitingBriefReturningApplicant | null;
}

export interface HrRecruitingBriefSnapshot {
  candidateId: string;
  input: HrRecruitingBriefReadInput;
  forbidden: string[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------------

export const openingList = defineQuery({
  name: 'hr.recruiting.opening.list',
  input: zHrOpeningList,
  access: MANAGERS,
  handler: async (ctx, input): Promise<HrOpeningView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_hr.job_opening as o')
      .select([
        'o.id',
        'o.legal_entity_id',
        'o.department_id',
        'o.title',
        'o.department_name',
        'o.contract_type',
        'o.region',
        'o.pay_function',
        'o.budget_min_wage',
        'o.budget_max_wage',
        'o.required_skills',
        'o.public_enabled',
        'o.public_description',
        'o.work_location',
        'o.status',
        'o.closed_at',
        'o.created_at',
        'o.updated_at',
        sql<number>`(SELECT pg_catalog.count(*)::int FROM ludy_hr.candidate c WHERE c.org_id = o.org_id AND c.opening_id = o.id)`.as('candidate_count'),
      ])
      .where('o.org_id', '=', ctx.orgId);
    if (input.status !== 'all') q = q.where('o.status', '=', input.status);
    if (input.legalEntityId !== undefined) q = q.where('o.legal_entity_id', '=', input.legalEntityId);
    const rows = await q.orderBy('o.updated_at', 'desc').orderBy('o.id', 'desc').limit(input.limit).execute();
    return rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      departmentId: r.department_id,
      title: r.title,
      departmentName: r.department_name,
      contractType: r.contract_type as HrContractType,
      region: r.region as HrRegion,
      payFunction: r.pay_function as HrPayFunction,
      budgetMinWage: r.budget_min_wage,
      budgetMaxWage: r.budget_max_wage,
      requiredSkills: r.required_skills,
      publicEnabled: Boolean(r.public_enabled),
      publicDescription: r.public_description ?? null,
      workLocation: r.work_location ?? null,
      status: r.status as HrJobOpeningStatus,
      closedAt: isoInstantNullable(r.closed_at),
      candidateCount: Number(r.candidate_count ?? 0),
      createdAt: isoInstant(r.created_at),
      updatedAt: isoInstant(r.updated_at),
    }));
  },
});

function toCandidateView(
  r: {
    id: string;
    legal_entity_id: string;
    opening_id: string | null;
    opening_title: string | null;
    opening_department_id: string | null;
    opening_department_name: string | null;
    display_name: string;
    email: string | null;
    phone: string | null;
    stage: HrCandidateStage;
    source: HrCandidateSource;
    source_channel: string | null;
    referred_by_employee_id: string | null;
    referrer_display_name: string | null;
    referrer_erased_at: Date | string | null;
    applied_via_careers: boolean;
    pdpl_consented_at: Date | string | null;
    cv_filename: string | null;
    cv_size_bytes: number | null;
    cv_storage_key: string | null;
    years_experience: number | null;
    matched_skills: string[];
    expected_wage: string | null;
    agreed_wage: string | null;
    planned_start_on: Date | string | null;
    notes: string | null;
    active_interview_event_id: string | null;
    interviewer_user_id: string | null;
    interview_starts_at: Date | string | null;
    interview_ends_at: Date | string | null;
    hired_employee_id: string | null;
    hired_at: Date | string | null;
    erased_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  interviewerNames: ReadonlyMap<string, string>,
  returningCounts?: ReadonlyMap<string, number>,
): HrCandidateView {
  const erased = r.erased_at !== null;
  const hasActive = r.active_interview_event_id !== null;
  const interviewerUserId = hasActive ? r.interviewer_user_id : null;
  return {
    id: r.id,
    legalEntityId: r.legal_entity_id,
    openingId: r.opening_id,
    openingTitle: r.opening_title ?? null,
    departmentId: r.opening_department_id ?? null,
    departmentName: r.opening_department_name ?? null,
    displayName: erased ? HR_ERASED_NAME : r.display_name,
    email: erased ? null : r.email,
    phone: erased ? null : r.phone,
    stage: r.stage,
    source: r.source,
    sourceChannel: erased ? null : ((r.source_channel as HrCandidateSourceChannel | null) ?? null),
    referredByEmployeeId: erased ? null : r.referred_by_employee_id,
    referredByEmployeeName: erased || r.referrer_erased_at !== null ? null : (r.referrer_display_name ?? null),
    appliedViaCareers: Boolean(r.applied_via_careers),
    pdplConsentedAt: isoInstantNullable(r.pdpl_consented_at),
    hasCv: !erased && r.cv_storage_key !== null,
    cvFilename: erased ? null : r.cv_filename,
    cvSizeBytes: erased ? null : r.cv_size_bytes,
    yearsExperience: r.years_experience,
    matchedSkills: r.matched_skills,
    expectedWage: r.expected_wage,
    agreedWage: r.agreed_wage,
    plannedStartOn: isoDateNullable(r.planned_start_on),
    notes: erased ? null : r.notes,
    interviewEventId: r.active_interview_event_id,
    interviewStartsAt: hasActive ? isoInstantNullable(r.interview_starts_at) : null,
    interviewEndsAt: hasActive ? isoInstantNullable(r.interview_ends_at) : null,
    interviewerUserId,
    interviewerName: interviewerUserId ? (interviewerNames.get(interviewerUserId) ?? null) : null,
    hiredEmployeeId: r.hired_employee_id,
    hiredAt: isoInstantNullable(r.hired_at),
    erasedAt: isoInstantNullable(r.erased_at),
    returningCount: erased ? 0 : (returningCounts?.get(r.id) ?? 0),
    createdAt: isoInstant(r.created_at),
    updatedAt: isoInstant(r.updated_at),
  };
}

function buildReturningMatchPredicates(
  normEmail: string | null,
  phoneVariants: readonly string[],
) {
  if (normEmail && phoneVariants.length > 0) {
    return sql<boolean>`(
      (c.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(c.email)) = ${normEmail})
      OR (c.phone IS NOT NULL AND pg_catalog.regexp_replace(c.phone, '[^0-9]', '', 'g') = ANY(${phoneVariants}::text[]))
    )`;
  }
  if (normEmail) {
    return sql<boolean>`(c.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(c.email)) = ${normEmail})`;
  }
  return sql<boolean>`(c.phone IS NOT NULL AND pg_catalog.regexp_replace(c.phone, '[^0-9]', '', 'g') = ANY(${phoneVariants}::text[]))`;
}

async function loadReturningCounts(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  rows: ReadonlyArray<{
    id: string;
    legal_entity_id: string;
    email: string | null;
    phone: string | null;
    created_at: Date | string;
    erased_at: Date | string | null;
    pdpl_consented_at: Date | string | null;
  }>,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const active = rows
    .filter((r) => r.erased_at === null && r.pdpl_consented_at !== null)
    .map((r) => ({
      id: r.id,
      legal_entity_id: r.legal_entity_id,
      norm_email: normalizeCandidateEmail(r.email),
      phone_variants: candidatePhoneLookupVariants(normalizeCandidatePhone(r.phone)),
      created_at: isoInstant(r.created_at),
    }))
    .filter((r) => r.norm_email !== null || r.phone_variants.length > 0);

  if (active.length === 0) return counts;

  const { rows: countRows } = await sql<{ id: string; n: number }>`
    SELECT t.id, COUNT(c.id)::int AS n
    FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(active)}::jsonb)
      AS t(id uuid, legal_entity_id uuid, norm_email text, phone_variants text[], created_at timestamptz)
    JOIN ludy_hr.candidate c
      ON c.org_id = ${ctx.orgId}::uuid
     AND c.legal_entity_id = t.legal_entity_id
     AND c.erased_at IS NULL
     AND c.pdpl_consented_at IS NOT NULL
     AND (c.created_at, c.id) < (t.created_at, t.id)
     AND (
       (t.norm_email IS NOT NULL AND c.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(c.email)) = t.norm_email)
       OR (
         pg_catalog.cardinality(t.phone_variants) > 0
         AND c.phone IS NOT NULL
         AND pg_catalog.regexp_replace(c.phone, '[^0-9]', '', 'g') = ANY(t.phone_variants)
       )
     )
    GROUP BY t.id
  `.execute(ctx.trx);

  for (const r of countRows) {
    counts.set(r.id, Number(r.n));
  }
  return counts;
}

interface ReturningRawItem {
  id: string;
  opening_id: string | null;
  opening_title: string | null;
  stage: HrCandidateStage;
  display_name: string;
  email: string | null;
  phone: string | null;
  years_experience: number | null;
  matched_skills: string[];
  notes: string | null;
  created_at: Date | string;
  matchedBy: HrReturningMatchMode;
  scorecardCount: number;
  latestRecommendation: HrScorecardRecommendation | null;
  averageScore: string | null;
  recommendations: HrScorecardRecommendation[];
  scorecardNotes: string[];
}

async function loadReturningApplications(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  target: {
    id: string;
    legal_entity_id: string;
    email: string | null;
    phone: string | null;
    created_at: Date | string;
    erased_at: Date | string | null;
    pdpl_consented_at: Date | string | null;
  },
  opts?: {
    includeLatestDetails?: boolean;
    includeNotes?: boolean;
  },
): Promise<{ totalCount: number; previousApplications: HrReturningApplicationItem[]; rawPool: ReturningRawItem[] }> {
  if (target.erased_at !== null || target.pdpl_consented_at === null) {
    return { totalCount: 0, previousApplications: [], rawPool: [] };
  }
  const normEmail = normalizeCandidateEmail(target.email);
  const normPhone = normalizeCandidatePhone(target.phone);
  const phoneVariants = candidatePhoneLookupVariants(normPhone);
  if (!normEmail && phoneVariants.length === 0) {
    return { totalCount: 0, previousApplications: [], rawPool: [] };
  }

  const targetCreatedAt = isoInstant(target.created_at);
  const matchPred = buildReturningMatchPredicates(normEmail, phoneVariants);
  const priorPred = sql<boolean>`(c.created_at, c.id) < (${targetCreatedAt}::timestamptz, ${target.id}::uuid)`;

  const [countRow, rows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', target.legal_entity_id)
      .where('c.erased_at', 'is', null)
      .where('c.pdpl_consented_at', 'is not', null)
      .where(priorPred)
      .where(matchPred)
      .executeTakeFirstOrThrow(),
    ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) =>
        join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
      )
      .select([
        'c.id',
        'c.opening_id',
        'o.title as opening_title',
        'c.stage',
        'c.display_name',
        'c.email',
        'c.phone',
        'c.years_experience',
        'c.matched_skills',
        'c.notes',
        'c.created_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', target.legal_entity_id)
      .where('c.erased_at', 'is', null)
      .where('c.pdpl_consented_at', 'is not', null)
      .where(priorPred)
      .where(matchPred)
      .orderBy('c.created_at', 'desc')
      .orderBy('c.id', 'desc')
      .limit(10)
      .execute(),
  ]);

  const totalCount = Number(countRow.n);
  if (rows.length === 0) {
    return { totalCount, previousApplications: [], rawPool: [] };
  }

  const prevIds = rows.map((r) => r.id);
  const latestPrevId = rows[0]!.id;
  const includeLatestDetails = opts?.includeLatestDetails === true;
  const includeNotes = includeLatestDetails && opts?.includeNotes === true;

  const [{ rows: aggRows }, latestScRows] = await Promise.all([
    sql<{
      candidate_id: string;
      scorecard_count: number;
      latest_recommendation: string | null;
      average_score: string | null;
    }>`
      SELECT
        sc.candidate_id,
        COUNT(DISTINCT sc.id)::int AS scorecard_count,
        (ARRAY_AGG(sc.recommendation ORDER BY sc.created_at DESC, sc.id DESC))[1] AS latest_recommendation,
        ROUND(AVG((elem->>'score')::numeric), 2)::text AS average_score
      FROM ludy_hr.interview_scorecard sc
      LEFT JOIN LATERAL pg_catalog.jsonb_array_elements(
        CASE WHEN pg_catalog.jsonb_typeof(sc.criteria) = 'array' THEN sc.criteria ELSE '[]'::jsonb END
      ) elem ON (elem ? 'score') AND (elem->>'score') ~ '^[0-9]+(\\.[0-9]+)?$'
      WHERE sc.org_id = ${ctx.orgId}::uuid
        AND sc.legal_entity_id = ${target.legal_entity_id}::uuid
        AND sc.candidate_id = ANY(${prevIds}::uuid[])
      GROUP BY sc.candidate_id
    `.execute(ctx.trx),
    includeLatestDetails
      ? ctx.trx
          .selectFrom('ludy_hr.interview_scorecard as sc')
          .select(['sc.recommendation', 'sc.notes'])
          .where('sc.org_id', '=', ctx.orgId)
          .where('sc.legal_entity_id', '=', target.legal_entity_id)
          .where('sc.candidate_id', '=', latestPrevId)
          .orderBy('sc.created_at', 'desc')
          .orderBy('sc.id', 'desc')
          .limit(20)
          .execute()
      : Promise.resolve([] as Array<{ recommendation: string; notes: string | null }>),
  ]);

  const aggByCand = new Map(aggRows.map((a) => [a.candidate_id, a]));

  const rawPool: ReturningRawItem[] = rows.map((r, index) => {
    const emailMatch = normEmail !== null && normalizeCandidateEmail(r.email) === normEmail;
    const phoneMatch = normPhone !== null && normalizeCandidatePhone(r.phone) === normPhone;
    const matchedBy: HrReturningMatchMode =
      emailMatch && phoneMatch ? 'both' : emailMatch ? 'email' : 'phone';
    const agg = aggByCand.get(r.id);
    const isLatest = index === 0;
    return {
      id: r.id,
      opening_id: r.opening_id,
      opening_title: r.opening_title ?? null,
      stage: r.stage as HrCandidateStage,
      display_name: r.display_name,
      email: r.email,
      phone: r.phone,
      years_experience: r.years_experience,
      matched_skills: r.matched_skills,
      notes: includeNotes && isLatest ? r.notes : null,
      created_at: r.created_at,
      matchedBy,
      scorecardCount: Number(agg?.scorecard_count ?? 0),
      latestRecommendation: (agg?.latest_recommendation as HrScorecardRecommendation | null | undefined) ?? null,
      averageScore: agg?.average_score ?? null,
      recommendations: isLatest
        ? latestScRows.map((s) => s.recommendation as HrScorecardRecommendation)
        : [],
      scorecardNotes:
        includeNotes && isLatest
          ? latestScRows.map((s) => s.notes?.trim() ?? '').filter((n) => n.length > 0)
          : [],
    };
  });

  const previousApplications: HrReturningApplicationItem[] = rawPool.map((r) => ({
    candidateId: r.id,
    openingId: r.opening_id,
    openingTitle: r.opening_title,
    stage: r.stage,
    appliedAt: isoInstant(r.created_at),
    yearsExperience: r.years_experience,
    matchedSkills: r.matched_skills,
    scorecardCount: r.scorecardCount,
    latestRecommendation: r.latestRecommendation,
    averageScore: r.averageScore,
    matchedBy: r.matchedBy,
  }));

  return { totalCount, previousApplications, rawPool };
}

export const candidateList = defineQuery({
  name: 'hr.recruiting.candidate.list',
  input: zHrCandidateList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrCandidateView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) => join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'))
      .leftJoin('ludy_hr.payroll_employee as ref_emp', (join) =>
        join.onRef('ref_emp.org_id', '=', 'c.org_id').onRef('ref_emp.id', '=', 'c.referred_by_employee_id'),
      )
      .leftJoin('ludy_kernel.calendar_event as e', (join) =>
        join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.interview_event_id').on('e.status', '=', 'active'),
      )
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.opening_id',
        'o.title as opening_title',
        'o.department_id as opening_department_id',
        'o.department_name as opening_department_name',
        'c.display_name',
        'c.email',
        'c.phone',
        'c.stage',
        'c.source',
        'c.source_channel',
        'c.referred_by_employee_id',
        'ref_emp.display_name as referrer_display_name',
        'ref_emp.erased_at as referrer_erased_at',
        'c.applied_via_careers',
        'c.pdpl_consented_at',
        'c.cv_filename',
        'c.cv_size_bytes',
        'c.cv_storage_key',
        'c.years_experience',
        'c.matched_skills',
        'c.expected_wage',
        'c.agreed_wage',
        'c.planned_start_on',
        'c.notes',
        'e.id as active_interview_event_id',
        'e.user_id as interviewer_user_id',
        'c.interview_starts_at',
        'c.interview_ends_at',
        'c.hired_employee_id',
        'c.hired_at',
        'c.erased_at',
        'c.created_at',
        'c.updated_at',
      ])
      .where('c.org_id', '=', ctx.orgId);
    if (input.openingId !== undefined) q = q.where('c.opening_id', '=', input.openingId);
    if (input.stage !== undefined) q = q.where('c.stage', '=', input.stage);
    if (input.source !== undefined) q = q.where('c.source', '=', input.source);
    if (input.sourceChannel !== undefined) q = q.where('c.source_channel', '=', input.sourceChannel);
    if (input.cursor !== undefined) {
      // Compare against the cursor row's stored microsecond timestamptz in PostgreSQL rather than an ISO millisecond
      // copy so candidates created or updated within the same millisecond paginate deterministically without gaps or duplicates.
      q = q.where(
        sql<boolean>`EXISTS (SELECT 1 FROM ludy_hr.candidate cur WHERE cur.org_id = ${ctx.orgId}::uuid AND cur.id = ${input.cursor}::uuid AND (c.updated_at, c.id) < (cur.updated_at, cur.id))`,
      );
    }
    const rows = await q.orderBy('c.updated_at', 'desc').orderBy('c.id', 'desc').limit(input.limit).execute();
    const [interviewerNames, returningCounts] = await Promise.all([
      loadInterviewerNames(
        ctx,
        rows.map((r) => (r.active_interview_event_id !== null ? r.interviewer_user_id : null)),
      ),
      loadReturningCounts(ctx, rows),
    ]);
    return rows.map((r) => toCandidateView(r, interviewerNames, returningCounts));
  },
});

export const candidateGet = defineQuery({
  name: 'hr.recruiting.candidate.get',
  input: zHrCandidateRef,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<HrCandidateView> => {
    const row = await ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) => join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'))
      .leftJoin('ludy_hr.payroll_employee as ref_emp', (join) =>
        join.onRef('ref_emp.org_id', '=', 'c.org_id').onRef('ref_emp.id', '=', 'c.referred_by_employee_id'),
      )
      .leftJoin('ludy_kernel.calendar_event as e', (join) =>
        join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.interview_event_id').on('e.status', '=', 'active'),
      )
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.opening_id',
        'o.title as opening_title',
        'o.department_id as opening_department_id',
        'o.department_name as opening_department_name',
        'c.display_name',
        'c.email',
        'c.phone',
        'c.stage',
        'c.source',
        'c.source_channel',
        'c.referred_by_employee_id',
        'ref_emp.display_name as referrer_display_name',
        'ref_emp.erased_at as referrer_erased_at',
        'c.applied_via_careers',
        'c.pdpl_consented_at',
        'c.cv_filename',
        'c.cv_size_bytes',
        'c.cv_storage_key',
        'c.years_experience',
        'c.matched_skills',
        'c.expected_wage',
        'c.agreed_wage',
        'c.planned_start_on',
        'c.notes',
        'e.id as active_interview_event_id',
        'e.user_id as interviewer_user_id',
        'c.interview_starts_at',
        'c.interview_ends_at',
        'c.hired_employee_id',
        'c.hired_at',
        'c.erased_at',
        'c.created_at',
        'c.updated_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.candidateId)
      .executeTakeFirst();
    if (!row) throw candidateNotFound();
    const [interviewerNames, returningCounts] = await Promise.all([
      loadInterviewerNames(
        ctx,
        row.active_interview_event_id !== null ? [row.interviewer_user_id] : [],
      ),
      loadReturningCounts(ctx, [row]),
    ]);
    return toCandidateView(row, interviewerNames, returningCounts);
  },
});

export const candidateReturningHistory = defineQuery({
  name: 'hr.recruiting.candidate.returning_history',
  input: zHrCandidateRef,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<HrCandidateReturningHistory> => {
    const row = await ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .select(['c.id', 'c.legal_entity_id', 'c.email', 'c.phone', 'c.created_at', 'c.erased_at', 'c.pdpl_consented_at'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.candidateId)
      .executeTakeFirst();
    if (!row) throw candidateNotFound();
    const { totalCount, previousApplications } = await loadReturningApplications(ctx, row);
    return {
      candidateId: row.id,
      returningCount: totalCount,
      previousApplications,
    };
  },
});

function parseBookingSlots(raw: unknown): Array<{ startIso: string; endIso: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ startIso: string; endIso: string }> = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === 'object' &&
      typeof (item as { startIso?: unknown }).startIso === 'string' &&
      typeof (item as { endIso?: unknown }).endIso === 'string'
    ) {
      out.push({
        startIso: (item as { startIso: string }).startIso,
        endIso: (item as { endIso: string }).endIso,
      });
    }
  }
  return out;
}

export const interviewBookingLinkList = defineQuery({
  name: 'hr.recruiting.interview_booking.list',
  input: zHrCandidateRef,
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<HrInterviewBookingLinkItem[]> => {
    const cand = await ctx.trx
      .selectFrom('ludy_hr.candidate')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst();
    if (!cand) throw candidateNotFound();
    if (cand.erased_at !== null) return [];

    const rows = await ctx.trx
      .selectFrom('ludy_hr.interview_booking_link')
      .select([
        'id',
        'candidate_id',
        'job_opening_id',
        'interviewer_user_id',
        'slot_options',
        'time_zone',
        'expires_at',
        'status',
        'chosen_starts_at',
        'chosen_ends_at',
        'booked_event_id',
        'booked_at',
        'cancelled_at',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', cand.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(50)
      .execute();

    const interviewerNames = await loadInterviewerNames(
      ctx,
      rows.map((r) => r.interviewer_user_id),
    );
    const nowMs = Date.now();
    return rows.map((r) => {
      const expiresMs = r.expires_at instanceof Date ? r.expires_at.getTime() : Date.parse(String(r.expires_at));
      const effectiveStatus: HrInterviewBookingLinkStatus =
        r.status === 'active' && Number.isFinite(expiresMs) && expiresMs <= nowMs
          ? 'expired'
          : (r.status as HrInterviewBookingLinkStatus);
      return {
        id: r.id,
        candidateId: r.candidate_id,
        jobOpeningId: r.job_opening_id,
        interviewerUserId: r.interviewer_user_id,
        interviewerName: r.interviewer_user_id ? (interviewerNames.get(r.interviewer_user_id) ?? null) : null,
        slots: parseBookingSlots(r.slot_options),
        timeZone: r.time_zone,
        status: effectiveStatus,
        expiresAt: isoInstant(r.expires_at),
        chosenStartsAt: isoInstantNullable(r.chosen_starts_at),
        chosenEndsAt: isoInstantNullable(r.chosen_ends_at),
        bookedEventId: r.booked_event_id,
        bookedAt: isoInstantNullable(r.booked_at),
        cancelledAt: isoInstantNullable(r.cancelled_at),
        createdAt: isoInstant(r.created_at),
      };
    });
  },
});

export const interviewersList = defineQuery({
  name: 'hr.recruiting.interviewers.list',
  input: zHrInterviewerList,
  access: MANAGERS,
  handler: async (ctx): Promise<HrInterviewerOption[]> => {
    const memberRows = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where('role', 'in', [...INTERVIEWER_ROLES])
      .orderBy('created_at', 'asc')
      .orderBy('user_id', 'asc')
      .execute();
    const names = await loadInterviewerNames(
      ctx,
      memberRows.map((m) => m.user_id),
    );
    return memberRows
      .map((m) => ({
        userId: m.user_id,
        displayName: names.get(m.user_id) ?? m.user_id,
        role: m.role as InterviewerRole,
      }))
      .sort(
        (a, b) =>
          INTERVIEWER_ROLE_ORDER[a.role] - INTERVIEWER_ROLE_ORDER[b.role] ||
          a.displayName.localeCompare(b.displayName, 'vi') ||
          a.userId.localeCompare(b.userId),
      );
  },
});

export async function computeInterviewSlots(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor'>,
  input: {
    interviewerUserId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    durationMinutes?: number | undefined;
    maxSlots?: number | undefined;
    minGapMinutes?: number | undefined;
    stepMinutes?: number | undefined;
    exceptEventId?: string | undefined;
  },
): Promise<HrInterviewSlotsResult> {
  const targetUserId = await resolveInterviewerUserId(ctx, input.interviewerUserId);
  const nowMs = Date.now();
  const fromMs = input.from ? Date.parse(input.from) : nowMs;
  const toMs = input.to ? Date.parse(input.to) : fromMs + 14 * DAY_MS;
  if (toMs <= fromMs || toMs - fromMs > 31 * DAY_MS) {
    throw new DomainError('VALIDATION', 422, 'Khoảng tìm lịch phỏng vấn tối đa 31 ngày');
  }
  const { hours, saved } = await workingHoursOf(ctx, targetUserId);
  const [busy, includeVietnamDefaults] = await Promise.all([
    busyOf(ctx, targetUserId, new Date(fromMs - DAY_MS), new Date(toMs + DAY_MS), input.exceptEventId),
    orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
  ]);
  const workingWindows = workingWindowsInRange(hours, fromMs, toMs, includeVietnamDefaults);
  const busyIntervals: InterviewInterval[] = busy.map((b) => ({
    startIso: new Date(b.start).toISOString(),
    endIso: new Date(b.end).toISOString(),
  }));
  const slots = rankInterviewSlots({
    workingWindows,
    busyIntervals,
    durationMinutes: input.durationMinutes ?? 60,
    maxSlots: input.maxSlots ?? 10,
    minGapMinutes: input.minGapMinutes ?? 0,
    ...(input.stepMinutes === undefined ? {} : { stepMinutes: input.stepMinutes }),
    afterIso: new Date(Math.max(fromMs, nowMs)).toISOString(),
  });
  return {
    timeZone: hours.timeZone,
    hoursSaved: saved,
    slots,
  };
}

export const interviewSlotsQuery = defineQuery({
  name: 'hr.recruiting.interview_slots',
  input: zHrInterviewSlotsAsk,
  access: MANAGERS,
  handler: async (ctx, input): Promise<HrInterviewSlotsResult> => computeInterviewSlots(ctx, input),
});

// Audited sensitive read for recruiting coworker Ly: loads pseudonymized inputs + forbidden candidate PII.
// Free-text candidate notes stay excluded by default unless the caller explicitly opts in with `includeNotes: true`.
export const recruitingBriefRead = defineQuery({
  name: 'hr.recruiting.brief.read',
  input: zHrRecruitingBriefAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  auditDetail: (input) => ({ lang: input.lang, include_notes: input.includeNotes ? 'true' : 'false' }),
  handler: async (ctx, input): Promise<HrRecruitingBriefSnapshot> => {
    const row = await ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) => join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'))
      .leftJoin('ludy_kernel.calendar_event as e', (join) =>
        join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.interview_event_id').on('e.status', '=', 'active'),
      )
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.display_name',
        'c.email',
        'c.phone',
        'c.stage',
        'c.years_experience',
        'c.matched_skills',
        'c.expected_wage',
        'c.agreed_wage',
        'c.planned_start_on',
        'c.notes',
        'e.id as active_interview_event_id',
        'c.created_at',
        'c.erased_at',
        'c.pdpl_consented_at',
        'o.title as opening_title',
        'o.department_name as opening_department_name',
        'o.required_skills as opening_required_skills',
        'o.budget_min_wage as opening_budget_min_wage',
        'o.budget_max_wage as opening_budget_max_wage',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.candidateId)
      .executeTakeFirst();
    if (!row) throw candidateNotFound();
    if (row.erased_at !== null) throw candidateErased();

    const requiredSkills = row.opening_required_skills ?? [];
    const matchedSkills = row.matched_skills ?? [];
    const matchedLower = new Set(matchedSkills.map((s) => s.trim().toLowerCase()));
    const missingSkills = requiredSkills.filter((s) => !matchedLower.has(s.trim().toLowerCase()));

    const forbiddenSet = new Set<string>();
    const addForbidden = (v: string | null | undefined) => {
      const trimmed = v?.trim();
      if (!trimmed) return;
      forbiddenSet.add(trimmed);
    };
    const addCandidateForbidden = (name: string | null | undefined, email: string | null | undefined, phone: string | null | undefined) => {
      addForbidden(name);
      if (name) {
        const nameParts = name.trim().split(/\s+/).filter(Boolean);
        if (nameParts.length >= 3) {
          const given = nameParts.slice(1).join(' ');
          if (given.length >= 4) forbiddenSet.add(given);
        }
      }
      addForbidden(email);
      addForbidden(phone);
      if (email) {
        const localPart = email.split('@')[0]?.trim();
        if (localPart && localPart.length >= 3) forbiddenSet.add(localPart);
      }
    };
    addCandidateForbidden(row.display_name, row.email, row.phone);

    const includeNotes = input.includeNotes === true;
    const { totalCount, rawPool } = await loadReturningApplications(ctx, row, {
      includeLatestDetails: true,
      includeNotes,
    });
    const latestPrev = rawPool[0] ?? null;
    if (latestPrev) {
      addCandidateForbidden(latestPrev.display_name, latestPrev.email, latestPrev.phone);
    }

    const notes = includeNotes && row.notes && row.notes.trim() !== '' ? [row.notes.trim()] : [];
    const returningApplicant: HrRecruitingBriefReturningApplicant | null = latestPrev
      ? {
          priorApplicationCount: totalCount,
          previousOpeningTitle: latestPrev.opening_title,
          previousStage: latestPrev.stage,
          previousAppliedDate: isoDateNullable(latestPrev.created_at) ?? isoInstant(latestPrev.created_at).slice(0, 10),
          previousYearsExperience: latestPrev.years_experience,
          previousMatchedSkills: latestPrev.matched_skills,
          previousScorecardCount: latestPrev.scorecardCount,
          previousRecommendations: latestPrev.recommendations,
          previousAverageScore: latestPrev.averageScore,
          previousNotes: includeNotes
            ? [
                ...(latestPrev.notes && latestPrev.notes.trim() !== '' ? [latestPrev.notes.trim()] : []),
                ...latestPrev.scorecardNotes,
              ]
            : [],
        }
      : null;

    return {
      candidateId: row.id,
      input: {
        language: input.lang,
        openingTitle: row.opening_title ?? (input.lang === 'vi' ? 'Tuyển dụng nhân sự' : 'Open role'),
        departmentName: row.opening_department_name ?? null,
        stage: row.stage,
        yearsExperience: row.years_experience,
        matchedSkills,
        missingSkills,
        skillsRequiredCount: requiredSkills.length,
        expectedWage: row.expected_wage,
        budgetMinWage: row.opening_budget_min_wage ?? null,
        budgetMaxWage: row.opening_budget_max_wage ?? null,
        agreedWage: row.agreed_wage,
        startDate: isoDateNullable(row.planned_start_on),
        hasScheduledInterview: row.active_interview_event_id !== null,
        notes,
        returningApplicant,
      },
      forbidden: [...forbiddenSet],
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------------------

export const openingAdd = defineCommand({
  name: 'hr.recruiting.opening.add',
  input: zHrOpeningAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'job_opening', OPENING_INSERT_COLUMNS)],
  handler: async (ctx, input): Promise<HrOpeningWritten> => {
    const userId = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    const dept = input.departmentId ? await resolveDepartment(ctx, input.departmentId, legalEntityId) : null;
    const minWage = input.budgetMinWage ?? null;
    const maxWage = input.budgetMaxWage ?? null;
    assertBudgetOrder(minWage, maxWage);
    const skills = normalizeSkills(input.requiredSkills);
    const payFunction = input.payFunction ?? dept?.payFunction ?? 'admin';
    const departmentName = input.departmentName !== undefined ? input.departmentName : (dept?.name ?? null);
    const publicEnabled = input.publicEnabled ?? false;
    const publicDescription = input.publicDescription ?? null;
    const workLocation = input.workLocation ?? null;
    const row = await ctx.trx
      .insertInto('ludy_hr.job_opening')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        department_id: dept?.id ?? null,
        title: input.title,
        department_name: departmentName,
        contract_type: input.contractType,
        region: input.region,
        pay_function: payFunction,
        budget_min_wage: minWage,
        budget_max_wage: maxWage,
        required_skills: skills,
        public_enabled: publicEnabled,
        public_description: publicDescription,
        work_location: workLocation,
        status: 'open',
        closed_at: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'legal_entity_id', 'status'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      openingId: row.id,
      legalEntityId: row.legal_entity_id,
      departmentId: dept?.id ?? null,
      contractType: input.contractType,
      region: input.region,
      payFunction,
      skillsCount: skills.length,
      publicEnabled,
      hasBudget: minWage !== null || maxWage !== null,
    });
    return {
      openingId: row.id,
      legalEntityId: row.legal_entity_id,
      status: row.status as HrJobOpeningStatus,
    };
  },
});

export const openingEdit = defineCommand({
  name: 'hr.recruiting.opening.edit',
  input: zHrOpeningEdit,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.job_opening', id: input.openingId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'job_opening', OPENING_EDIT_COLUMNS)],
  handler: async (ctx, input): Promise<HrOpeningWritten> => {
    const existing = await lockOpening(ctx, input.openingId);
    const nextMin = input.budgetMinWage !== undefined ? input.budgetMinWage : existing.budget_min_wage;
    const nextMax = input.budgetMaxWage !== undefined ? input.budgetMaxWage : existing.budget_max_wage;
    assertBudgetOrder(nextMin, nextMax);

    const set: Partial<{
      department_id: string | null;
      title: string;
      department_name: string | null;
      contract_type: HrContractType;
      region: HrRegion;
      pay_function: HrPayFunction;
      budget_min_wage: string | null;
      budget_max_wage: string | null;
      required_skills: string[];
      public_enabled: boolean;
      public_description: string | null;
      work_location: string | null;
      updated_at: Date;
    }> = {};
    const changed: string[] = [];

    if (input.departmentId !== undefined) {
      if (input.departmentId === null) {
        set.department_id = null;
      } else {
        const dept = await resolveDepartment(ctx, input.departmentId, existing.legal_entity_id, existing.department_id);
        set.department_id = dept.id;
        if (input.departmentName === undefined && existing.department_name === null) {
          set.department_name = dept.name;
          changed.push('departmentName');
        }
      }
      changed.push('departmentId');
    }
    if (input.title !== undefined) {
      set.title = input.title;
      changed.push('title');
    }
    if (input.departmentName !== undefined) {
      set.department_name = input.departmentName;
      changed.push('departmentName');
    }
    if (input.contractType !== undefined) {
      set.contract_type = input.contractType;
      changed.push('contractType');
    }
    if (input.region !== undefined) {
      set.region = input.region;
      changed.push('region');
    }
    if (input.payFunction !== undefined) {
      set.pay_function = input.payFunction;
      changed.push('payFunction');
    }
    if (input.budgetMinWage !== undefined) {
      set.budget_min_wage = input.budgetMinWage;
      changed.push('budgetMinWage');
    }
    if (input.budgetMaxWage !== undefined) {
      set.budget_max_wage = input.budgetMaxWage;
      changed.push('budgetMaxWage');
    }
    if (input.requiredSkills !== undefined) {
      set.required_skills = normalizeSkills(input.requiredSkills);
      changed.push('requiredSkills');
    }
    if (input.publicEnabled !== undefined) {
      set.public_enabled = input.publicEnabled;
      changed.push('publicEnabled');
    }
    if (input.publicDescription !== undefined) {
      set.public_description = input.publicDescription;
      changed.push('publicDescription');
    }
    if (input.workLocation !== undefined) {
      set.work_location = input.workLocation;
      changed.push('workLocation');
    }

    if (changed.length > 0) {
      set.updated_at = ctx.now;
      await ctx.trx.updateTable('ludy_hr.job_opening').set(set).where('org_id', '=', ctx.orgId).where('id', '=', existing.id).execute();
    }
    ctx.audit({ openingId: existing.id, legalEntityId: existing.legal_entity_id, changed });
    return {
      openingId: existing.id,
      legalEntityId: existing.legal_entity_id,
      status: existing.status as HrJobOpeningStatus,
    };
  },
});

export const openingClose = defineCommand({
  name: 'hr.recruiting.opening.close',
  input: zHrOpeningClose,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.job_opening', id: input.openingId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'job_opening', ['status', 'closed_at', 'updated_at'])],
  handler: async (ctx, input): Promise<HrOpeningWritten> => {
    const existing = await lockOpening(ctx, input.openingId);
    const nextStatus: HrJobOpeningStatus = input.reopen ? 'open' : 'closed';
    const closedAt = input.reopen ? null : (existing.closed_at ?? ctx.now);
    await ctx.trx
      .updateTable('ludy_hr.job_opening')
      .set({ status: nextStatus, closed_at: closedAt, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    ctx.audit({ openingId: existing.id, legalEntityId: existing.legal_entity_id, status: nextStatus, reopened: input.reopen });
    return { openingId: existing.id, legalEntityId: existing.legal_entity_id, status: nextStatus };
  },
});

export const candidateAdd = defineCommand({
  name: 'hr.recruiting.candidate.add',
  input: zHrCandidateAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', CANDIDATE_INSERT_COLUMNS),
    CANDIDATE_STAGE_TRANSITION_WRITE,
  ],
  handler: async (ctx, input): Promise<HrCandidateWritten> => {
    const userId = userOf(ctx.actor);
    let legalEntityId: string;
    if (input.openingId) {
      const opening = await loadOpeningForCandidate(ctx, input.openingId, input.legalEntityId);
      legalEntityId = opening.legal_entity_id;
    } else {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    }
    const skills = normalizeSkills(input.matchedSkills);
    const referrerId = input.referredByEmployeeId
      ? await resolveReferrerEmployee(ctx, input.referredByEmployeeId, legalEntityId)
      : null;
    const effectiveSource: HrCandidateSource =
      referrerId !== null && input.source === 'direct'
        ? 'referral'
        : input.sourceChannel && input.source === 'direct'
          ? sourceFromChannel(input.sourceChannel)
          : input.source;
    const effectiveSourceChannel: HrCandidateSourceChannel | null =
      referrerId !== null && input.source === 'direct'
        ? 'referral'
        : (input.sourceChannel ?? null);
    const row = await ctx.trx
      .insertInto('ludy_hr.candidate')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        opening_id: input.openingId ?? null,
        source: effectiveSource,
        source_channel: effectiveSourceChannel,
        referred_by_employee_id: referrerId,
        display_name: input.displayName,
        email: input.email ?? null,
        phone: input.phone ?? null,
        stage: 'applied',
        years_experience: input.yearsExperience ?? null,
        matched_skills: skills,
        expected_wage: input.expectedWage ?? null,
        agreed_wage: input.agreedWage ?? null,
        planned_start_on: input.plannedStartOn ?? null,
        notes: input.notes ?? null,
        ...(input.pdplConsent === true
          ? { pdpl_consented_at: ctx.now, pdpl_consent_version: HR_PDPL_CONSENT_VERSION }
          : {}),
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'legal_entity_id', 'stage'])
      .executeTakeFirstOrThrow();
    await recordCandidateStageTransition(ctx, {
      legalEntityId: row.legal_entity_id,
      candidateId: row.id,
      fromStage: null,
      toStage: 'applied',
      createdBy: userId,
    });
    ctx.audit({
      candidateId: row.id,
      legalEntityId: row.legal_entity_id,
      openingId: input.openingId ?? null,
      source: effectiveSource,
      hasReferrer: referrerId !== null,
      email: auditValue(CANDIDATE, 'email', input.email ?? null),
      phone: auditValue(CANDIDATE, 'phone', input.phone ?? null),
      skillsCount: skills.length,
    });
    return { candidateId: row.id, legalEntityId: row.legal_entity_id, stage: row.stage };
  },
});

export const candidateEdit = defineCommand({
  name: 'hr.recruiting.candidate.edit',
  input: zHrCandidateEdit,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', CANDIDATE_EDIT_COLUMNS)],
  handler: async (ctx, input): Promise<HrCandidateWritten> => {
    const existing = await lockCandidate(ctx, input.candidateId);
    if (existing.erased_at !== null) throw candidateErased();
    if (existing.stage === 'hired') {
      throw new DomainError('HR_CANDIDATE_HIRED', 409, 'Ứng viên đã nhận việc; hãy cập nhật hồ sơ bên Nhân viên');
    }

    const set: Partial<{
      opening_id: string | null;
      source: HrCandidateSource;
      source_channel: string | null;
      referred_by_employee_id: string | null;
      display_name: string;
      email: string | null;
      phone: string | null;
      years_experience: number | null;
      matched_skills: string[];
      expected_wage: string | null;
      agreed_wage: string | null;
      planned_start_on: string | null;
      notes: string | null;
      updated_at: Date;
    }> = {};
    const changed: string[] = [];

    if (input.openingId !== undefined) {
      if (input.openingId !== null) {
        await loadOpeningForCandidate(ctx, input.openingId, existing.legal_entity_id, existing.opening_id === input.openingId);
      }
      set.opening_id = input.openingId;
      changed.push('openingId');
    }
    if (input.source !== undefined) {
      set.source = input.source;
      changed.push('source');
      if (input.sourceChannel === undefined && existing.source_channel !== null) {
        const parsedPrevChannel = zHrCandidateSourceChannel.safeParse(existing.source_channel);
        const matchesNewSource =
          parsedPrevChannel.success && sourceFromChannel(parsedPrevChannel.data) === input.source;
        if (!matchesNewSource) {
          set.source_channel =
            input.source === 'zalo_oa' ||
            input.source === 'facebook' ||
            input.source === 'referral' ||
            input.source === 'other'
              ? input.source
              : null;
          changed.push('sourceChannel');
        }
      }
    }
    if (input.sourceChannel !== undefined) {
      set.source_channel = input.sourceChannel;
      if (!changed.includes('sourceChannel')) changed.push('sourceChannel');
      if (input.source === undefined) {
        if (input.sourceChannel !== null) {
          const derived = sourceFromChannel(input.sourceChannel);
          if (derived !== existing.source) {
            set.source = derived;
            changed.push('source');
          }
        } else if (existing.source_channel !== null) {
          const parsedPrevChannel = zHrCandidateSourceChannel.safeParse(existing.source_channel);
          if (
            parsedPrevChannel.success &&
            existing.source === sourceFromChannel(parsedPrevChannel.data) &&
            existing.source !== 'direct'
          ) {
            set.source = 'direct';
            changed.push('source');
          }
        }
      }
    }
    if (input.referredByEmployeeId !== undefined) {
      if (input.referredByEmployeeId === null) {
        set.referred_by_employee_id = null;
      } else {
        set.referred_by_employee_id = await resolveReferrerEmployee(
          ctx,
          input.referredByEmployeeId,
          existing.legal_entity_id,
        );
        if (input.source === undefined && (set.source ?? existing.source) === 'direct') {
          set.source = 'referral';
          if (!changed.includes('source')) changed.push('source');
          if (input.sourceChannel === undefined && (set.source_channel ?? existing.source_channel) !== 'referral') {
            set.source_channel = 'referral';
            if (!changed.includes('sourceChannel')) changed.push('sourceChannel');
          }
        }
      }
      changed.push('referredByEmployeeId');
    }
    if (input.displayName !== undefined) {
      set.display_name = input.displayName;
      changed.push('displayName');
    }
    if (input.email !== undefined) {
      set.email = input.email;
      changed.push('email');
    }
    if (input.phone !== undefined) {
      set.phone = input.phone;
      changed.push('phone');
    }
    if (input.yearsExperience !== undefined) {
      set.years_experience = input.yearsExperience;
      changed.push('yearsExperience');
    }
    if (input.matchedSkills !== undefined) {
      set.matched_skills = normalizeSkills(input.matchedSkills);
      changed.push('matchedSkills');
    }
    if (input.expectedWage !== undefined) {
      set.expected_wage = input.expectedWage;
      changed.push('expectedWage');
    }
    if (input.agreedWage !== undefined) {
      set.agreed_wage = input.agreedWage;
      changed.push('agreedWage');
    }
    if (input.plannedStartOn !== undefined) {
      set.planned_start_on = input.plannedStartOn;
      changed.push('plannedStartOn');
    }
    if (input.notes !== undefined) {
      set.notes = input.notes;
      changed.push('notes');
    }

    if (changed.length > 0) {
      set.updated_at = ctx.now;
      await ctx.trx.updateTable('ludy_hr.candidate').set(set).where('org_id', '=', ctx.orgId).where('id', '=', existing.id).execute();
    }
    ctx.audit({ candidateId: existing.id, legalEntityId: existing.legal_entity_id, changed });
    return { candidateId: existing.id, legalEntityId: existing.legal_entity_id, stage: existing.stage };
  },
});

export const candidateMoveStage = defineCommand({
  name: 'hr.recruiting.candidate.move_stage',
  input: zHrCandidateMoveStage,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'calendar_event', ['status', 'cancelled_by', 'cancelled_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', [
      'stage',
      'agreed_wage',
      'planned_start_on',
      'interview_event_id',
      'interview_starts_at',
      'interview_ends_at',
      'updated_at',
    ]),
    CANDIDATE_STAGE_TRANSITION_WRITE,
  ],
  handler: async (ctx, input): Promise<HrCandidateWritten> => {
    const userId = userOf(ctx.actor);
    const existing = await lockCandidate(ctx, input.candidateId);
    if (existing.erased_at !== null) throw candidateErased();
    const nextAgreedWage = input.agreedWage !== undefined ? input.agreedWage : existing.agreed_wage;
    const nextPlannedStart = input.plannedStartOn !== undefined ? input.plannedStartOn : isoDateNullable(existing.planned_start_on);
    const transition = checkCandidateTransition({
      from: existing.stage,
      to: input.toStage,
      hasScheduledInterview: await hasActiveInterview(ctx, existing.interview_event_id),
      agreedWage: nextAgreedWage,
      startDate: nextPlannedStart,
      allowReopen: input.allowReopen,
    });
    if (!transition.allowed) {
      throw new DomainError('HR_RECRUITING_TRANSITION_REFUSED', 422, transition.errors[0]?.messageVi ?? 'Không thể chuyển giai đoạn tuyển dụng');
    }
    const cancelledInterviewEventId =
      input.toStage === 'rejected' ? await cancelLinkedInterviewEvent(ctx, userId, existing.interview_event_id) : null;
    await ctx.trx
      .updateTable('ludy_hr.candidate')
      .set({
        stage: input.toStage,
        ...(input.agreedWage !== undefined ? { agreed_wage: input.agreedWage } : {}),
        ...(input.plannedStartOn !== undefined ? { planned_start_on: input.plannedStartOn } : {}),
        ...(input.toStage === 'rejected'
          ? { interview_event_id: null, interview_starts_at: null, interview_ends_at: null }
          : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    await recordCandidateStageTransition(ctx, {
      legalEntityId: existing.legal_entity_id,
      candidateId: existing.id,
      fromStage: existing.stage,
      toStage: input.toStage,
      createdBy: userId,
    });
    ctx.audit({
      candidateId: existing.id,
      legalEntityId: existing.legal_entity_id,
      fromStage: existing.stage,
      toStage: input.toStage,
      warnings: transition.warningCodes,
      cancelledInterviewEventId,
    });
    return { candidateId: existing.id, legalEntityId: existing.legal_entity_id, stage: input.toStage };
  },
});

export const candidateScheduleInterview = defineCommand({
  name: 'hr.recruiting.candidate.schedule_interview',
  input: zHrCandidateScheduleInterview,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'calendar_event', CALENDAR_EVENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', ['interview_event_id', 'interview_starts_at', 'interview_ends_at', 'stage', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'interview_booking_link', BOOKING_LINK_CANCEL_COLUMNS),
    CANDIDATE_STAGE_TRANSITION_WRITE,
  ],
  handler: async (ctx, input): Promise<HrCandidateInterviewScheduled> => {
    const actorUserId = userOf(ctx.actor);
    const startMs = Date.parse(input.startsAt);
    const endMs = Date.parse(input.endsAt);
    const durationMin = (endMs - startMs) / 60_000;
    if (
      !Number.isFinite(durationMin) ||
      durationMin < INTERVIEW_DURATION_MIN_MINUTES ||
      durationMin > INTERVIEW_DURATION_MAX_MINUTES
    ) {
      throw new DomainError(
        'HR_INTERVIEW_DURATION_INVALID',
        422,
        `Thời lượng phỏng vấn từ ${INTERVIEW_DURATION_MIN_MINUTES} đến ${INTERVIEW_DURATION_MAX_MINUTES} phút`,
      );
    }

    const existing = await lockCandidate(ctx, input.candidateId);
    if (existing.erased_at !== null) throw candidateErased();
    if (existing.stage === 'hired' || existing.stage === 'rejected') {
      throw new DomainError('HR_CANDIDATE_STAGE_FINAL', 409, 'Không thể đặt lịch phỏng vấn cho ứng viên đã nhận việc hoặc đã từ chối');
    }

    const interviewerUserId = await resolveInterviewerUserId(ctx, input.interviewerUserId);

    const prevEventOwner = existing.interview_event_id
      ? await ctx.trx
          .selectFrom('ludy_kernel.calendar_event')
          .select('user_id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.interview_event_id)
          .executeTakeFirst()
      : undefined;

    // Share host calendar lock key (`ludy_kernel.calendar_host`) with CRM bookings in sorted host order so CRM and HR bookings serialize cleanly.
    const lockUserIds = [...new Set([prevEventOwner?.user_id, interviewerUserId].filter((id): id is string => Boolean(id)))].sort();
    for (const uid of lockUserIds) {
      await acquireAdvisoryXactLock(ctx.trx, hostCalendarLockKey(ctx.orgId, uid));
    }

    const prevEvent = await lockLinkedInterviewEvent(ctx, existing.interview_event_id);

    const startsAt = new Date(startMs);
    const endsAt = new Date(endMs);
    const exceptEventId = prevEvent && prevEvent.user_id === interviewerUserId ? prevEvent.id : undefined;
    const { hours } = await workingHoursOf(ctx, interviewerUserId);
    const busy = await busyOf(ctx, interviewerUserId, startsAt, endsAt, exceptEventId);
    if (busy.some((b) => b.start < endMs && b.end > startMs)) {
      throw new DomainError('HR_INTERVIEW_SLOT_TAKEN', 409, 'Khung giờ này đã có lịch bận, hãy chọn giờ khác');
    }

    const cancelledPreviousEventId = await cancelLockedInterviewEvent(ctx, actorUserId, prevEvent);

    let openingTitle: string | null = null;
    if (existing.opening_id) {
      const opening = await ctx.trx
        .selectFrom('ludy_hr.job_opening')
        .select('title')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.opening_id)
        .executeTakeFirst();
      openingTitle = opening?.title ?? null;
    }
    // Role-only calendar event title: never copy candidate PII into calendar_event.
    const calendarTitle = (openingTitle ? `Phỏng vấn: ${openingTitle}` : 'Phỏng vấn tuyển dụng').slice(0, 200);

    let eventId: string;
    try {
      const created = await ctx.trx
        .insertInto('ludy_kernel.calendar_event')
        .values({
          org_id: ctx.orgId,
          user_id: interviewerUserId,
          starts_at: startsAt,
          ends_at: endsAt,
          time_zone: hours.timeZone,
          title: calendarTitle,
          kind: 'manual',
          created_by: actorUserId,
          created_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      eventId = created.id;
    } catch (error: unknown) {
      if ((error as { code?: string } | null)?.code === '23P01') {
        throw new DomainError('HR_INTERVIEW_SLOT_TAKEN', 409, 'Khung giờ này đã có lịch bận, hãy chọn giờ khác');
      }
      throw error;
    }

    const nextStage: HrCandidateStage = existing.stage === 'applied' || existing.stage === 'screening' ? 'interview' : existing.stage;
    await ctx.trx
      .updateTable('ludy_hr.candidate')
      .set({
        interview_event_id: eventId,
        interview_starts_at: startsAt,
        interview_ends_at: endsAt,
        stage: nextStage,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    // Cancel any active, non-expired 1-time self-booking links for this candidate in the same transaction
    // so an older link cannot overwrite or conflict with the manually scheduled interview while preserving expired history.
    const cancelledBookingLinks = await ctx.trx
      .updateTable('ludy_hr.interview_booking_link')
      .set({
        status: 'cancelled',
        cancelled_at: ctx.now,
        cancelled_by: actorUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', existing.legal_entity_id)
      .where('candidate_id', '=', existing.id)
      .where('status', '=', 'active')
      .where('expires_at', '>', ctx.now)
      .returning('id')
      .execute();
    const cancelledBookingLinkCount = cancelledBookingLinks.length;
    const cancelledBookingLinkIds = cancelledBookingLinks.map((row) => row.id);

    if (nextStage !== existing.stage) {
      await recordCandidateStageTransition(ctx, {
        legalEntityId: existing.legal_entity_id,
        candidateId: existing.id,
        fromStage: existing.stage,
        toStage: nextStage,
        createdBy: actorUserId,
      });
    }

    ctx.audit({
      candidateId: existing.id,
      legalEntityId: existing.legal_entity_id,
      eventId,
      interviewerUserId,
      cancelledPreviousEventId,
      cancelledBookingLinkCount,
      cancelledBookingLinkIds,
      fromStage: existing.stage,
      toStage: nextStage,
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
    });
    return {
      candidateId: existing.id,
      eventId,
      interviewerUserId,
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      stage: nextStage,
    };
  },
});

export const candidateCancelInterview = defineCommand({
  name: 'hr.recruiting.candidate.cancel_interview',
  input: zHrCandidateRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'calendar_event', ['status', 'cancelled_by', 'cancelled_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', [
      'interview_event_id',
      'interview_starts_at',
      'interview_ends_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCandidateInterviewCancelled> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await lockCandidate(ctx, input.candidateId);
    if (existing.erased_at !== null) throw candidateErased();

    const prevEvent = await lockLinkedInterviewEvent(ctx, existing.interview_event_id);
    const cancelledEventId = await cancelLockedInterviewEvent(ctx, actorUserId, prevEvent);

    if (
      existing.interview_event_id !== null ||
      existing.interview_starts_at !== null ||
      existing.interview_ends_at !== null
    ) {
      await ctx.trx
        .updateTable('ludy_hr.candidate')
        .set({
          interview_event_id: null,
          interview_starts_at: null,
          interview_ends_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }

    ctx.audit({
      candidateId: existing.id,
      legalEntityId: existing.legal_entity_id,
      stage: existing.stage,
      cancelledEventId,
      interviewerUserId: prevEvent?.user_id ?? null,
    });
    return {
      candidateId: existing.id,
      cancelledEventId,
      stage: existing.stage,
    };
  },
});

export const candidateHire = defineCommand({
  name: 'hr.recruiting.candidate.hire',
  input: zHrCandidateHire,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', EMPLOYEE_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_dependent', DEPENDENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', ['stage', 'agreed_wage', 'planned_start_on', 'hired_employee_id', 'hired_at', 'updated_at']),
    CANDIDATE_STAGE_TRANSITION_WRITE,
    tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', [
      'status',
      'employee_id',
      'reviewed_at',
      'reviewed_by',
      'national_id_sealed',
      'tax_code_sealed',
      'insurance_number_sealed',
      'bank_account_sealed',
      'staging_subject_ref',
      'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'subject_key', ['ref']),
  ],
  handler: async (ctx, input): Promise<HrCandidateHireResult> => {
    const userId = userOf(ctx.actor);
    const existing = await lockCandidate(ctx, input.candidateId);
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);
    if (existing.erased_at !== null) throw candidateErased();
    if (existing.stage === 'hired' || existing.hired_employee_id !== null) {
      throw new DomainError('HR_CANDIDATE_ALREADY_HIRED', 409, 'Ứng viên này đã được nhận việc rồi');
    }

    const [tenantLocale, opening] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      existing.opening_id
        ? ctx.trx
            .selectFrom('ludy_hr.job_opening')
            .select(['id', 'department_id', 'title', 'contract_type', 'region', 'pay_function'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.opening_id)
            .forShare()
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);
    const localizationPack: LocalizationPack =
      tenantLocale?.localization_pack === 'global' ? 'global' : 'vn';
    const globalPack = isGlobalPack(localizationPack);

    const syncOfferTerms = input.syncOfferTerms !== false;
    const syncPreboarding = input.syncPreboarding !== false;

    const offer = syncOfferTerms
      ? await loadHandoverOffer(ctx, { legalEntityId: existing.legal_entity_id, candidateId: existing.id })
      : null;
    const preboardingInvite = syncPreboarding
      ? await lockHandoverPreboardingInvite(ctx, { legalEntityId: existing.legal_entity_id, candidateId: existing.id })
      : null;

    const effectiveFrom =
      input.effectiveFrom ??
      offer?.start_on ??
      preboardingInvite?.expected_start_date ??
      isoDateNullable(existing.planned_start_on);
    const baseWage = input.baseWage ?? offer?.offered_base_wage ?? existing.agreed_wage;
    const transition = checkCandidateTransition({
      from: existing.stage,
      to: 'hired',
      hasScheduledInterview: await hasActiveInterview(ctx, existing.interview_event_id),
      agreedWage: baseWage,
      startDate: effectiveFrom,
      allowDirectHire: input.allowDirectHire,
    });
    if (!transition.allowed || effectiveFrom === null || baseWage === null) {
      throw new DomainError('HR_RECRUITING_TRANSITION_REFUSED', 422, transition.errors[0]?.messageVi ?? 'Cần đủ mức lương thỏa thuận và ngày bắt đầu trước khi nhận việc');
    }

    const offerDepartmentId =
      input.departmentId === undefined && !opening?.department_id && offer?.department_name
        ? await loadActiveDepartmentIdByName(ctx, {
            legalEntityId: existing.legal_entity_id,
            departmentName: offer.department_name,
          })
        : null;
    const resolvedDepartmentId =
      input.departmentId !== undefined ? input.departmentId : (opening?.department_id ?? offerDepartmentId ?? null);
    const dept = resolvedDepartmentId ? await resolveDepartment(ctx, resolvedDepartmentId, existing.legal_entity_id) : null;
    const defaultPayFunction: HrPayFunction = dept?.payFunction ?? (opening?.pay_function as HrPayFunction | undefined) ?? 'admin';
    const contractType = input.contractType ?? offer?.contract_type ?? (opening?.contract_type as HrContractType | undefined) ?? 'indefinite';
    const region = input.region ?? (opening?.region as HrRegion | undefined) ?? 'I';
    const payFunction = input.payFunction ?? defaultPayFunction;
    const jobTitle = input.jobTitle !== undefined ? input.jobTitle : (offer?.job_title ?? opening?.title ?? null);

    if (
      contractType === 'fixed_term' &&
      (input.termMonths === undefined || input.termMonths === null) &&
      (input.contractEndOn === undefined || input.contractEndOn === null)
    ) {
      throw new DomainError(
        'HR_CONTRACT_INVALID',
        422,
        'Hợp đồng xác định thời hạn cần nhập thời hạn (tháng) hoặc ngày hết hạn hợp đồng',
      );
    }

    const allowOfferProbation = contractType !== 'none' && offer !== null && input.probationRoleTier !== null;
    const probationWage =
      input.probationWage !== undefined
        ? input.probationWage
        : allowOfferProbation
          ? offer.probation_wage
          : undefined;
    const probationEndOn =
      input.probationEndOn !== undefined
        ? input.probationEndOn
        : allowOfferProbation
          ? computeSuggestedProbationEndOn(
              effectiveFrom,
              offer.probation_months,
              input.probationRoleTier ?? 'college_or_above',
              { isGlobalPack: globalPack },
            )
          : undefined;
    const offerProvidedProbation =
      allowOfferProbation &&
      ((probationEndOn !== undefined && probationEndOn !== null) ||
        (input.probationWage === undefined && offer.probation_wage !== null));
    const probationRoleTier =
      input.probationRoleTier !== undefined
        ? input.probationRoleTier
        : offerProvidedProbation && !globalPack
          ? 'college_or_above'
          : undefined;

    const prepared = prepareEmploymentTerms(
      {
        effectiveFrom,
        contractType,
        region,
        baseWage,
        payFunction,
        contractForm: input.contractForm,
        termMonths: input.termMonths,
        contractEndOn: input.contractEndOn,
        fixedTermSequence: input.fixedTermSequence,
        probationRoleTier,
        probationEndOn,
        probationWage,
      },
      payFunction,
      { isGlobalPack: globalPack },
    );

    let employeeId: string;
    let reusedExistingEmployee = false;
    let syncedPreboardingInviteId: string | null = null;
    let hasSyncedSealedPii = false;
    let dependentsCreated = 0;

    if (preboardingInvite !== null) {
      const synced = await syncPreboardingEmployeeForHire(ctx, {
        invite: preboardingInvite,
        legalEntityId: existing.legal_entity_id,
        departmentId: dept?.id ?? null,
        hasExplicitDepartmentId: input.departmentId !== undefined,
        jobTitle,
        hasExplicitJobTitle: input.jobTitle !== undefined,
        candidateDisplayName: existing.display_name,
        candidatePhone: existing.phone,
        effectiveFrom,
        userId,
      });
      employeeId = synced.employeeId;
      reusedExistingEmployee = synced.reusedExistingEmployee;
      dependentsCreated = synced.dependentsCreated;
      syncedPreboardingInviteId = preboardingInvite.id;
      hasSyncedSealedPii = preboardingInvite.hasSealedPii;
    } else {
      const employee = await ctx.trx
        .insertInto('ludy_hr.payroll_employee')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: existing.legal_entity_id,
          department_id: dept?.id ?? null,
          job_title: jobTitle,
          display_name: existing.display_name,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      employeeId = employee.id;
    }

    const employment = await ctx.trx
      .insertInto('ludy_hr.payroll_employment')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: existing.legal_entity_id,
        employee_id: employeeId,
        ...prepared,
        created_by: userId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_hr.candidate')
      .set({
        stage: 'hired',
        agreed_wage: prepared.base_wage,
        planned_start_on: prepared.effective_from,
        hired_employee_id: employeeId,
        hired_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    await recordCandidateStageTransition(ctx, {
      legalEntityId: existing.legal_entity_id,
      candidateId: existing.id,
      fromStage: existing.stage,
      toStage: 'hired',
      createdBy: userId,
    });

    const syncedFromOfferId = offer?.id ?? null;

    ctx.audit({
      candidateId: existing.id,
      employeeId,
      employmentId: employment.id,
      legalEntityId: existing.legal_entity_id,
      departmentId: dept?.id ?? null,
      hasJobTitle: jobTitle !== null,
      stage: 'hired',
      effectiveFrom: prepared.effective_from,
      contractType: prepared.contract_type,
      region: prepared.region,
      payFunction: prepared.pay_function,
      baseWage: auditValue(EMPLOYMENT, 'base_wage', prepared.base_wage),
      syncedOfferId: syncedFromOfferId,
      syncedPreboardingInviteId,
      hasSyncedSealedPii,
      reusedExistingEmployee,
      ...(dependentsCreated > 0 ? { dependentsCreated } : {}),
    });

    return {
      candidateId: existing.id,
      employeeId,
      employmentId: employment.id,
      legalEntityId: existing.legal_entity_id,
      stage: 'hired',
      hiredAt: ctx.now.toISOString(),
      syncedFromOfferId,
      syncedPreboardingInviteId,
      reusedExistingEmployee,
    };
  },
});

export interface HrCandidateEraseInternalResult extends HrCandidateEraseResult {
  deletableCvStorageKey?: string;
}

export const candidateErase = defineCommand({
  name: 'hr.recruiting.candidate.erase',
  runsWhenOff: 'PDPL Art. 16 erasure of a job applicant while HR is off (#3447)',
  input: zHrCandidateRef,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: OWNERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'calendar_event', ['status', 'cancelled_by', 'cancelled_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', [
      'referred_by_employee_id',
      'source_channel',
      'display_name',
      'email',
      'phone',
      'notes',
      'cv_filename',
      'cv_mime_type',
      'cv_size_bytes',
      'cv_sha256',
      'cv_storage_key',
      'cv_storage_generation',
      'interview_event_id',
      'interview_starts_at',
      'interview_ends_at',
      'erased_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'interview_booking_link', BOOKING_LINK_CANCEL_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate_email_delivery', [
      'recipient_email',
      'subject',
      'body_preview',
      'failure_reason',
      'erased_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'interview_scorecard', ['notes', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'job_offer', ['notes', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', [
      'status',
      'display_name',
      'email',
      'phone',
      'address',
      'emergency_contact',
      'birth_date',
      'bank_code',
      'bank_name',
      'bank_routing_code',
      'national_id_sealed',
      'tax_code_sealed',
      'insurance_number_sealed',
      'bank_account_sealed',
      'dependents_json',
      'staging_subject_ref',
      'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'subject_key', ['ref']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'record_minutes', ['summary', 'decisions', 'action_items', 'consent_subject_name', 'erased_at', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrCandidateEraseInternalResult> => {
    const userId = userOf(ctx.actor);
    const existing = await lockCandidate(ctx, input.candidateId);
    if (existing.erased_at !== null) throw candidateErased();
    if (existing.stage !== 'hired' && existing.stage !== 'rejected') {
      throw new DomainError('HR_CANDIDATE_STILL_IN_PIPELINE', 409, 'Chỉ xóa dữ liệu ứng viên sau khi đã nhận việc hoặc đã từ chối');
    }
    const previousCvKey = existing.cv_storage_key;
    const cancelledInterviewEventId = await cancelLinkedInterviewEvent(ctx, userId, existing.interview_event_id);
    await ctx.trx
      .updateTable('ludy_hr.candidate')
      .set({
        referred_by_employee_id: null,
        source_channel: null,
        display_name: HR_ERASED_NAME,
        email: null,
        phone: null,
        notes: null,
        cv_filename: null,
        cv_mime_type: null,
        cv_size_bytes: null,
        cv_sha256: null,
        cv_storage_key: null,
        cv_storage_generation: null,
        interview_event_id: null,
        interview_starts_at: null,
        interview_ends_at: null,
        erased_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    let deletableCvStorageKey: string | undefined;
    if (previousCvKey && previousCvKey.startsWith(`org/${ctx.orgId}/`)) {
      const [otherCand, otherFile] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.candidate')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('cv_storage_key', '=', previousCvKey)
          .limit(1)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_kernel.file')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('storage_key', '=', previousCvKey)
          .limit(1)
          .executeTakeFirst(),
      ]);
      if (!otherCand && !otherFile) {
        deletableCvStorageKey = previousCvKey;
      }
    }
    await ctx.trx
      .updateTable('ludy_hr.interview_scorecard')
      .set({ notes: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where('notes', 'is not', null)
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.job_offer')
      .set({ notes: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where('notes', 'is not', null)
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.interview_booking_link')
      .set({ status: 'cancelled', cancelled_at: ctx.now, cancelled_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where('status', '=', 'active')
      .execute();
    const candidateStagingRefs = await ctx.trx
      .selectFrom('ludy_hr.preboarding_invite')
      .select('staging_subject_ref')
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where('employee_id', 'is', null)
      .where('staging_subject_ref', 'is not', null)
      .execute();
    const erasedPreboards = await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: sql<'pending' | 'submitted' | 'approved' | 'rejected' | 'revoked'>`CASE WHEN status = 'pending' THEN 'revoked' ELSE status END`,
        display_name: null,
        email: null,
        phone: null,
        address: null,
        emergency_contact: null,
        birth_date: null,
        bank_code: null,
        bank_name: null,
        bank_routing_code: null,
        national_id_sealed: null,
        tax_code_sealed: null,
        insurance_number_sealed: null,
        bank_account_sealed: null,
        dependents_json: null,
        staging_subject_ref: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where('employee_id', 'is', null)
      .returning('id')
      .execute();
    if (erasedPreboards.length > 0 || candidateStagingRefs.length > 0) {
      const preboardRefs = [
        ...new Set([
          ...erasedPreboards.map((r) => `employee:${r.id}`),
          ...candidateStagingRefs
            .map((r) => r.staging_subject_ref)
            .filter((ref): ref is string => ref !== null),
        ]),
      ];
      await sql`SELECT ludy_kernel.subject_key_shred(${preboardRefs}::text[]) AS n`.execute(ctx.trx);
    }
    await ctx.trx
      .updateTable('ludy_hr.candidate_email_delivery')
      .set({
        recipient_email: null,
        subject: null,
        body_preview: null,
        failure_reason: null,
        erased_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where((eb) =>
        eb.or([
          eb('erased_at', 'is', null),
          eb('recipient_email', 'is not', null),
          eb('subject', 'is not', null),
          eb('body_preview', 'is not', null),
          eb('failure_reason', 'is not', null),
        ]),
      )
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.record_minutes')
      .set({
        summary: '[erased]',
        decisions: sql`'[]'::jsonb`,
        action_items: sql`'[]'::jsonb`,
        consent_subject_name: HR_ERASED_NAME,
        erased_at: sql`COALESCE(erased_at, ${ctx.now})`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where(
        sql<boolean>`(erased_at IS NULL OR summary <> '[erased]' OR decisions <> '[]'::jsonb OR action_items <> '[]'::jsonb OR consent_subject_name <> ${HR_ERASED_NAME})`,
      )
      .execute();
    ctx.audit({
      candidateId: existing.id,
      legalEntityId: existing.legal_entity_id,
      stage: existing.stage,
      erasedAt: ctx.now.toISOString(),
      cleared: [
        'displayName',
        'email',
        'phone',
        'notes',
        'cvFilename',
        'sourceChannel',
        'scorecardNotes',
        'offerNotes',
        'recordMinutes',
        'candidateEmails',
      ],
      cancelledInterviewEventId,
    });
    return {
      candidateId: existing.id,
      erasedAt: ctx.now.toISOString(),
      ...(deletableCvStorageKey ? { deletableCvStorageKey } : {}),
    };
  },
});

export const interviewBookingLinkCreate = defineCommand({
  name: 'hr.recruiting.interview_booking.create',
  input: zHrInterviewBookingLinkCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  noIdempotency: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'interview_booking_link', BOOKING_LINK_INSERT_COLUMNS)],
  handler: async (ctx, input): Promise<HrInterviewBookingLinkCreated> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await lockCandidate(ctx, input.candidateId);
    if (existing.erased_at !== null) throw candidateErased();
    if (existing.stage === 'hired' || existing.stage === 'rejected') {
      throw new DomainError(
        'HR_CANDIDATE_STAGE_FINAL',
        409,
        'Không thể đặt lịch phỏng vấn cho ứng viên đã nhận việc hoặc đã từ chối',
      );
    }

    const interviewerUserId = await resolveInterviewerUserId(ctx, input.interviewerUserId);
    const { hours } = await workingHoursOf(ctx, interviewerUserId);
    const timeZone = input.timeZone ?? hours.timeZone;

    const nowMs = ctx.now.getTime();
    const maxHorizonMs = nowMs + 90 * 86_400_000;
    const parsedSlots = input.slots.map((s) => ({
      startMs: Date.parse(s.startIso),
      endMs: Date.parse(s.endIso),
      startIso: new Date(Date.parse(s.startIso)).toISOString(),
      endIso: new Date(Date.parse(s.endIso)).toISOString(),
    }));
    for (const s of parsedSlots) {
      const durationMin = (s.endMs - s.startMs) / 60_000;
      if (
        !Number.isFinite(durationMin) ||
        durationMin < INTERVIEW_DURATION_MIN_MINUTES ||
        durationMin > INTERVIEW_DURATION_MAX_MINUTES
      ) {
        throw new DomainError(
          'HR_INTERVIEW_DURATION_INVALID',
          422,
          `Thời lượng phỏng vấn từ ${INTERVIEW_DURATION_MIN_MINUTES} đến ${INTERVIEW_DURATION_MAX_MINUTES} phút`,
        );
      }
      if (s.startMs <= nowMs || s.endMs > maxHorizonMs) {
        throw new DomainError(
          'HR_INTERVIEW_BOOKING_SLOT_INVALID',
          422,
          'Các khung giờ mời phỏng vấn phải nằm trong tương lai và không quá 90 ngày tới',
        );
      }
    }

    const exceptEventId = existing.interview_event_id ?? undefined;
    let overlapQuery = ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', interviewerUserId)
      .where('status', '=', 'active')
      .where((eb) =>
        eb.or(
          parsedSlots.map((s) =>
            eb.and([eb('starts_at', '<', new Date(s.endMs)), eb('ends_at', '>', new Date(s.startMs))]),
          ),
        ),
      );
    if (exceptEventId !== undefined) {
      overlapQuery = overlapQuery.where('id', '<>', exceptEventId);
    }
    const busyHit = await overlapQuery.limit(1).executeTakeFirst();
    if (busyHit) {
      throw new DomainError('HR_INTERVIEW_SLOT_TAKEN', 409, 'Khung giờ này đã có lịch bận, hãy chọn giờ khác');
    }

    const live = await ctx.trx
      .selectFrom('ludy_hr.interview_booking_link')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where('status', '=', 'active')
      .where('expires_at', '>', ctx.now)
      .executeTakeFirstOrThrow();
    if (Number(live.n) >= MAX_ACTIVE_BOOKING_LINKS_PER_CANDIDATE) {
      throw new DomainError(
        'HR_INTERVIEW_BOOKING_LIMIT',
        409,
        `Ứng viên này đã có ${MAX_ACTIVE_BOOKING_LINKS_PER_CANDIDATE} liên kết đặt lịch đang hiệu lực; hãy hủy bớt trước khi tạo mới`,
      );
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(nowMs + input.expiresInHours * 3_600_000);
    const sortedSlots = [...parsedSlots]
      .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
      .map(({ startIso, endIso }) => ({ startIso, endIso }));

    const inserted = await ctx.trx
      .insertInto('ludy_hr.interview_booking_link')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: existing.legal_entity_id,
        candidate_id: existing.id,
        job_opening_id: existing.opening_id,
        interviewer_user_id: interviewerUserId,
        token_hash: tokenHash,
        slot_options: JSON.stringify(sortedSlots),
        time_zone: timeZone,
        expires_at: expiresAt,
        status: 'active',
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      candidateId: existing.id,
      legalEntityId: existing.legal_entity_id,
      linkId: inserted.id,
      interviewerUserId,
      slotCount: sortedSlots.length,
      expiresAt: expiresAt.toISOString(),
    });

    return {
      linkId: inserted.id,
      candidateId: existing.id,
      interviewerUserId,
      token,
      path: `${HR_INTERVIEW_BOOKING_PAGE_PATH}#${token}`,
      timeZone,
      expiresAt: expiresAt.toISOString(),
      slots: sortedSlots,
    };
  },
});

export const interviewBookingLinkCancel = defineCommand({
  name: 'hr.recruiting.interview_booking.cancel',
  input: zHrInterviewBookingLinkCancel,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'interview_booking_link', BOOKING_LINK_CANCEL_COLUMNS)],
  handler: async (ctx, input): Promise<HrInterviewBookingLinkCancelled> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await lockCandidate(ctx, input.candidateId);
    if (existing.erased_at !== null) throw candidateErased();

    const link = await ctx.trx
      .selectFrom('ludy_hr.interview_booking_link')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.id)
      .where('id', '=', input.linkId)
      .forUpdate()
      .executeTakeFirst();
    if (!link) {
      throw new DomainError('HR_INTERVIEW_BOOKING_NOT_FOUND', 404, 'Không tìm thấy liên kết đặt lịch phỏng vấn này');
    }
    if (link.status === 'booked') {
      throw new DomainError('HR_INTERVIEW_BOOKING_ALREADY_USED', 409, 'Liên kết đặt lịch phỏng vấn này đã được sử dụng');
    }
    if (link.status === 'active') {
      await ctx.trx
        .updateTable('ludy_hr.interview_booking_link')
        .set({
          status: 'cancelled',
          cancelled_at: ctx.now,
          cancelled_by: actorUserId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', link.id)
        .execute();
    }

    ctx.audit({
      candidateId: existing.id,
      legalEntityId: existing.legal_entity_id,
      linkId: link.id,
      previousStatus: link.status,
    });
    return {
      linkId: link.id,
      candidateId: existing.id,
      status: 'cancelled',
    };
  },
});

export const recruitingBriefAudit = defineCommand({
  name: 'hr.recruiting.brief.audit',
  input: zHrRecruitingBriefAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      candidateId: input.candidateId,
      aiReason: input.aiReason,
      include_notes: Boolean(input.includeNotes),
    });
    return { ok: true };
  },
});

export const hrRecruitingCommands = [
  openingAdd,
  openingEdit,
  openingClose,
  candidateAdd,
  candidateEdit,
  candidateMoveStage,
  candidateScheduleInterview,
  candidateCancelInterview,
  candidateHire,
  candidateErase,
  interviewBookingLinkCreate,
  interviewBookingLinkCancel,
  recruitingBriefAudit,
];

export const hrRecruitingQueries = [
  openingList,
  candidateList,
  candidateGet,
  candidateReturningHistory,
  interviewersList,
  interviewSlotsQuery,
  interviewBookingLinkList,
  recruitingBriefRead,
];
