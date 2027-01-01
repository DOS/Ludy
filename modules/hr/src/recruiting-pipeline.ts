// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 46 (S46-1, #13063, docs/plan/payroll.md Section 48):
// Visual Recruiting Pipeline Board (`hr.recruiting.pipeline.board`) and unified
// Candidate 360 Read (`hr.recruiting.candidate.detail360`).
//
// Zero SQL migrations; strictly `access: MANAGERS` (`owner`/`admin` only) + `sensitive: true`
// reinforced by `owner_admin` and `le_scope` RLS; batched SQL reads (0 N+1 queries);
// never unseals SubjectVault fields (presence booleans only); all money via decimal.js strings.
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  HR_PREBOARDING_INVITE_KINDS,
  HR_RELATIONS,
  RECRUITING_OFFER_EXPIRING_DAYS,
  RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES,
  RECRUITING_PIPELINE_STAGES,
  RECRUITING_SCORECARD_OVERDUE_HOURS,
  RECRUITING_STAGE_SLA_DAYS,
  isGlobalPack,
  localDateInTimeZone,
  resolveOrgTimezone,
  zHrRecruitingCandidateDetail360Input,
  zHrRecruitingPipelineAiStatusCheckInput,
  zHrRecruitingPipelineBoardInput,
  zHrRecruitingPipelineBriefAuditInput,
  zHrRecruitingPipelineBriefInput,
  type HrCandidateEmailDeliveryView,
  type HrCandidateEmailStatus,
  type HrCandidateEmailTemplateKind,
  type HrCandidateSource,
  type HrCandidateSourceChannel,
  type HrCandidateStage,
  type HrCandidateView,
  type HrContractType,
  type HrHirePreviewOffer,
  type HrHirePreviewPreboarding,
  type HrInterviewBookingLinkItem,
  type HrInterviewBookingLinkStatus,
  type HrJobOfferStatus,
  type HrJobOfferView,
  type HrJobOpeningStatus,
  type HrOpeningView,
  type HrPayFunction,
  type HrPreboardingInviteKind,
  type HrPreboardingInviteStatus,
  type HrRecruitingCandidateDetail360Preboarding,
  type HrRecruitingCandidateDetail360Result,
  type HrRecruitingOrgContext,
  type HrRecruitingPipelineAiStatusCheckInput,
  type HrRecruitingPipelineBoardResult,
  type HrRecruitingPipelineBriefAuditInput,
  type HrRecruitingPipelineBriefInput,
  type HrRecruitingPipelineCard,
  type HrRecruitingPipelineCardOffer,
  type HrRecruitingPipelineColumn,
  type HrRecruitingPipelineOpeningOption,
  type HrRecruitingStageHistoryItem,
  type HrRegion,
  type HrScorecardRecommendation,
  type HrScorecardView,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  addCalendarDaysIso,
  candidatePhoneLookupVariants,
  diffCalendarDays,
  money,
  normalizeCandidateEmail,
  normalizeCandidatePhone,
  parseIsoCalendarDate,
} from '@ludy/l10n-vn';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, userOf } from './employees.ts';
import { computeOfferTotalCompensation } from './offer-pdf.ts';
import { isoDate } from './payroll-dates.ts';
import { candidateNotFound, loadInterviewerNames } from './recruiting.ts';
import { computeProbationSuggestion } from './recruiting-handover.ts';
import {
  aggregateScorecardsDeterministically,
  computeCriteriaAverage,
  parseCriteriaArray,
} from './scorecard-aggregate.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const ACTIVE_PIPELINE_STAGES = new Set<HrCandidateStage>([
  'applied',
  'screening',
  'interview',
  'offer',
]);

const OFFER_STATUS_PRIORITY: Readonly<Record<HrJobOfferStatus, number>> = {
  accepted: 0,
  sent: 1,
  approved: 2,
  draft: 3,
  declined: 4,
  voided: 5,
};

const PREBOARDING_STATUS_PRIORITY: Readonly<Record<HrPreboardingInviteStatus, number>> = {
  approved: 0,
  submitted: 1,
  pending: 2,
  rejected: 3,
  revoked: 4,
};

const isoInstant = (value: Date | string): string =>
  typeof value === 'string' ? value : value.toISOString();

const isoInstantNullable = (value: Date | string | null | undefined): string | null =>
  value === null || value === undefined ? null : isoInstant(value);

const isoDateNullable = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
};

const formatDecimalWage = (raw: string): string => {
  const parsed = money(raw);
  return parsed.isInteger() ? parsed.toFixed(0) : parsed.toFixed(2);
};

const formatDecimalWageNullable = (raw: string | null | undefined): string | null =>
  raw === null || raw === undefined ? null : formatDecimalWage(raw);

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function normalizeInviteKind(raw: string | null | undefined): HrPreboardingInviteKind {
  return raw && (HR_PREBOARDING_INVITE_KINDS as readonly string[]).includes(raw)
    ? (raw as HrPreboardingInviteKind)
    : 'candidate';
}

function countValidDependents(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  let count = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const fullName = typeof rec.fullName === 'string' ? rec.fullName.trim() : '';
    const relationship =
      typeof rec.relationship === 'string' &&
      (HR_RELATIONS as readonly string[]).includes(rec.relationship);
    if (fullName && relationship) count += 1;
  }
  return count;
}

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

function mapMailStatusToDelivery(
  currentStatus: HrCandidateEmailStatus,
  mail:
    | {
        status: string;
        error_code: string | null;
        sent_at: Date | null;
        provider_message_id: string | null;
      }
    | undefined,
  currentFailureReason: string | null,
  currentProviderId: string | null,
  currentSentAt: Date | string | null,
): {
  status: HrCandidateEmailStatus;
  failureReason: string | null;
  providerMessageId: string | null;
  sentAt: Date | string | null;
} {
  if (!mail) {
    return {
      status: currentStatus,
      failureReason: currentFailureReason,
      providerMessageId: currentProviderId,
      sentAt: currentSentAt,
    };
  }
  if (mail.status === 'delivered') {
    return {
      status: 'delivered',
      failureReason: null,
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: mail.sent_at ?? currentSentAt,
    };
  }
  if (mail.status === 'sent') {
    return {
      status: 'sent',
      failureReason: null,
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: mail.sent_at ?? currentSentAt,
    };
  }
  if (mail.status === 'bounced' || mail.status === 'complained') {
    return {
      status: 'bounced',
      failureReason: mail.error_code ?? currentFailureReason ?? mail.status.toUpperCase(),
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: currentSentAt,
    };
  }
  if (mail.status === 'suppressed') {
    return {
      status: 'suppressed',
      failureReason: mail.error_code ?? currentFailureReason ?? 'MAIL_SUPPRESSED',
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: currentSentAt,
    };
  }
  if (mail.status === 'failed' || mail.status === 'ambiguous') {
    return {
      status: 'failed',
      failureReason: mail.error_code ?? currentFailureReason ?? mail.status.toUpperCase(),
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: currentSentAt,
    };
  }
  return {
    status: currentStatus,
    failureReason: currentFailureReason,
    providerMessageId: mail.provider_message_id ?? currentProviderId,
    sentAt: currentSentAt,
  };
}

async function loadRecruitingOrgContext(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date,
): Promise<HrRecruitingOrgContext> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['localization_pack', 'country_code', 'base_currency'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();

  const localizationPack: LocalizationPack =
    tenant?.localization_pack === 'global' ? 'global' : 'vn';
  const globalPack = isGlobalPack(localizationPack);
  const orgTimezone = resolveOrgTimezone({
    localizationPack,
    countryCode: tenant?.country_code ?? null,
  });
  const baseCurrency =
    tenant?.base_currency?.trim().toUpperCase() || (globalPack ? 'USD' : 'VND');
  const localToday = localDateInTimeZone(now, orgTimezone);

  return {
    localizationPack,
    isGlobalPack: globalPack,
    orgTimezone,
    baseCurrency,
    localToday,
  };
}

function computeDwellDays(fromIso: string, toMs: number): number {
  const startMs = Date.parse(fromIso);
  if (!Number.isFinite(startMs) || toMs <= startMs) return 0;
  return Math.floor((toMs - startMs) / DAY_MS);
}

function isOfferExpiringSoon(
  status: HrJobOfferStatus,
  expiresOn: string | null,
  localToday: string,
  expiringCutoffIso: string | null,
): boolean {
  if (status !== 'approved' && status !== 'sent') return false;
  if (!expiresOn || !expiringCutoffIso) return false;
  return expiresOn >= localToday && expiresOn <= expiringCutoffIso;
}

function isOfferReadyCard(card: HrRecruitingPipelineCard): boolean {
  if (card.stage === 'hired' || card.stage === 'rejected' || card.erasedAt !== null) return false;
  if (card.latestOffer?.status === 'accepted' || card.hasSubmittedPreboarding) return true;
  return (
    card.stage === 'offer' &&
    card.latestOffer !== null &&
    (card.latestOffer.status === 'approved' || card.latestOffer.status === 'sent')
  );
}

function isBottleneckCard(card: HrRecruitingPipelineCard): boolean {
  if (!ACTIVE_PIPELINE_STAGES.has(card.stage) || card.erasedAt !== null) return false;
  return card.slaBreached || card.scorecardOverdue || card.latestOffer?.isExpiringSoon === true;
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Visual Recruiting Pipeline Board (`hr.recruiting.pipeline.board`)
// ---------------------------------------------------------------------------------------------------------------------

export const recruitingPipelineBoard = defineQuery({
  name: 'hr.recruiting.pipeline.board',
  input: zHrRecruitingPipelineBoardInput,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.openingId
      ? { type: 'hr.job_opening', id: input.openingId }
      : input.legalEntityId
        ? { type: 'kernel.legal_entity', id: input.legalEntityId }
        : null,
  auditDetail: (input) => ({
    focus: input.focus ?? 'all',
    include_archived: input.includeArchived ? 'true' : 'false',
    ...(input.source !== undefined ? { source: input.source } : {}),
  }),
  handler: async (ctx, input): Promise<HrRecruitingPipelineBoardResult> => {
    userOf(ctx.actor);
    const parsed = zHrRecruitingPipelineBoardInput.parse(input);
    const now = new Date();
    const nowMs = now.getTime();

    if (parsed.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, parsed.legalEntityId);
      const entity = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.legalEntityId)
        .executeTakeFirst();
      if (!entity) {
        throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
      }
    }

    let openingsQuery = ctx.trx
      .selectFrom('ludy_hr.job_opening as o')
      .select([
        'o.id',
        'o.legal_entity_id',
        'o.title',
        'o.department_id',
        'o.department_name',
        'o.status',
        'o.work_location',
        'o.budget_min_wage',
        'o.budget_max_wage',
        sql<number>`(
          SELECT pg_catalog.count(*)::int
          FROM ludy_hr.candidate c
          WHERE c.org_id = o.org_id
            AND c.opening_id = o.id
            AND c.erased_at IS NULL
            AND c.stage IN ('applied', 'screening', 'interview', 'offer')
        )`.as('active_candidate_count'),
        sql<number>`(
          SELECT pg_catalog.count(*)::int
          FROM ludy_hr.candidate c
          WHERE c.org_id = o.org_id
            AND c.opening_id = o.id
            AND (${parsed.includeArchived}::boolean OR c.erased_at IS NULL)
        )`.as('total_candidate_count'),
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('o.legal_entity_id'));

    if (parsed.legalEntityId !== undefined) {
      openingsQuery = openingsQuery.where('o.legal_entity_id', '=', parsed.legalEntityId);
    }
    if (!parsed.includeArchived) {
      if (parsed.openingId !== undefined) {
        openingsQuery = openingsQuery.where((eb) =>
          eb.or([eb('o.status', '=', 'open'), eb('o.id', '=', parsed.openingId!)]),
        );
      } else {
        openingsQuery = openingsQuery.where('o.status', '=', 'open');
      }
    }

    let candQuery = ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) =>
        join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
      )
      .leftJoin('ludy_kernel.calendar_event as e', (join) =>
        join
          .onRef('e.org_id', '=', 'c.org_id')
          .onRef('e.id', '=', 'c.interview_event_id')
          .on('e.status', '=', 'active'),
      )
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.opening_id',
        'o.title as opening_title',
        'o.department_id as opening_department_id',
        'o.department_name as opening_department_name',
        'c.display_name',
        'c.stage',
        'c.source',
        'c.source_channel',
        'c.cv_storage_key',
        'c.years_experience',
        'c.expected_wage',
        'c.agreed_wage',
        'c.planned_start_on',
        'c.interview_event_id',
        'e.id as active_interview_event_id',
        'e.user_id as interviewer_user_id',
        'c.interview_starts_at',
        'c.hired_employee_id',
        'c.hired_at',
        'c.erased_at',
        'c.created_at',
        'c.updated_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('c.legal_entity_id'));

    if (parsed.legalEntityId !== undefined) {
      candQuery = candQuery.where('c.legal_entity_id', '=', parsed.legalEntityId);
    }
    if (parsed.openingId !== undefined) {
      candQuery = candQuery.where('c.opening_id', '=', parsed.openingId);
    }
    if (parsed.source !== undefined) {
      candQuery = candQuery.where('c.source', '=', parsed.source);
    }
    if (!parsed.includeArchived) {
      candQuery = candQuery.where('c.erased_at', 'is', null);
      if (parsed.openingId === undefined) {
        // Closing a filled opening must keep active pipeline candidates and hires visible
        // (e.g. newly hired employees still missing onboarding); only hide rejected rows on closed openings.
        candQuery = candQuery.where((eb) =>
          eb.or([
            eb('c.opening_id', 'is', null),
            eb('o.status', '=', 'open'),
            eb('c.stage', '!=', 'rejected'),
          ]),
        );
      }
    }
    const trimmedSearch = parsed.search?.trim() ?? '';
    if (trimmedSearch.length > 0) {
      const pattern = `%${escapeLikePattern(trimmedSearch)}%`;
      candQuery = candQuery.where(
        sql<boolean>`(
          c.display_name ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(o.title, '') ILIKE ${pattern} ESCAPE '\\'
          OR (c.erased_at IS NULL AND COALESCE(c.email, '') ILIKE ${pattern} ESCAPE '\\')
          OR (c.erased_at IS NULL AND COALESCE(c.phone, '') ILIKE ${pattern} ESCAPE '\\')
        )`,
      );
    }

    const stagePriorityOrder =
      parsed.focus === 'missing_onboarding'
        ? sql`CASE WHEN c.stage = 'hired' THEN 0 WHEN c.stage IN ('applied', 'screening', 'interview', 'offer') THEN 1 ELSE 2 END`
        : sql`CASE WHEN c.stage IN ('applied', 'screening', 'interview', 'offer') THEN 0 WHEN c.stage = 'hired' THEN 1 ELSE 2 END`;

    const [orgContext, openingRows, rawCandidateRows] = await Promise.all([
      loadRecruitingOrgContext(ctx, now),
      openingsQuery.orderBy('o.updated_at', 'desc').orderBy('o.id', 'desc').limit(200).execute(),
      candQuery
        .orderBy(stagePriorityOrder, 'asc')
        .orderBy('c.updated_at', 'desc')
        .orderBy('c.id', 'desc')
        .limit(RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES + 1)
        .execute(),
    ]);

    const truncated = rawCandidateRows.length > RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES;
    const candidateRows = truncated
      ? rawCandidateRows.slice(0, RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES)
      : rawCandidateRows;

    const candidateIds = candidateRows.map((r) => r.id);
    const hiredEmployeeIds = [
      ...new Set(
        candidateRows
          .map((r) => r.hired_employee_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];

    const [
      transitionRes,
      scorecardRes,
      offerRows,
      preboardingRows,
      interviewerNames,
    ] = await Promise.all([
      candidateIds.length > 0
        ? sql<{ candidate_id: string; to_stage: string; occurred_at: Date | string }>`
            SELECT DISTINCT ON (t.candidate_id, t.to_stage)
              t.candidate_id,
              t.to_stage,
              t.occurred_at
            FROM ludy_hr.candidate_stage_transition t
            WHERE t.org_id = ${ctx.orgId}::uuid
              AND t.candidate_id = ANY(${candidateIds}::uuid[])
            ORDER BY t.candidate_id, t.to_stage, t.occurred_at DESC, t.id DESC
          `.execute(ctx.trx)
        : Promise.resolve({ rows: [] as Array<{ candidate_id: string; to_stage: string; occurred_at: Date | string }> }),
      candidateIds.length > 0
        ? sql<{
            candidate_id: string;
            scorecard_count: number;
            latest_recommendation: string | null;
            average_score: string | null;
          }>`
            SELECT
              sc.candidate_id,
              pg_catalog.count(DISTINCT sc.id)::int AS scorecard_count,
              (pg_catalog.array_agg(sc.recommendation ORDER BY sc.created_at DESC, sc.id DESC))[1] AS latest_recommendation,
              pg_catalog.round(pg_catalog.avg((elem->>'score')::numeric), 2)::text AS average_score
            FROM ludy_hr.interview_scorecard sc
            LEFT JOIN LATERAL pg_catalog.jsonb_array_elements(
              CASE WHEN pg_catalog.jsonb_typeof(sc.criteria) = 'array' THEN sc.criteria ELSE '[]'::jsonb END
            ) elem ON (elem ? 'score') AND (elem->>'score') ~ '^[0-9]+(\\.[0-9]+)?$'
            WHERE sc.org_id = ${ctx.orgId}::uuid
              AND sc.candidate_id = ANY(${candidateIds}::uuid[])
            GROUP BY sc.candidate_id
          `.execute(ctx.trx)
        : Promise.resolve({
            rows: [] as Array<{
              candidate_id: string;
              scorecard_count: number;
              latest_recommendation: string | null;
              average_score: string | null;
            }>,
          }),
      candidateIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.job_offer')
            .select([
              'id',
              'candidate_id',
              'offer_number',
              'status',
              'offered_base_wage',
              'allowances_wage',
              'probation_wage',
              'probation_months',
              'start_on',
              'expires_on',
              'decided_at',
              'sent_at',
              'approved_at',
              'created_at',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('candidate_id', 'in', candidateIds)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : Promise.resolve([]),
      candidateIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.preboarding_invite')
            .select([
              'id',
              'candidate_id',
              'employee_id',
              'invite_kind',
              'status',
              'expires_at',
              'submitted_at',
              'reviewed_at',
              'created_at',
            ])
            .where('org_id', '=', ctx.orgId)
            .where((eb) =>
              hiredEmployeeIds.length > 0
                ? eb.or([
                    eb('candidate_id', 'in', candidateIds),
                    eb('employee_id', 'in', hiredEmployeeIds),
                  ])
                : eb('candidate_id', 'in', candidateIds),
            )
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : Promise.resolve([]),
      loadInterviewerNames(
        ctx,
        candidateRows.map((r) => (r.active_interview_event_id !== null ? r.interviewer_user_id : null)),
      ),
    ]);

    const stageEnteredByKey = new Map<string, string>();
    for (const t of transitionRes.rows) {
      stageEnteredByKey.set(`${t.candidate_id}:${t.to_stage}`, isoInstant(t.occurred_at));
    }

    const scorecardByCand = new Map(scorecardRes.rows.map((s) => [s.candidate_id, s]));

    const expiringCutoffIso = addCalendarDaysIso(
      orgContext.localToday,
      RECRUITING_OFFER_EXPIRING_DAYS,
    );

    const bestOfferByCand = new Map<
      string,
      {
        priority: number;
        sortMs: number;
        offer: HrRecruitingPipelineCardOffer;
      }
    >();
    for (const o of offerRows) {
      const status = o.status as HrJobOfferStatus;
      const priority = OFFER_STATUS_PRIORITY[status] ?? 99;
      const sortRaw = o.decided_at ?? o.sent_at ?? o.approved_at ?? o.created_at;
      const sortMs = Date.parse(isoInstant(sortRaw));
      const existing = bestOfferByCand.get(o.candidate_id);
      if (
        !existing ||
        priority < existing.priority ||
        (priority === existing.priority && sortMs > existing.sortMs)
      ) {
        const offeredBaseWage = formatDecimalWage(o.offered_base_wage);
        const allowancesWage = formatDecimalWage(o.allowances_wage);
        const expiresOn = isoDateNullable(o.expires_on);
        bestOfferByCand.set(o.candidate_id, {
          priority,
          sortMs,
          offer: {
            offerId: o.id,
            offerNumber: o.offer_number,
            status,
            offeredBaseWage,
            allowancesWage,
            totalMonthlyCompensation: computeOfferTotalCompensation(offeredBaseWage, allowancesWage),
            probationWage: formatDecimalWageNullable(o.probation_wage),
            probationMonths: o.probation_months,
            startOn: isoDate(o.start_on),
            expiresOn,
            isExpiringSoon: isOfferExpiringSoon(
              status,
              expiresOn,
              orgContext.localToday,
              expiringCutoffIso,
            ),
          },
        });
      }
    }

    type InviteLite = (typeof preboardingRows)[number];
    const invitesByCandidateId = new Map<string, InviteLite[]>();
    const invitesByEmployeeId = new Map<string, InviteLite[]>();
    for (const inv of preboardingRows) {
      if (inv.candidate_id) {
        const list = invitesByCandidateId.get(inv.candidate_id) ?? [];
        list.push(inv);
        invitesByCandidateId.set(inv.candidate_id, list);
      }
      if (inv.employee_id) {
        const list = invitesByEmployeeId.get(inv.employee_id) ?? [];
        list.push(inv);
        invitesByEmployeeId.set(inv.employee_id, list);
      }
    }

    const overdueCutoffMs = nowMs - RECRUITING_SCORECARD_OVERDUE_HOURS * HOUR_MS;

    const allCards: HrRecruitingPipelineCard[] = candidateRows.map((c) => {
      const erased = c.erased_at !== null;
      const stage = c.stage as HrCandidateStage;
      const appliedAt = isoInstant(c.created_at);
      const stageEnteredAt = stageEnteredByKey.get(`${c.id}:${stage}`) ?? appliedAt;
      const dwellDays = computeDwellDays(stageEnteredAt, nowMs);
      const slaBreached =
        !erased && ACTIVE_PIPELINE_STAGES.has(stage) && dwellDays >= RECRUITING_STAGE_SLA_DAYS;

      const sc = scorecardByCand.get(c.id);
      const scorecardCount = Number(sc?.scorecard_count ?? 0);
      const avgScore = sc?.average_score ?? null;
      const latestRecommendation =
        (sc?.latest_recommendation as HrScorecardRecommendation | null | undefined) ?? null;

      const hasActiveInterview =
        !erased &&
        c.interview_starts_at !== null &&
        (c.interview_event_id === null || c.active_interview_event_id !== null);
      const interviewIso = hasActiveInterview ? isoInstant(c.interview_starts_at!) : null;
      const interviewMs = interviewIso !== null ? Date.parse(interviewIso) : Number.NaN;
      const upcomingInterviewAt =
        interviewIso !== null && Number.isFinite(interviewMs) && interviewMs >= nowMs
          ? interviewIso
          : null;
      const scorecardOverdue =
        !erased &&
        stage === 'interview' &&
        Number.isFinite(interviewMs) &&
        interviewMs <= overdueCutoffMs &&
        scorecardCount === 0;

      const interviewerUserId = hasActiveInterview ? c.interviewer_user_id : null;
      const interviewerName = interviewerUserId
        ? (interviewerNames.get(interviewerUserId) ?? null)
        : null;

      const latestOffer = erased ? null : (bestOfferByCand.get(c.id)?.offer ?? null);

      const seenInviteIds = new Set<string>();
      const candidateInvites: InviteLite[] = [];
      for (const inv of invitesByCandidateId.get(c.id) ?? []) {
        if (!seenInviteIds.has(inv.id)) {
          seenInviteIds.add(inv.id);
          candidateInvites.push(inv);
        }
      }
      if (c.hired_employee_id) {
        for (const inv of invitesByEmployeeId.get(c.hired_employee_id) ?? []) {
          if (!seenInviteIds.has(inv.id)) {
            seenInviteIds.add(inv.id);
            candidateInvites.push(inv);
          }
        }
      }

      let preboardingStatus: HrPreboardingInviteStatus | null = null;
      let bestInviteRank = 99;
      let bestInviteMs = -1;
      let hasSubmittedPreboarding = false;
      let hasApprovedPreboarding = false;
      let hasSelfOnboardingInvite = false;

      for (const inv of candidateInvites) {
        const status = inv.status as HrPreboardingInviteStatus;
        const kind = normalizeInviteKind(inv.invite_kind);
        const expiresMs = Date.parse(isoInstant(inv.expires_at));
        const activePending = status === 'pending' && (!Number.isFinite(expiresMs) || expiresMs > nowMs);
        if (status === 'submitted') hasSubmittedPreboarding = true;
        if (status === 'approved') hasApprovedPreboarding = true;
        if (
          kind === 'employee_self_onboarding' &&
          (status === 'submitted' || status === 'approved' || activePending)
        ) {
          hasSelfOnboardingInvite = true;
        }
        const rank = PREBOARDING_STATUS_PRIORITY[status] ?? 99;
        const tsMs = Date.parse(isoInstant(inv.submitted_at ?? inv.reviewed_at ?? inv.created_at));
        if (rank < bestInviteRank || (rank === bestInviteRank && tsMs > bestInviteMs)) {
          bestInviteRank = rank;
          bestInviteMs = tsMs;
          preboardingStatus = status;
        }
      }

      const missingOnboarding =
        !erased &&
        stage === 'hired' &&
        c.hired_employee_id !== null &&
        !hasSubmittedPreboarding &&
        !hasApprovedPreboarding &&
        !hasSelfOnboardingInvite;

      return {
        candidateId: c.id,
        legalEntityId: c.legal_entity_id,
        openingId: c.opening_id,
        openingTitle: c.opening_title ?? null,
        departmentId: c.opening_department_id ?? null,
        departmentName: c.opening_department_name ?? null,
        displayName: erased ? HR_ERASED_NAME : c.display_name,
        stage,
        source: c.source as HrCandidateSource,
        sourceChannel: erased ? null : ((c.source_channel as HrCandidateSourceChannel | null) ?? null),
        hasCv: !erased && c.cv_storage_key !== null,
        yearsExperience: c.years_experience,
        expectedWage: formatDecimalWageNullable(c.expected_wage),
        agreedWage: formatDecimalWageNullable(c.agreed_wage),
        plannedStartOn: isoDateNullable(c.planned_start_on),
        appliedAt,
        stageEnteredAt,
        dwellDays,
        slaBreached,
        scorecardCount,
        avgScore,
        latestRecommendation,
        scorecardOverdue,
        upcomingInterviewAt,
        interviewerName,
        latestOffer,
        preboardingStatus,
        hasSubmittedPreboarding,
        hasSelfOnboardingInvite,
        hiredEmployeeId: c.hired_employee_id,
        hiredAt: isoInstantNullable(c.hired_at),
        missingOnboarding,
        erasedAt: isoInstantNullable(c.erased_at),
        updatedAt: isoInstant(c.updated_at),
      };
    });

    let activeCandidates = 0;
    let hiredCount = 0;
    let rejectedCount = 0;
    let bottleneckCount = 0;
    let offerReadyCount = 0;
    let missingOnboardingCount = 0;
    let scorecardOverdueCount = 0;
    let offerExpiringSoonCount = 0;

    for (const card of allCards) {
      if (ACTIVE_PIPELINE_STAGES.has(card.stage)) activeCandidates += 1;
      else if (card.stage === 'hired') hiredCount += 1;
      else if (card.stage === 'rejected') rejectedCount += 1;

      if (isBottleneckCard(card)) bottleneckCount += 1;
      if (isOfferReadyCard(card)) offerReadyCount += 1;
      if (card.missingOnboarding) missingOnboardingCount += 1;
      if (card.scorecardOverdue) scorecardOverdueCount += 1;
      if (card.latestOffer?.isExpiringSoon) offerExpiringSoonCount += 1;
    }

    const filteredCards = allCards.filter((card) => {
      if (parsed.focus === 'bottleneck') return isBottleneckCard(card);
      if (parsed.focus === 'offer_ready') return isOfferReadyCard(card);
      if (parsed.focus === 'missing_onboarding') return card.missingOnboarding;
      return true;
    });

    const cardsByStage = new Map<HrCandidateStage, HrRecruitingPipelineCard[]>();
    for (const stage of RECRUITING_PIPELINE_STAGES) {
      cardsByStage.set(stage, []);
    }
    for (const card of filteredCards) {
      cardsByStage.get(card.stage)?.push(card);
    }

    const columns: HrRecruitingPipelineColumn[] = RECRUITING_PIPELINE_STAGES.map((stage) => {
      const cards = cardsByStage.get(stage) ?? [];
      const slaBreachedCount = cards.filter((c) => c.slaBreached).length;
      return {
        stage,
        count: cards.length,
        slaBreachedCount,
        cards,
      };
    });

    const openings: HrRecruitingPipelineOpeningOption[] = openingRows.map((o) => ({
      id: o.id,
      legalEntityId: o.legal_entity_id,
      title: o.title,
      departmentId: o.department_id,
      departmentName: o.department_name,
      status: o.status as HrJobOpeningStatus,
      workLocation: o.work_location ?? null,
      budgetMinWage: formatDecimalWageNullable(o.budget_min_wage),
      budgetMaxWage: formatDecimalWageNullable(o.budget_max_wage),
      activeCandidateCount: Number(o.active_candidate_count ?? 0),
      totalCandidateCount: Number(o.total_candidate_count ?? 0),
    }));

    return {
      orgContext,
      focus: parsed.focus,
      openings,
      summary: {
        totalCandidates: allCards.length,
        activeCandidates,
        hiredCount,
        rejectedCount,
        bottleneckCount,
        offerReadyCount,
        missingOnboardingCount,
        scorecardOverdueCount,
        offerExpiringSoonCount,
        openOpeningsCount: openings.filter((o) => o.status === 'open').length,
        truncated,
      },
      columns,
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. Unified Candidate 360 Read (`hr.recruiting.candidate.detail360`)
// ---------------------------------------------------------------------------------------------------------------------

export const recruitingCandidateDetail360 = defineQuery({
  name: 'hr.recruiting.candidate.detail360',
  input: zHrRecruitingCandidateDetail360Input,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<HrRecruitingCandidateDetail360Result> => {
    userOf(ctx.actor);
    const parsed = zHrRecruitingCandidateDetail360Input.parse(input);
    const now = new Date();
    const nowMs = now.getTime();

    const [orgContext, candRow] = await Promise.all([
      loadRecruitingOrgContext(ctx, now),
      ctx.trx
        .selectFrom('ludy_hr.candidate as c')
        .leftJoin('ludy_hr.job_opening as o', (join) =>
          join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
        )
        .leftJoin('ludy_hr.payroll_employee as ref_emp', (join) =>
          join.onRef('ref_emp.org_id', '=', 'c.org_id').onRef('ref_emp.id', '=', 'c.referred_by_employee_id'),
        )
        .leftJoin('ludy_kernel.calendar_event as e', (join) =>
          join
            .onRef('e.org_id', '=', 'c.org_id')
            .onRef('e.id', '=', 'c.interview_event_id')
            .on('e.status', '=', 'active'),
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
          'e.time_zone as interview_time_zone',
          'c.interview_starts_at',
          'c.interview_ends_at',
          'c.hired_employee_id',
          'c.hired_at',
          'c.erased_at',
          'c.created_by',
          'c.created_at',
          'c.updated_at',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.id', '=', parsed.candidateId)
        .where(legalEntityScopeSql('c.legal_entity_id'))
        .executeTakeFirst(),
    ]);

    if (!candRow) throw candidateNotFound();
    await assertLegalEntityAllowed(ctx, candRow.legal_entity_id);
    const erased = candRow.erased_at !== null;

    const normEmail = !erased && candRow.pdpl_consented_at !== null ? normalizeCandidateEmail(candRow.email) : null;
    const phoneVariants =
      !erased && candRow.pdpl_consented_at !== null
        ? candidatePhoneLookupVariants(normalizeCandidatePhone(candRow.phone))
        : [];
    const candCreatedAtIso = isoInstant(candRow.created_at);

    const [
      openingRow,
      transitionRows,
      bookingRows,
      scorecardRows,
      offerRows,
      emailRows,
      preboardingRows,
      returningCountRow,
    ] = await Promise.all([
      candRow.opening_id
        ? ctx.trx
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
              sql<number>`(
                SELECT pg_catalog.count(*)::int
                FROM ludy_hr.candidate c2
                WHERE c2.org_id = o.org_id AND c2.opening_id = o.id
              )`.as('candidate_count'),
            ])
            .where('o.org_id', '=', ctx.orgId)
            .where('o.legal_entity_id', '=', candRow.legal_entity_id)
            .where('o.id', '=', candRow.opening_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      ctx.trx
        .selectFrom('ludy_hr.candidate_stage_transition')
        .select(['id', 'from_stage', 'to_stage', 'occurred_at', 'created_by'])
        .where('org_id', '=', ctx.orgId)
        .where('candidate_id', '=', candRow.id)
        .orderBy('occurred_at', 'desc')
        .orderBy('id', 'desc')
        .limit(100)
        .execute()
        .then((rows) => rows.reverse()),
      erased
        ? Promise.resolve([])
        : ctx.trx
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
            .where('candidate_id', '=', candRow.id)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .limit(50)
            .execute(),
      ctx.trx
        .selectFrom('ludy_hr.interview_scorecard')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('candidate_id', '=', candRow.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(100)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.job_offer')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('candidate_id', '=', candRow.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(100)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.candidate_email_delivery')
        .select([
          'id',
          'legal_entity_id',
          'candidate_id',
          'opening_id',
          'template_kind',
          'recipient_email',
          'subject',
          'body_preview',
          'include_booking_link',
          'outbox_id',
          'provider_message_id',
          'status',
          'failure_reason',
          'sent_by',
          'sent_at',
          'erased_at',
          'created_at',
          'updated_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('candidate_id', '=', candRow.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(100)
        .execute(),
      // Masked presence booleans ONLY: never select raw sealed columns or call ctx.unsealSubject.
      ctx.trx
        .selectFrom('ludy_hr.preboarding_invite')
        .select([
          'id',
          'invite_kind',
          'status',
          'candidate_id',
          'employee_id',
          'expected_start_date',
          'expires_at',
          'submitted_at',
          'reviewed_at',
          'pdpl_consent_at',
          'bank_code',
          'dependents_json',
          'created_at',
          sql<boolean>`(national_id_sealed IS NOT NULL)`.as('has_national_id'),
          sql<boolean>`(tax_code_sealed IS NOT NULL)`.as('has_tax_code'),
          sql<boolean>`(bank_account_sealed IS NOT NULL)`.as('has_bank_account'),
          sql<boolean>`(insurance_number_sealed IS NOT NULL)`.as('has_insurance_number'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', candRow.legal_entity_id)
        .where((eb) =>
          candRow.hired_employee_id
            ? eb.or([
                eb('candidate_id', '=', candRow.id),
                eb('employee_id', '=', candRow.hired_employee_id),
              ])
            : eb('candidate_id', '=', candRow.id),
        )
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(50)
        .execute(),
      normEmail !== null || phoneVariants.length > 0
        ? sql<{ n: number }>`
            SELECT pg_catalog.count(*)::int AS n
            FROM ludy_hr.candidate c2
            WHERE c2.org_id = ${ctx.orgId}::uuid
              AND c2.legal_entity_id = ${candRow.legal_entity_id}::uuid
              AND c2.erased_at IS NULL
              AND c2.pdpl_consented_at IS NOT NULL
              AND (c2.created_at, c2.id) < (${candCreatedAtIso}::timestamptz, ${candRow.id}::uuid)
              AND (
                (${normEmail !== null}::boolean AND c2.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(c2.email)) = ${normEmail})
                OR (
                  pg_catalog.cardinality(${phoneVariants}::text[]) > 0
                  AND c2.phone IS NOT NULL
                  AND pg_catalog.regexp_replace(c2.phone, '[^0-9]', '', 'g') = ANY(${phoneVariants}::text[])
                )
              )
          `.execute(ctx.trx)
        : Promise.resolve({ rows: [{ n: 0 }] }),
    ]);

    const outboxIds = emailRows
      .map((r) => r.outbox_id)
      .filter((id): id is string => id !== null);
    const allUserIds: Array<string | null | undefined> = [
      candRow.active_interview_event_id !== null ? candRow.interviewer_user_id : null,
      candRow.created_by,
      ...transitionRows.map((t) => t.created_by),
      ...bookingRows.map((b) => b.interviewer_user_id),
      ...scorecardRows.map((s) => s.interviewer_user_id),
    ];

    const [mailRows, userNames] = await Promise.all([
      outboxIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_kernel.mail_message')
            .select(['id', 'status', 'error_code', 'provider_message_id', 'sent_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', outboxIds)
            .execute()
        : Promise.resolve([]),
      loadInterviewerNames(ctx, allUserIds),
    ]);

    const mailById = new Map(mailRows.map((m) => [m.id, m]));

    const hasActiveInterview =
      !erased && candRow.active_interview_event_id !== null && candRow.interview_starts_at !== null;
    const activeInterviewerUserId = hasActiveInterview ? candRow.interviewer_user_id : null;
    const returningCount = erased ? 0 : Number(returningCountRow.rows[0]?.n ?? 0);

    const candidate: HrCandidateView = {
      id: candRow.id,
      legalEntityId: candRow.legal_entity_id,
      openingId: candRow.opening_id,
      openingTitle: candRow.opening_title ?? null,
      departmentId: candRow.opening_department_id ?? null,
      departmentName: candRow.opening_department_name ?? null,
      displayName: erased ? HR_ERASED_NAME : candRow.display_name,
      email: erased ? null : candRow.email,
      phone: erased ? null : candRow.phone,
      stage: candRow.stage as HrCandidateStage,
      source: candRow.source as HrCandidateSource,
      sourceChannel: erased ? null : ((candRow.source_channel as HrCandidateSourceChannel | null) ?? null),
      referredByEmployeeId: erased ? null : candRow.referred_by_employee_id,
      referredByEmployeeName:
        erased || candRow.referrer_erased_at !== null ? null : (candRow.referrer_display_name ?? null),
      appliedViaCareers: Boolean(candRow.applied_via_careers),
      pdplConsentedAt: isoInstantNullable(candRow.pdpl_consented_at),
      hasCv: !erased && candRow.cv_storage_key !== null,
      cvFilename: erased ? null : candRow.cv_filename,
      cvSizeBytes: erased ? null : candRow.cv_size_bytes,
      yearsExperience: candRow.years_experience,
      matchedSkills: candRow.matched_skills,
      expectedWage: formatDecimalWageNullable(candRow.expected_wage),
      agreedWage: formatDecimalWageNullable(candRow.agreed_wage),
      plannedStartOn: isoDateNullable(candRow.planned_start_on),
      notes: erased ? null : candRow.notes,
      interviewEventId: hasActiveInterview ? candRow.active_interview_event_id : null,
      interviewStartsAt: hasActiveInterview ? isoInstantNullable(candRow.interview_starts_at) : null,
      interviewEndsAt: hasActiveInterview ? isoInstantNullable(candRow.interview_ends_at) : null,
      interviewerUserId: activeInterviewerUserId,
      interviewerName: activeInterviewerUserId
        ? (userNames.get(activeInterviewerUserId) ?? null)
        : null,
      hiredEmployeeId: candRow.hired_employee_id,
      hiredAt: isoInstantNullable(candRow.hired_at),
      erasedAt: isoInstantNullable(candRow.erased_at),
      returningCount,
      createdAt: candCreatedAtIso,
      updatedAt: isoInstant(candRow.updated_at),
    };

    const opening: HrOpeningView | null = openingRow
      ? {
          id: openingRow.id,
          legalEntityId: openingRow.legal_entity_id,
          departmentId: openingRow.department_id,
          title: openingRow.title,
          departmentName: openingRow.department_name,
          contractType: openingRow.contract_type as HrContractType,
          region: openingRow.region as HrRegion,
          payFunction: openingRow.pay_function as HrPayFunction,
          budgetMinWage: formatDecimalWageNullable(openingRow.budget_min_wage),
          budgetMaxWage: formatDecimalWageNullable(openingRow.budget_max_wage),
          requiredSkills: openingRow.required_skills,
          publicEnabled: Boolean(openingRow.public_enabled),
          publicDescription: openingRow.public_description ?? null,
          workLocation: openingRow.work_location ?? null,
          status: openingRow.status as HrJobOpeningStatus,
          closedAt: isoInstantNullable(openingRow.closed_at),
          candidateCount: Number(openingRow.candidate_count ?? 0),
          createdAt: isoInstant(openingRow.created_at),
          updatedAt: isoInstant(openingRow.updated_at),
        }
      : null;

    const stageHistory: HrRecruitingStageHistoryItem[] =
      transitionRows.length > 0
        ? transitionRows.map((t, idx) => {
            const occurredAt = isoInstant(t.occurred_at);
            const nextTransition = transitionRows[idx + 1];
            const exitedAt = nextTransition ? isoInstant(nextTransition.occurred_at) : null;
            const endMs = exitedAt ? Date.parse(exitedAt) : nowMs;
            return {
              id: t.id,
              fromStage: (t.from_stage as HrCandidateStage | null) ?? null,
              toStage: t.to_stage as HrCandidateStage,
              occurredAt,
              exitedAt,
              dwellDays: computeDwellDays(occurredAt, endMs),
              actorUserId: t.created_by,
              actorName: t.created_by ? (userNames.get(t.created_by) ?? null) : null,
            };
          })
        : [
            {
              id: candRow.id,
              fromStage: null,
              toStage: candidate.stage,
              occurredAt: candCreatedAtIso,
              exitedAt: null,
              dwellDays: computeDwellDays(candCreatedAtIso, nowMs),
              actorUserId: candRow.created_by,
              actorName: candRow.created_by ? (userNames.get(candRow.created_by) ?? null) : null,
            },
          ];

    let stageEnteredAt = candCreatedAtIso;
    for (let i = stageHistory.length - 1; i >= 0; i -= 1) {
      const item = stageHistory[i];
      if (item && item.toStage === candidate.stage) {
        stageEnteredAt = item.occurredAt;
        break;
      }
    }
    const dwellDays = computeDwellDays(stageEnteredAt, nowMs);
    const slaBreached =
      !erased &&
      ACTIVE_PIPELINE_STAGES.has(candidate.stage) &&
      dwellDays >= RECRUITING_STAGE_SLA_DAYS;

    const bookingLinks: HrInterviewBookingLinkItem[] = bookingRows.map((r) => {
      const expiresMs = Date.parse(isoInstant(r.expires_at));
      const effectiveStatus: HrInterviewBookingLinkStatus =
        r.status === 'active' && Number.isFinite(expiresMs) && expiresMs <= nowMs
          ? 'expired'
          : (r.status as HrInterviewBookingLinkStatus);
      return {
        id: r.id,
        candidateId: r.candidate_id,
        jobOpeningId: r.job_opening_id,
        interviewerUserId: r.interviewer_user_id,
        interviewerName: r.interviewer_user_id
          ? (userNames.get(r.interviewer_user_id) ?? null)
          : null,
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

    const activeEvent =
      hasActiveInterview && candRow.interview_ends_at !== null
        ? {
            eventId: candRow.active_interview_event_id!,
            startsAt: isoInstant(candRow.interview_starts_at!),
            endsAt: isoInstant(candRow.interview_ends_at),
            timeZone: candRow.interview_time_zone ?? orgContext.orgTimezone,
            interviewerUserId: activeInterviewerUserId,
            interviewerName: activeInterviewerUserId
              ? (userNames.get(activeInterviewerUserId) ?? null)
              : null,
          }
        : null;

    const scorecards: HrScorecardView[] = scorecardRows.map((r) => {
      const criteria = parseCriteriaArray(r.criteria);
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        candidateId: r.candidate_id,
        interviewerUserId: r.interviewer_user_id,
        interviewerName: r.interviewer_user_id
          ? (userNames.get(r.interviewer_user_id) ?? null)
          : null,
        criteria,
        averageScore: computeCriteriaAverage(criteria),
        recommendation: r.recommendation as HrScorecardRecommendation,
        notes: erased ? null : r.notes,
        createdBy: r.created_by,
        createdAt: isoInstant(r.created_at),
        updatedAt: isoInstant(r.updated_at),
      };
    });

    const scorecardSummary = aggregateScorecardsDeterministically(
      scorecards.map((s) => ({
        criteria: s.criteria,
        recommendation: s.recommendation,
      })),
    );

    const offers: HrJobOfferView[] = offerRows.map((o) => {
      const baseWage = formatDecimalWage(o.offered_base_wage);
      const allowances = formatDecimalWage(o.allowances_wage);
      return {
        id: o.id,
        legalEntityId: o.legal_entity_id,
        candidateId: o.candidate_id,
        openingId: o.opening_id,
        offerNumber: o.offer_number,
        jobTitle: o.job_title,
        departmentName: o.department_name,
        contractType: o.contract_type as HrContractType,
        offeredBaseWage: baseWage,
        probationWage: formatDecimalWageNullable(o.probation_wage),
        allowancesWage: allowances,
        totalMonthlyCompensation: computeOfferTotalCompensation(baseWage, allowances),
        probationMonths: o.probation_months,
        startOn: isoDate(o.start_on),
        expiresOn: isoDateNullable(o.expires_on),
        notes: erased ? null : o.notes,
        status: o.status as HrJobOfferStatus,
        approvedBy: o.approved_by,
        approvedAt: isoInstantNullable(o.approved_at),
        sentAt: isoInstantNullable(o.sent_at),
        decidedAt: isoInstantNullable(o.decided_at),
        signEnvelopeId: o.sign_envelope_id,
        createdBy: o.created_by,
        createdAt: isoInstant(o.created_at),
        updatedAt: isoInstant(o.updated_at),
      };
    });

    const handoverCandidateOffers = offers
      .filter((o) => o.status === 'accepted' || o.status === 'sent' || o.status === 'approved')
      .sort((a, b) => {
        const prio = OFFER_STATUS_PRIORITY[a.status] - OFFER_STATUS_PRIORITY[b.status];
        if (prio !== 0) return prio;
        const tsA = a.decidedAt ?? a.sentAt ?? a.approvedAt ?? a.createdAt;
        const tsB = b.decidedAt ?? b.sentAt ?? b.approvedAt ?? b.createdAt;
        return tsB.localeCompare(tsA) || b.id.localeCompare(a.id);
      });
    const activeOffer: HrJobOfferView | null = erased ? null : (handoverCandidateOffers[0] ?? null);

    const emailDeliveries: HrCandidateEmailDeliveryView[] = emailRows.map((r) => {
      const rowErased = erased || r.erased_at !== null;
      const synced = mapMailStatusToDelivery(
        r.status as HrCandidateEmailStatus,
        r.outbox_id ? mailById.get(r.outbox_id) : undefined,
        r.failure_reason,
        r.provider_message_id,
        r.sent_at,
      );
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        candidateId: r.candidate_id,
        openingId: r.opening_id,
        templateKind: r.template_kind as HrCandidateEmailTemplateKind,
        recipientEmail: rowErased ? null : r.recipient_email,
        subject: rowErased ? null : r.subject,
        bodyPreview: rowErased ? null : r.body_preview,
        includeBookingLink: r.include_booking_link,
        outboxId: r.outbox_id,
        providerMessageId: rowErased ? null : synced.providerMessageId,
        status: synced.status,
        failureReason: rowErased ? null : synced.failureReason,
        sentBy: r.sent_by,
        sentAt: isoInstantNullable(synced.sentAt),
        erasedAt: isoInstantNullable(r.erased_at),
        createdAt: isoInstant(r.created_at),
        updatedAt: isoInstant(r.updated_at),
      };
    });

    const mappedInvites: HrRecruitingCandidateDetail360Preboarding[] = preboardingRows.map((p) => ({
      inviteId: p.id,
      inviteKind: normalizeInviteKind(p.invite_kind),
      status: p.status as HrPreboardingInviteStatus,
      linkedEmployeeId: p.employee_id,
      expectedStartDate: isoDateNullable(p.expected_start_date),
      expiresAt: isoInstant(p.expires_at),
      submittedAt: isoInstantNullable(p.submitted_at),
      reviewedAt: isoInstantNullable(p.reviewed_at),
      pdplConsented: p.pdpl_consent_at !== null,
      bankCode: erased ? null : p.bank_code,
      hasNationalId: Boolean(p.has_national_id),
      hasTaxCode: Boolean(p.has_tax_code),
      hasBankAccount: Boolean(p.has_bank_account),
      hasInsuranceNumber: Boolean(p.has_insurance_number),
      dependentsCount: countValidDependents(p.dependents_json),
    }));

    const pickBestInvite = (
      items: readonly HrRecruitingCandidateDetail360Preboarding[],
    ): HrRecruitingCandidateDetail360Preboarding | null => {
      if (items.length === 0) return null;
      return [...items].sort((a, b) => {
        const prio =
          (PREBOARDING_STATUS_PRIORITY[a.status] ?? 99) -
          (PREBOARDING_STATUS_PRIORITY[b.status] ?? 99);
        if (prio !== 0) return prio;
        const tsA = a.submittedAt ?? a.reviewedAt ?? a.expiresAt;
        const tsB = b.submittedAt ?? b.reviewedAt ?? b.expiresAt;
        return tsB.localeCompare(tsA) || b.inviteId.localeCompare(a.inviteId);
      })[0]!;
    };

    const candidateInvitesOnly = mappedInvites.filter((i) => i.inviteKind === 'candidate');
    const selfOnboardingInvitesOnly = mappedInvites.filter(
      (i) => i.inviteKind === 'employee_self_onboarding',
    );
    const preboarding = pickBestInvite(candidateInvitesOnly);
    const selfOnboardingInvite = pickBestInvite(selfOnboardingInvitesOnly);

    const hasSubmittedOrApproved = mappedInvites.some(
      (i) => i.status === 'submitted' || i.status === 'approved',
    );
    const hasActiveSelfOnboarding = selfOnboardingInvitesOnly.some((i) => {
      if (i.status === 'submitted' || i.status === 'approved') return true;
      if (i.status !== 'pending') return false;
      const expMs = Date.parse(i.expiresAt);
      return !Number.isFinite(expMs) || expMs > nowMs;
    });
    const missingOnboarding =
      !erased &&
      candidate.stage === 'hired' &&
      candidate.hiredEmployeeId !== null &&
      !hasSubmittedOrApproved &&
      !hasActiveSelfOnboarding;

    const probationSuggestion = activeOffer
      ? computeProbationSuggestion(
          activeOffer.startOn,
          activeOffer.probationMonths,
          parsed.probationRoleTier ?? 'college_or_above',
          { isGlobalPack: orgContext.isGlobalPack },
        )
      : { suggestedProbationEndOn: null, probationCapApplied: false };

    const hirePreviewOffer: HrHirePreviewOffer | null = activeOffer
      ? {
          offerId: activeOffer.id,
          status: activeOffer.status,
          jobTitle: activeOffer.jobTitle,
          departmentName: activeOffer.departmentName,
          contractType: activeOffer.contractType,
          offeredBaseWage: activeOffer.offeredBaseWage,
          probationWage: activeOffer.probationWage,
          allowancesWage: activeOffer.allowancesWage,
          probationMonths: activeOffer.probationMonths,
          startOn: activeOffer.startOn,
          suggestedProbationEndOn: probationSuggestion.suggestedProbationEndOn,
        }
      : null;

    const handoverPreboardingCandidate = erased
      ? null
      : ([...candidateInvitesOnly]
          .filter((i) => i.status === 'submitted' || i.status === 'approved')
          .sort((a, b) => {
            const rankA = a.status === 'approved' && a.linkedEmployeeId !== null ? 0 : a.status === 'submitted' ? 1 : 2;
            const rankB = b.status === 'approved' && b.linkedEmployeeId !== null ? 0 : b.status === 'submitted' ? 1 : 2;
            if (rankA !== rankB) return rankA - rankB;
            const tsA = a.submittedAt ?? a.reviewedAt ?? a.expiresAt;
            const tsB = b.submittedAt ?? b.reviewedAt ?? b.expiresAt;
            return tsB.localeCompare(tsA) || b.inviteId.localeCompare(a.inviteId);
          })[0] ?? null);

    const hirePreviewPreboarding: HrHirePreviewPreboarding | null = handoverPreboardingCandidate
      ? {
          inviteId: handoverPreboardingCandidate.inviteId,
          status: handoverPreboardingCandidate.status,
          linkedEmployeeId: handoverPreboardingCandidate.linkedEmployeeId,
          expectedStartDate: handoverPreboardingCandidate.expectedStartDate,
          pdplConsented: handoverPreboardingCandidate.pdplConsented,
          bankCode: handoverPreboardingCandidate.bankCode,
          hasNationalId: handoverPreboardingCandidate.hasNationalId,
          hasTaxCode: handoverPreboardingCandidate.hasTaxCode,
          hasBankAccount: handoverPreboardingCandidate.hasBankAccount,
          hasInsuranceNumber: handoverPreboardingCandidate.hasInsuranceNumber,
          dependentsCount: handoverPreboardingCandidate.dependentsCount,
        }
      : null;

    return {
      orgContext,
      candidate,
      opening,
      stageEnteredAt,
      dwellDays,
      slaBreached,
      stageHistory,
      interviews: {
        activeEvent,
        bookingLinks,
      },
      scorecards,
      scorecardSummary,
      offers,
      activeOffer,
      emailDeliveries,
      preboarding,
      selfOnboardingInvite,
      missingOnboarding,
      hirePreview: {
        candidateId: candidate.id,
        legalEntityId: candidate.legalEntityId,
        probationCapApplied: probationSuggestion.probationCapApplied,
        acceptedOffer: hirePreviewOffer,
        preboarding: hirePreviewPreboarding,
      },
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Stage 46 S46-2 (#13064): AI Ly Pseudonymized Pipeline Brief Source, AI Status, Audit & Vy Watches
// ---------------------------------------------------------------------------------------------------------------------

const RECRUITING_BRIEF_MAX_ROWS = 50;
const RECRUITING_FORBIDDEN_SAMPLE_LIMIT = 500;

export interface HrRecruitingPipelineBriefSourceData {
  orgContext: HrRecruitingOrgContext;
  openingId: string | null;
  legalEntityId: string | null;
  scopeLegalEntityIds: string[];
  lang: 'vi' | 'en';
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  source: {
    localizationPack: 'vn' | 'global';
    isGlobalPack: boolean;
    asOfDate: string;
    scopedToOpening: boolean;
    openOpeningsCount: number;
    activeCandidatesCount: number;
    stageCounts: {
      applied: number;
      screening: number;
      interview: number;
      offer: number;
      hired: number;
    };
    stalledCandidates: Array<{
      candidateAlias: string;
      openingAlias: string | null;
      departmentAlias: string | null;
      stage: 'screening' | 'interview';
      dwellDays: number;
    }>;
    overdueScorecards: Array<{
      candidateAlias: string;
      openingAlias: string | null;
      departmentAlias: string | null;
      hoursOverdue: number;
    }>;
    offerAlerts: Array<{
      candidateAlias: string;
      openingAlias: string | null;
      departmentAlias: string | null;
      alertKind: 'accepted_not_hired' | 'sent_expiring_soon';
      daysUntilExpiry: number | null;
    }>;
    missingOnboardings: Array<{
      candidateAlias: string;
      openingAlias: string | null;
      departmentAlias: string | null;
      daysSinceHired: number;
    }>;
    totalCounts: {
      slaBottleneck: number;
      scorecardOverdue: number;
      offerAcceptedNotHired: number;
      offerSentExpiringSoon: number;
      offerAlertTotal: number;
      hiredMissingOnboarding: number;
    };
  };
  forbiddenTerms: string[];
}

export interface RecruitingPipelineTodayWatchSignals {
  slaBottleneckCount: number;
  offerReadyToHireCount: number;
  offerReadyHasBlocker: boolean;
}

function addForbiddenTerm(set: Set<string>, raw: string | null | undefined): void {
  if (!raw) return;
  const trimmed = raw.trim();
  if (trimmed.length >= 2) set.add(trimmed);
}

async function assertRecruitingScopeRetained(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  opts: {
    legalEntityId?: string | undefined;
    openingId?: string | undefined;
    requiredLegalEntityIds?: readonly string[] | undefined;
  },
): Promise<void> {
  if (opts.legalEntityId !== undefined) {
    await assertLegalEntityAllowed(ctx, opts.legalEntityId);
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', opts.legalEntityId)
      .executeTakeFirst();
    if (!entity) {
      throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
    }
  }
  if (opts.requiredLegalEntityIds !== undefined) {
    for (const leId of opts.requiredLegalEntityIds) {
      await assertLegalEntityAllowed(ctx, leId);
    }
  }
  if (opts.openingId !== undefined) {
    let q = ctx.trx
      .selectFrom('ludy_hr.job_opening')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', opts.openingId)
      .where(legalEntityScopeSql('legal_entity_id'));
    if (opts.legalEntityId !== undefined) {
      q = q.where('legal_entity_id', '=', opts.legalEntityId);
    }
    const opening = await q.executeTakeFirst();
    if (!opening) {
      throw new DomainError('HR_OPENING_NOT_FOUND', 404, 'Không tìm thấy vị trí tuyển dụng này');
    }
  }
}

interface RawRecruitingPipelineSnapshot {
  orgContext: HrRecruitingOrgContext;
  openOpeningsCount: number;
  activeCandidatesCount: number;
  stageCounts: {
    applied: number;
    screening: number;
    interview: number;
    offer: number;
    hired: number;
  };
  scopeLegalEntityIds: string[];
  stalledRows: Array<{
    candidateId: string;
    openingId: string | null;
    departmentId: string | null;
    stage: 'screening' | 'interview';
    dwellDays: number;
  }>;
  overdueScorecardRows: Array<{
    candidateId: string;
    openingId: string | null;
    departmentId: string | null;
    hoursOverdue: number;
  }>;
  offerAlertRows: Array<{
    candidateId: string;
    openingId: string | null;
    departmentId: string | null;
    alertKind: 'accepted_not_hired' | 'sent_expiring_soon';
    daysUntilExpiry: number | null;
  }>;
  missingOnboardingRows: Array<{
    candidateId: string;
    openingId: string | null;
    departmentId: string | null;
    daysSinceHired: number;
  }>;
  forbiddenTerms: string[];
}

async function loadRecruitingPipelineSnapshot(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  opts: {
    legalEntityId?: string | undefined;
    openingId?: string | undefined;
    includeForbiddenTerms: boolean;
  },
  now: Date,
): Promise<RawRecruitingPipelineSnapshot> {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const slaCutoffIso = new Date(nowMs - RECRUITING_STAGE_SLA_DAYS * DAY_MS).toISOString();
  const overdueCutoffIso = new Date(nowMs - RECRUITING_SCORECARD_OVERDUE_HOURS * HOUR_MS).toISOString();

  const forbidden = new Set<string>();
  if (opts.includeForbiddenTerms) {
    forbidden.add(ctx.orgId);
    if (opts.legalEntityId) forbidden.add(opts.legalEntityId);
    if (opts.openingId) forbidden.add(opts.openingId);
  }

  const orgContext = await loadRecruitingOrgContext(ctx, now);
  const expiringCutoffIso =
    addCalendarDaysIso(orgContext.localToday, RECRUITING_OFFER_EXPIRING_DAYS) ??
    orgContext.localToday;
  const localTodayCal = parseIsoCalendarDate(orgContext.localToday);

  const leFilterSql =
    opts.legalEntityId !== undefined
      ? sql`AND c.legal_entity_id = ${opts.legalEntityId}::uuid`
      : sql``;
  const openingFilterSql =
    opts.openingId !== undefined ? sql`AND c.opening_id = ${opts.openingId}::uuid` : sql``;
  const leScopeCandSql = legalEntityScopeSql('c.legal_entity_id');

  let openOpeningsCountQuery = ctx.trx
    .selectFrom('ludy_hr.job_opening as o')
    .select(sql<number>`pg_catalog.count(*)::int`.as('n'))
    .where('o.org_id', '=', ctx.orgId)
    .where('o.status', '=', 'open')
    .where(legalEntityScopeSql('o.legal_entity_id'));
  let openOpeningsLeQuery = ctx.trx
    .selectFrom('ludy_hr.job_opening as o')
    .select(['o.legal_entity_id'])
    .distinct()
    .where('o.org_id', '=', ctx.orgId)
    .where('o.status', '=', 'open')
    .where(legalEntityScopeSql('o.legal_entity_id'));
  if (opts.legalEntityId !== undefined) {
    openOpeningsCountQuery = openOpeningsCountQuery.where(
      'o.legal_entity_id',
      '=',
      opts.legalEntityId,
    );
    openOpeningsLeQuery = openOpeningsLeQuery.where('o.legal_entity_id', '=', opts.legalEntityId);
  }
  if (opts.openingId !== undefined) {
    openOpeningsCountQuery = openOpeningsCountQuery.where('o.id', '=', opts.openingId);
    openOpeningsLeQuery = openOpeningsLeQuery.where('o.id', '=', opts.openingId);
  }

  // Exact SQL aggregates & per-check queries over the full authorized scope (no row-cap truncation).
  const [
    openOpeningsCountRow,
    openOpeningsLeRows,
    stageCountRes,
    candLeRes,
    stalledRes,
    overdueRes,
    offerAlertRes,
    missingOnboardingRes,
  ] = await Promise.all([
    openOpeningsCountQuery.executeTakeFirst(),
    openOpeningsLeQuery.limit(200).execute(),
    sql<{ stage: string; n: number }>`
      SELECT c.stage, pg_catalog.count(*)::int AS n
      FROM ludy_hr.candidate c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.erased_at IS NULL
        AND c.stage != 'rejected'
        AND ${leScopeCandSql}
        ${leFilterSql}
        ${openingFilterSql}
      GROUP BY c.stage
    `.execute(ctx.trx),
    sql<{ legal_entity_id: string }>`
      SELECT DISTINCT c.legal_entity_id
      FROM ludy_hr.candidate c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.erased_at IS NULL
        AND c.stage != 'rejected'
        AND ${leScopeCandSql}
        ${leFilterSql}
        ${openingFilterSql}
      LIMIT 200
    `.execute(ctx.trx),
    // Check 1: candidates stalled >= 7 days in screening or interview
    sql<{
      candidate_id: string;
      legal_entity_id: string;
      opening_id: string | null;
      department_id: string | null;
      stage: string;
      entered_at: Date | string;
    }>`
      SELECT
        c.id AS candidate_id,
        c.legal_entity_id,
        c.opening_id,
        o.department_id,
        c.stage,
        COALESCE(t.occurred_at, c.created_at) AS entered_at
      FROM ludy_hr.candidate c
      LEFT JOIN ludy_hr.job_opening o
        ON o.org_id = c.org_id AND o.id = c.opening_id
      LEFT JOIN LATERAL (
        SELECT cst.occurred_at
        FROM ludy_hr.candidate_stage_transition cst
        WHERE cst.org_id = c.org_id
          AND cst.candidate_id = c.id
          AND cst.to_stage = c.stage
        ORDER BY cst.occurred_at DESC, cst.id DESC
        LIMIT 1
      ) t ON true
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.erased_at IS NULL
        AND c.stage IN ('screening', 'interview')
        AND COALESCE(t.occurred_at, c.created_at) <= ${slaCutoffIso}::timestamptz
        AND ${leScopeCandSql}
        ${leFilterSql}
        ${openingFilterSql}
      ORDER BY COALESCE(t.occurred_at, c.created_at) ASC, c.id ASC
    `.execute(ctx.trx),
    // Check 2: completed interview > 24h ago with zero submitted scorecards
    sql<{
      candidate_id: string;
      legal_entity_id: string;
      opening_id: string | null;
      department_id: string | null;
      interview_end_at: Date | string;
    }>`
      SELECT
        c.id AS candidate_id,
        c.legal_entity_id,
        c.opening_id,
        o.department_id,
        COALESCE(c.interview_ends_at, c.interview_starts_at) AS interview_end_at
      FROM ludy_hr.candidate c
      LEFT JOIN ludy_hr.job_opening o
        ON o.org_id = c.org_id AND o.id = c.opening_id
      LEFT JOIN ludy_kernel.calendar_event e
        ON e.org_id = c.org_id AND e.id = c.interview_event_id AND e.status = 'active'
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.erased_at IS NULL
        AND c.stage IN ('applied', 'screening', 'interview', 'offer')
        AND COALESCE(c.interview_ends_at, c.interview_starts_at) IS NOT NULL
        AND COALESCE(c.interview_ends_at, c.interview_starts_at) < ${overdueCutoffIso}::timestamptz
        AND (c.interview_event_id IS NULL OR e.id IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_hr.interview_scorecard sc
          WHERE sc.org_id = c.org_id AND sc.candidate_id = c.id
        )
        AND ${leScopeCandSql}
        ${leFilterSql}
        ${openingFilterSql}
      ORDER BY COALESCE(c.interview_ends_at, c.interview_starts_at) ASC, c.id ASC
    `.execute(ctx.trx),
    // Check 3: accepted offer not yet hired OR sent offer expiring within <= 5 days in org timezone
    sql<{
      candidate_id: string;
      legal_entity_id: string;
      opening_id: string | null;
      department_id: string | null;
      has_accepted: boolean;
      earliest_sent_expiry: string | null;
    }>`
      SELECT
        c.id AS candidate_id,
        c.legal_entity_id,
        c.opening_id,
        o.department_id,
        pg_catalog.bool_or(jo.status = 'accepted') AS has_accepted,
        pg_catalog.min(jo.expires_on) FILTER (
          WHERE jo.status = 'sent'
            AND jo.expires_on IS NOT NULL
            AND jo.expires_on >= ${orgContext.localToday}::date
            AND jo.expires_on <= ${expiringCutoffIso}::date
        )::text AS earliest_sent_expiry
      FROM ludy_hr.candidate c
      JOIN ludy_hr.job_offer jo
        ON jo.org_id = c.org_id AND jo.candidate_id = c.id
      LEFT JOIN ludy_hr.job_opening o
        ON o.org_id = c.org_id AND o.id = c.opening_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.erased_at IS NULL
        AND c.stage != 'rejected'
        AND c.stage != 'hired'
        AND c.hired_employee_id IS NULL
        AND (
          jo.status = 'accepted'
          OR (
            jo.status = 'sent'
            AND jo.expires_on IS NOT NULL
            AND jo.expires_on >= ${orgContext.localToday}::date
            AND jo.expires_on <= ${expiringCutoffIso}::date
          )
        )
        AND ${leScopeCandSql}
        ${leFilterSql}
        ${openingFilterSql}
      GROUP BY c.id, c.legal_entity_id, c.opening_id, o.department_id
    `.execute(ctx.trx),
    // Check 4: hired active employee missing submitted/approved preboarding or active self-onboarding invite
    sql<{
      candidate_id: string;
      legal_entity_id: string;
      opening_id: string | null;
      department_id: string | null;
      hired_ref_at: Date | string;
    }>`
      SELECT
        c.id AS candidate_id,
        c.legal_entity_id,
        c.opening_id,
        o.department_id,
        COALESCE(c.hired_at, c.updated_at) AS hired_ref_at
      FROM ludy_hr.candidate c
      JOIN ludy_hr.payroll_employee he
        ON he.org_id = c.org_id AND he.id = c.hired_employee_id
      LEFT JOIN ludy_hr.job_opening o
        ON o.org_id = c.org_id AND o.id = c.opening_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.erased_at IS NULL
        AND c.stage = 'hired'
        AND c.hired_employee_id IS NOT NULL
        AND he.erased_at IS NULL
        AND he.status != 'ended'
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_hr.preboarding_invite pi
          WHERE pi.org_id = c.org_id
            AND (pi.candidate_id = c.id OR pi.employee_id = c.hired_employee_id)
            AND (
              pi.status IN ('submitted', 'approved')
              OR (
                pi.invite_kind = 'employee_self_onboarding'
                AND pi.status = 'pending'
                AND (pi.expires_at IS NULL OR pi.expires_at > ${nowIso}::timestamptz)
              )
            )
        )
        AND ${leScopeCandSql}
        ${leFilterSql}
        ${openingFilterSql}
      ORDER BY COALESCE(c.hired_at, c.updated_at) ASC, c.id ASC
    `.execute(ctx.trx),
  ]);

  const stageCounts = { applied: 0, screening: 0, interview: 0, offer: 0, hired: 0 };
  for (const row of stageCountRes.rows) {
    const count = Number(row.n ?? 0);
    if (row.stage === 'applied') stageCounts.applied = count;
    else if (row.stage === 'screening') stageCounts.screening = count;
    else if (row.stage === 'interview') stageCounts.interview = count;
    else if (row.stage === 'offer') stageCounts.offer = count;
    else if (row.stage === 'hired') stageCounts.hired = count;
  }
  const activeCandidatesCount =
    stageCounts.applied + stageCounts.screening + stageCounts.interview + stageCounts.offer;

  const scopeLegalEntitySet = new Set<string>();
  if (opts.legalEntityId !== undefined) scopeLegalEntitySet.add(opts.legalEntityId);
  for (const r of openOpeningsLeRows) scopeLegalEntitySet.add(r.legal_entity_id);
  for (const r of candLeRes.rows) scopeLegalEntitySet.add(r.legal_entity_id);

  const stalledRows: RawRecruitingPipelineSnapshot['stalledRows'] = [];
  for (const r of stalledRes.rows) {
    scopeLegalEntitySet.add(r.legal_entity_id);
    const dwellDays = computeDwellDays(isoInstant(r.entered_at), nowMs);
    if (dwellDays >= RECRUITING_STAGE_SLA_DAYS) {
      stalledRows.push({
        candidateId: r.candidate_id,
        openingId: r.opening_id,
        departmentId: r.department_id,
        stage: r.stage as 'screening' | 'interview',
        dwellDays,
      });
    }
  }

  const overdueScorecardRows: RawRecruitingPipelineSnapshot['overdueScorecardRows'] = [];
  for (const r of overdueRes.rows) {
    scopeLegalEntitySet.add(r.legal_entity_id);
    const endMs = Date.parse(isoInstant(r.interview_end_at));
    if (!Number.isFinite(endMs)) continue;
    overdueScorecardRows.push({
      candidateId: r.candidate_id,
      openingId: r.opening_id,
      departmentId: r.department_id,
      hoursOverdue: Math.max(
        RECRUITING_SCORECARD_OVERDUE_HOURS,
        Math.floor((nowMs - endMs) / HOUR_MS),
      ),
    });
  }

  const offerAlertRows: RawRecruitingPipelineSnapshot['offerAlertRows'] = [];
  for (const r of offerAlertRes.rows) {
    scopeLegalEntitySet.add(r.legal_entity_id);
    if (r.has_accepted) {
      offerAlertRows.push({
        candidateId: r.candidate_id,
        openingId: r.opening_id,
        departmentId: r.department_id,
        alertKind: 'accepted_not_hired',
        daysUntilExpiry: null,
      });
    } else if (r.earliest_sent_expiry && localTodayCal !== null) {
      const expCal = parseIsoCalendarDate(r.earliest_sent_expiry);
      if (expCal) {
        offerAlertRows.push({
          candidateId: r.candidate_id,
          openingId: r.opening_id,
          departmentId: r.department_id,
          alertKind: 'sent_expiring_soon',
          daysUntilExpiry: Math.max(0, diffCalendarDays(localTodayCal, expCal)),
        });
      }
    }
  }

  const missingOnboardingRows: RawRecruitingPipelineSnapshot['missingOnboardingRows'] = [];
  for (const r of missingOnboardingRes.rows) {
    scopeLegalEntitySet.add(r.legal_entity_id);
    missingOnboardingRows.push({
      candidateId: r.candidate_id,
      openingId: r.opening_id,
      departmentId: r.department_id,
      daysSinceHired: computeDwellDays(isoInstant(r.hired_ref_at), nowMs),
    });
  }

  if (opts.includeForbiddenTerms) {
    const flaggedIds = [
      ...new Set([
        ...stalledRows.map((r) => r.candidateId),
        ...overdueScorecardRows.map((r) => r.candidateId),
        ...offerAlertRows.map((r) => r.candidateId),
        ...missingOnboardingRows.map((r) => r.candidateId),
      ]),
    ].slice(0, RECRUITING_FORBIDDEN_SAMPLE_LIMIT);

    let openingsForbiddenQuery = ctx.trx
      .selectFrom('ludy_hr.job_opening as o')
      .select(['o.id', 'o.legal_entity_id', 'o.title', 'o.department_id', 'o.department_name', 'o.work_location'])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.status', '=', 'open')
      .where(legalEntityScopeSql('o.legal_entity_id'));
    if (opts.legalEntityId !== undefined) {
      openingsForbiddenQuery = openingsForbiddenQuery.where(
        'o.legal_entity_id',
        '=',
        opts.legalEntityId,
      );
    }
    if (opts.openingId !== undefined) {
      openingsForbiddenQuery = openingsForbiddenQuery.where('o.id', '=', opts.openingId);
    }

    const [tenantRow, openingInfoRows, flaggedCandRows, flaggedOfferRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      openingsForbiddenQuery.limit(RECRUITING_FORBIDDEN_SAMPLE_LIMIT).execute(),
      flaggedIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.candidate as c')
            .leftJoin('ludy_hr.job_opening as o', (join) =>
              join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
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
              'c.notes',
              'c.expected_wage',
              'c.agreed_wage',
              'c.hired_employee_id',
            ])
            .where('c.org_id', '=', ctx.orgId)
            .where('c.id', 'in', flaggedIds)
            .execute()
        : Promise.resolve([]),
      flaggedIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.job_offer')
            .select(['id', 'offer_number', 'job_title', 'offered_base_wage', 'probation_wage'])
            .where('org_id', '=', ctx.orgId)
            .where('candidate_id', 'in', flaggedIds)
            .where('status', 'in', ['accepted', 'sent'])
            .execute()
        : Promise.resolve([]),
    ]);

    addForbiddenTerm(forbidden, tenantRow?.name);
    for (const o of openingInfoRows) {
      forbidden.add(o.id);
      forbidden.add(o.legal_entity_id);
      if (o.department_id) forbidden.add(o.department_id);
      addForbiddenTerm(forbidden, o.title);
      addForbiddenTerm(forbidden, o.department_name);
      addForbiddenTerm(forbidden, o.work_location);
    }
    for (const c of flaggedCandRows) {
      forbidden.add(c.id);
      forbidden.add(c.legal_entity_id);
      if (c.opening_id) forbidden.add(c.opening_id);
      if (c.opening_department_id) forbidden.add(c.opening_department_id);
      if (c.hired_employee_id) forbidden.add(c.hired_employee_id);
      addForbiddenTerm(forbidden, c.display_name);
      addForbiddenTerm(forbidden, c.email);
      addForbiddenTerm(forbidden, c.phone);
      addForbiddenTerm(forbidden, c.notes);
      addForbiddenTerm(forbidden, c.opening_title);
      addForbiddenTerm(forbidden, c.opening_department_name);
      addForbiddenTerm(forbidden, formatDecimalWageNullable(c.expected_wage));
      addForbiddenTerm(forbidden, formatDecimalWageNullable(c.agreed_wage));
    }
    for (const o of flaggedOfferRows) {
      forbidden.add(o.id);
      addForbiddenTerm(forbidden, o.offer_number);
      addForbiddenTerm(forbidden, o.job_title);
      addForbiddenTerm(forbidden, formatDecimalWage(o.offered_base_wage));
      addForbiddenTerm(forbidden, formatDecimalWageNullable(o.probation_wage));
    }
  }

  return {
    orgContext,
    openOpeningsCount: Number(openOpeningsCountRow?.n ?? 0),
    activeCandidatesCount,
    stageCounts,
    scopeLegalEntityIds: [...scopeLegalEntitySet].sort().slice(0, 200),
    stalledRows,
    overdueScorecardRows,
    offerAlertRows,
    missingOnboardingRows,
    forbiddenTerms: [...forbidden],
  };
}

export const recruitingPipelineAiStatus = defineQuery({
  name: 'hr.recruiting.pipeline.ai_status',
  input: zHrRecruitingPipelineAiStatusCheckInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (
    ctx,
    input: HrRecruitingPipelineAiStatusCheckInput,
  ): Promise<{ aiStopped: boolean; aiBudgetSpent: boolean }> => {
    userOf(ctx.actor);
    const parsed = zHrRecruitingPipelineAiStatusCheckInput.parse(input);
    await assertRecruitingScopeRetained(ctx, {
      legalEntityId: parsed.legalEntityId,
      openingId: parsed.openingId,
      requiredLegalEntityIds: parsed.requiredLegalEntityIds,
    });
    const meta = await readHrSelfAiMeta(ctx, false);
    return {
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const recruitingPipelineBriefRead = defineQuery({
  name: 'hr.recruiting.pipeline.brief_read',
  input: zHrRecruitingPipelineBriefInput,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.openingId
      ? { type: 'hr.job_opening', id: input.openingId }
      : input.legalEntityId
        ? { type: 'kernel.legal_entity', id: input.legalEntityId }
        : null,
  handler: async (
    ctx,
    input: HrRecruitingPipelineBriefInput,
  ): Promise<HrRecruitingPipelineBriefSourceData> => {
    userOf(ctx.actor);
    const parsed = zHrRecruitingPipelineBriefInput.parse(input);
    await assertRecruitingScopeRetained(ctx, {
      legalEntityId: parsed.legalEntityId,
      openingId: parsed.openingId,
    });

    const now = new Date();
    const [snapshot, aiMeta] = await Promise.all([
      loadRecruitingPipelineSnapshot(
        ctx,
        {
          legalEntityId: parsed.legalEntityId,
          openingId: parsed.openingId,
          includeForbiddenTerms: true,
        },
        now,
      ),
      readHrSelfAiMeta(ctx, false),
    ]);

    const candIds = new Set<string>();
    const openingIds = new Set<string>();
    const deptIds = new Set<string>();
    const collect = (row: { candidateId: string; openingId: string | null; departmentId: string | null }) => {
      candIds.add(row.candidateId);
      if (row.openingId) openingIds.add(row.openingId);
      if (row.departmentId) deptIds.add(row.departmentId);
    };
    snapshot.stalledRows.forEach(collect);
    snapshot.overdueScorecardRows.forEach(collect);
    snapshot.offerAlertRows.forEach(collect);
    snapshot.missingOnboardingRows.forEach(collect);

    const candAliasById = new Map<string, string>();
    const openingAliasById = new Map<string, string>();
    const deptAliasById = new Map<string, string>();
    [...candIds].sort((a, b) => a.localeCompare(b)).forEach((id, i) => candAliasById.set(id, `C${i + 1}`));
    [...openingIds].sort((a, b) => a.localeCompare(b)).forEach((id, i) => openingAliasById.set(id, `O${i + 1}`));
    [...deptIds].sort((a, b) => a.localeCompare(b)).forEach((id, i) => deptAliasById.set(id, `D${i + 1}`));

    const sortedStalled = [...snapshot.stalledRows].sort(
      (a, b) => b.dwellDays - a.dwellDays || a.candidateId.localeCompare(b.candidateId),
    );
    const sortedOverdue = [...snapshot.overdueScorecardRows].sort(
      (a, b) => b.hoursOverdue - a.hoursOverdue || a.candidateId.localeCompare(b.candidateId),
    );
    const sortedOffers = [...snapshot.offerAlertRows].sort((a, b) => {
      const pa = a.alertKind === 'accepted_not_hired' ? 0 : 1;
      const pb = b.alertKind === 'accepted_not_hired' ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const da = a.daysUntilExpiry ?? 999;
      const db = b.daysUntilExpiry ?? 999;
      return da - db || a.candidateId.localeCompare(b.candidateId);
    });
    const sortedMissing = [...snapshot.missingOnboardingRows].sort(
      (a, b) => b.daysSinceHired - a.daysSinceHired || a.candidateId.localeCompare(b.candidateId),
    );

    const offerAcceptedNotHired = snapshot.offerAlertRows.filter(
      (r) => r.alertKind === 'accepted_not_hired',
    ).length;
    const offerSentExpiringSoon = snapshot.offerAlertRows.filter(
      (r) => r.alertKind === 'sent_expiring_soon',
    ).length;

    return {
      orgContext: snapshot.orgContext,
      openingId: parsed.openingId ?? null,
      legalEntityId: parsed.legalEntityId ?? null,
      scopeLegalEntityIds: snapshot.scopeLegalEntityIds,
      lang: parsed.lang,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      source: {
        localizationPack: snapshot.orgContext.localizationPack,
        isGlobalPack: snapshot.orgContext.isGlobalPack,
        asOfDate: snapshot.orgContext.localToday,
        scopedToOpening: parsed.openingId !== undefined,
        openOpeningsCount: snapshot.openOpeningsCount,
        activeCandidatesCount: snapshot.activeCandidatesCount,
        stageCounts: snapshot.stageCounts,
        stalledCandidates: sortedStalled.slice(0, RECRUITING_BRIEF_MAX_ROWS).map((r) => ({
          candidateAlias: candAliasById.get(r.candidateId)!,
          openingAlias: r.openingId ? (openingAliasById.get(r.openingId) ?? null) : null,
          departmentAlias: r.departmentId ? (deptAliasById.get(r.departmentId) ?? null) : null,
          stage: r.stage,
          dwellDays: r.dwellDays,
        })),
        overdueScorecards: sortedOverdue.slice(0, RECRUITING_BRIEF_MAX_ROWS).map((r) => ({
          candidateAlias: candAliasById.get(r.candidateId)!,
          openingAlias: r.openingId ? (openingAliasById.get(r.openingId) ?? null) : null,
          departmentAlias: r.departmentId ? (deptAliasById.get(r.departmentId) ?? null) : null,
          hoursOverdue: r.hoursOverdue,
        })),
        offerAlerts: sortedOffers.slice(0, RECRUITING_BRIEF_MAX_ROWS).map((r) => ({
          candidateAlias: candAliasById.get(r.candidateId)!,
          openingAlias: r.openingId ? (openingAliasById.get(r.openingId) ?? null) : null,
          departmentAlias: r.departmentId ? (deptAliasById.get(r.departmentId) ?? null) : null,
          alertKind: r.alertKind,
          daysUntilExpiry: r.daysUntilExpiry,
        })),
        missingOnboardings: sortedMissing.slice(0, RECRUITING_BRIEF_MAX_ROWS).map((r) => ({
          candidateAlias: candAliasById.get(r.candidateId)!,
          openingAlias: r.openingId ? (openingAliasById.get(r.openingId) ?? null) : null,
          departmentAlias: r.departmentId ? (deptAliasById.get(r.departmentId) ?? null) : null,
          daysSinceHired: r.daysSinceHired,
        })),
        totalCounts: {
          slaBottleneck: snapshot.stalledRows.length,
          scorecardOverdue: snapshot.overdueScorecardRows.length,
          offerAcceptedNotHired,
          offerSentExpiringSoon,
          offerAlertTotal: snapshot.offerAlertRows.length,
          hiredMissingOnboarding: snapshot.missingOnboardingRows.length,
        },
      },
      forbiddenTerms: snapshot.forbiddenTerms,
    };
  },
});

export const recruitingPipelineBriefAudit = defineCommand({
  name: 'hr.recruiting.pipeline.brief_audit',
  input: zHrRecruitingPipelineBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  target: (input) =>
    input.openingId
      ? { type: 'hr.job_opening', id: input.openingId }
      : input.legalEntityId
        ? { type: 'kernel.legal_entity', id: input.legalEntityId }
        : null,
  handler: async (
    ctx,
    input: HrRecruitingPipelineBriefAuditInput,
  ): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrRecruitingPipelineBriefAuditInput.parse(input);
    await assertRecruitingScopeRetained(ctx, {
      legalEntityId: parsed.legalEntityId,
      openingId: parsed.openingId,
      requiredLegalEntityIds: parsed.requiredLegalEntityIds,
    });
    // Zero-PII audit event: optional scope IDs, language, AI mode, and aggregate check counts only.
    ctx.audit({
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.openingId !== undefined ? { openingId: parsed.openingId } : {}),
      lang: parsed.lang,
      aiOk: parsed.aiOk,
      aiMode: parsed.aiMode,
      checkCount: parsed.checkCount,
      flaggedCheckCount: parsed.flaggedCheckCount,
      blockingCheckCount: parsed.blockingCheckCount,
    });
    return { ok: true };
  },
});

/**
 * Stage 46 S46-2 (#13064) content-free Vy Today watch signals for recruiting pipeline bottlenecks
 * and offer-ready / missing-onboarding hires. Strictly `owner`/`admin` only (called exclusively
 * from `hrTodayItemsForManager`, NEVER `hrTodayItemsForL1Manager`). Returns integer counts and a
 * severity boolean ONLY (zero candidate names, emails, phones, salaries, or job titles).
 */
export async function loadRecruitingPipelineTodayWatchSignals(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date,
): Promise<RecruitingPipelineTodayWatchSignals> {
  const snapshot = await loadRecruitingPipelineSnapshot(
    ctx,
    { includeForbiddenTerms: false },
    now,
  );
  const bottleneckCandidateIds = new Set<string>([
    ...snapshot.stalledRows.map((r) => r.candidateId),
    ...snapshot.overdueScorecardRows.map((r) => r.candidateId),
  ]);
  const offerReadyCandidateIds = new Set<string>([
    ...snapshot.offerAlertRows.map((r) => r.candidateId),
    ...snapshot.missingOnboardingRows.map((r) => r.candidateId),
  ]);
  const offerReadyHasBlocker =
    snapshot.offerAlertRows.some(
      (r) =>
        r.alertKind === 'accepted_not_hired' ||
        (r.daysUntilExpiry !== null && r.daysUntilExpiry <= 2),
    ) || snapshot.missingOnboardingRows.length > 0;

  return {
    slaBottleneckCount: bottleneckCandidateIds.size,
    offerReadyToHireCount: offerReadyCandidateIds.size,
    offerReadyHasBlocker,
  };
}

export interface RecruitingPipelineAggregateCounts {
  openRolesCount: number;
  activeCandidatesCount: number;
  stageCounts: {
    applied: number;
    screening: number;
    interview: number;
    offer: number;
    hired: number;
  };
  slaOverdueStagesCount: number;
  slaOverdueScreeningCount: number;
  slaOverdueInterviewCount: number;
  overdueScorecardsCount: number;
  expiringOffersCount: number;
  acceptedNotHiredOffersCount: number;
  missingOnboardingCount: number;
  bottleneckCandidatesCount: number;
}

/**
 * PDPL-safe aggregate-only recruiting pipeline snapshot for Vy -> HR dispatch (#14300).
 * Reuses `loadRecruitingPipelineSnapshot` with `includeForbiddenTerms: false` so zero candidate
 * names, emails, phones, notes, wages, opening titles, or UUIDs leave this helper.
 */
export async function computeRecruitingPipelineAggregateCounts(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  opts: { legalEntityId?: string | undefined; openingId?: string | undefined },
  now: Date,
): Promise<RecruitingPipelineAggregateCounts> {
  const snapshot = await loadRecruitingPipelineSnapshot(
    ctx,
    {
      ...(opts.legalEntityId !== undefined ? { legalEntityId: opts.legalEntityId } : {}),
      ...(opts.openingId !== undefined ? { openingId: opts.openingId } : {}),
      includeForbiddenTerms: false,
    },
    now,
  );
  const slaOverdueScreeningCount = snapshot.stalledRows.filter((r) => r.stage === 'screening').length;
  const slaOverdueInterviewCount = snapshot.stalledRows.filter((r) => r.stage === 'interview').length;
  const expiringOffers = snapshot.offerAlertRows.filter((r) => r.alertKind === 'sent_expiring_soon');
  const acceptedNotHiredOffersCount = snapshot.offerAlertRows.filter(
    (r) => r.alertKind === 'accepted_not_hired',
  ).length;
  const bottleneckCandidateIds = new Set<string>([
    ...snapshot.stalledRows.map((r) => r.candidateId),
    ...snapshot.overdueScorecardRows.map((r) => r.candidateId),
    ...expiringOffers.map((r) => r.candidateId),
  ]);

  return {
    openRolesCount: snapshot.openOpeningsCount,
    activeCandidatesCount: snapshot.activeCandidatesCount,
    stageCounts: { ...snapshot.stageCounts },
    slaOverdueStagesCount: snapshot.stalledRows.length,
    slaOverdueScreeningCount,
    slaOverdueInterviewCount,
    overdueScorecardsCount: snapshot.overdueScorecardRows.length,
    expiringOffersCount: expiringOffers.length,
    acceptedNotHiredOffersCount,
    missingOnboardingCount: snapshot.missingOnboardingRows.length,
    bottleneckCandidatesCount: bottleneckCandidateIds.size,
  };
}

export const hrRecruitingPipelineQueries = [
  recruitingPipelineBoard,
  recruitingCandidateDetail360,
  recruitingPipelineAiStatus,
  recruitingPipelineBriefRead,
];

export const hrRecruitingPipelineCommands = [recruitingPipelineBriefAudit];
