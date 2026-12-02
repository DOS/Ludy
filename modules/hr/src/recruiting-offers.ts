// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7F (#5383):
// - Candidate CV metadata query for HR download (`hr.recruiting.candidate.cv_meta`) + erase blob check
// - Standardized 3-to-5-criterion interview scorecards (`ludy_hr.interview_scorecard`) + C1 aggregate snapshot
// - Offer Letter records (`ludy_hr.job_offer`) with human approval gate & PDF rendering (`renderJobOfferPdf`)
// - RBAC authorization & audit hooks for Ly JD drafting (`hr.job_description_draft`) and C1 scorecard summary (`hr.scorecard_summary`).
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  auditValue,
  tableWrite,
  zHrCandidateRef,
  zHrJdDraftAsk,
  zHrJdDraftAudit,
  zHrJobOfferApprove,
  zHrJobOfferCreate,
  zHrJobOfferList,
  zHrJobOfferMarkStatus,
  zHrJobOfferPdfAsk,
  zHrJobOfferUpdate,
  zHrScorecardCriterion,
  zHrScorecardCreate,
  zHrScorecardList,
  zHrScorecardSummaryAsk,
  zHrScorecardSummaryAudit,
  zHrScorecardUpdate,
  type HrCandidateStage,
  type HrContractType,
  type HrCvMimeType,
  type HrJobOfferPdfResult,
  type HrJobOfferStatus,
  type HrJobOfferView,
  type HrJobOfferWritten,
  type HrScorecardConsensusSignal,
  type HrScorecardCriterion,
  type HrScorecardCriterionAggregate,
  type HrScorecardRecommendation,
  type HrScorecardView,
  type HrScorecardWritten,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeNoEmDash as sanitizeBaseNoEmDash } from './contract-pdf.ts';
import { MANAGERS, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { computeOfferTotalCompensation, jobOfferPdfFilename, renderJobOfferPdf } from './offer-pdf.ts';
import { isoDate } from './payroll-dates.ts';
import {
  CANDIDATE_STAGE_TRANSITION_WRITE,
  candidateErased,
  candidateNotFound,
  loadInterviewerNames,
  lockCandidate,
  openingNotFound,
  recordCandidateStageTransition,
  resolveInterviewerUserId,
} from './recruiting.ts';

const sanitizeNoEmDash = (value: string): string =>
  sanitizeBaseNoEmDash(value).replace(/[\u2013\u2014]/gu, '-');

const isoInstant = (v: Date | string): string => (typeof v === 'string' ? v : v.toISOString());
const isoInstantNullable = (v: Date | string | null): string | null => (v === null ? null : isoInstant(v));
const isoDateNullable = (v: Date | string | null): string | null =>
  v === null ? null : typeof v === 'string' ? v.slice(0, 10) : v.toISOString().slice(0, 10);

const formatDecimalWage = (raw: string): string => {
  const parsed = money(raw);
  return parsed.isInteger() ? parsed.toFixed(0) : parsed.toFixed(2);
};

const formatDecimalWageNullable = (raw: string | null): string | null =>
  raw === null ? null : formatDecimalWage(raw);

const parseNonNegativeWage = (raw: string, msgVi: string): string => {
  const parsed = money(raw);
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new DomainError('HR_OFFER_INVALID_WAGE', 422, msgVi);
  }
  return parsed.toFixed(2);
};

const JOB_OFFER = hrManifest.tables.ludy_hr.job_offer;

const SCORECARD_INSERT_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'candidate_id',
  'interviewer_user_id',
  'criteria',
  'recommendation',
  'notes',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const SCORECARD_UPDATE_COLUMNS = [
  'criteria',
  'recommendation',
  'notes',
  'updated_at',
] as const;

const OFFER_INSERT_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'candidate_id',
  'opening_id',
  'offer_number',
  'job_title',
  'department_name',
  'contract_type',
  'offered_base_wage',
  'probation_wage',
  'allowances_wage',
  'probation_months',
  'start_on',
  'expires_on',
  'notes',
  'status',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const OFFER_UPDATE_COLUMNS = [
  'offer_number',
  'job_title',
  'department_name',
  'contract_type',
  'offered_base_wage',
  'probation_wage',
  'allowances_wage',
  'probation_months',
  'start_on',
  'expires_on',
  'notes',
  'updated_at',
] as const;

const scorecardNotFound = () =>
  new DomainError('HR_SCORECARD_NOT_FOUND', 404, 'Không tìm thấy phiếu đánh giá phỏng vấn này');
const offerNotFound = () =>
  new DomainError('HR_OFFER_NOT_FOUND', 404, 'Không tìm thấy thư mời nhận việc này');
const candidateAlreadyHired = () =>
  new DomainError('HR_CANDIDATE_ALREADY_HIRED', 409, 'Ứng viên này đã được nhận việc rồi');

function parseCriteriaArray(raw: unknown): HrScorecardCriterion[] {
  if (!Array.isArray(raw)) return [];
  const out: HrScorecardCriterion[] = [];
  for (const item of raw) {
    const parsed = zHrScorecardCriterion.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function computeCriteriaAverage(criteria: readonly HrScorecardCriterion[]): string | null {
  if (criteria.length === 0) return null;
  let sum = new Decimal(0);
  for (const c of criteria) {
    sum = sum.plus(c.score);
  }
  return sum.dividedBy(criteria.length).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function aggregateScorecardsDeterministically(
  scorecards: ReadonlyArray<{
    criteria: readonly HrScorecardCriterion[];
    recommendation: HrScorecardRecommendation;
  }>,
): {
  scorecardCount: number;
  overallAverageScore: string | null;
  consensusSignal: HrScorecardConsensusSignal;
  recommendationCounts: {
    strong_yes: number;
    yes: number;
    neutral: number;
    no: number;
  };
  criterionAverages: HrScorecardCriterionAggregate[];
} {
  const recommendationCounts = {
    strong_yes: 0,
    yes: 0,
    neutral: 0,
    no: 0,
  };
  if (scorecards.length === 0) {
    return {
      scorecardCount: 0,
      overallAverageScore: null,
      consensusSignal: 'no_scorecards',
      recommendationCounts,
      criterionAverages: [],
    };
  }

  const byCriterion = new Map<
    string,
    { key: string; label: string; sum: DecimalValue; min: number; max: number; count: number }
  >();
  let totalScoreSum = new Decimal(0);
  let totalScoreCount = 0;

  for (const sc of scorecards) {
    recommendationCounts[sc.recommendation] += 1;
    for (const c of sc.criteria) {
      const k = c.key.trim().toLowerCase();
      const cur = byCriterion.get(k);
      if (!cur) {
        byCriterion.set(k, {
          key: c.key.trim(),
          label: c.label.trim(),
          sum: new Decimal(c.score),
          min: c.score,
          max: c.score,
          count: 1,
        });
      } else {
        cur.sum = cur.sum.plus(c.score);
        cur.min = Math.min(cur.min, c.score);
        cur.max = Math.max(cur.max, c.score);
        cur.count += 1;
      }
      totalScoreSum = totalScoreSum.plus(c.score);
      totalScoreCount += 1;
    }
  }

  const criterionAverages: HrScorecardCriterionAggregate[] = [...byCriterion.values()].map((item) => ({
    key: item.key,
    label: item.label,
    averageScore: item.sum.dividedBy(item.count).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    minScore: item.min,
    maxScore: item.max,
    count: item.count,
  }));

  const overallAverageScore =
    totalScoreCount > 0
      ? totalScoreSum.dividedBy(totalScoreCount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
      : null;

  const positive = recommendationCounts.strong_yes + recommendationCounts.yes;
  const cautious = recommendationCounts.neutral + recommendationCounts.no;
  let consensusSignal: HrScorecardConsensusSignal;
  if (positive > 0 && cautious === 0) {
    consensusSignal = 'aligned_positive';
  } else if (cautious > 0 && positive === 0) {
    consensusSignal = 'aligned_cautious';
  } else {
    consensusSignal = 'mixed';
  }

  return {
    scorecardCount: scorecards.length,
    overallAverageScore,
    consensusSignal,
    recommendationCounts,
    criterionAverages,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Candidate CV Download & Orphan Cleanup Helpers
// ---------------------------------------------------------------------------------------------------------------------

export interface HrCandidateCvMeta {
  candidateId: string;
  filename: string;
  mimeType: HrCvMimeType;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  storageGeneration: string | null;
}

export const candidateCvMetaQuery = defineQuery({
  name: 'hr.recruiting.candidate.cv_meta',
  input: zHrCandidateRef,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<HrCandidateCvMeta> => {
    const row = await ctx.trx
      .selectFrom('ludy_hr.candidate')
      .select([
        'id',
        'erased_at',
        'cv_filename',
        'cv_mime_type',
        'cv_size_bytes',
        'cv_sha256',
        'cv_storage_key',
        'cv_storage_generation',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst();
    if (!row) throw candidateNotFound();
    if (row.erased_at !== null) throw candidateErased();
    if (
      !row.cv_storage_key ||
      !row.cv_sha256 ||
      !row.cv_mime_type ||
      !row.cv_size_bytes ||
      !row.cv_filename
    ) {
      throw new DomainError('HR_CANDIDATE_CV_NOT_FOUND', 404, 'Ứng viên này chưa có tệp CV đính kèm');
    }
    return {
      candidateId: row.id,
      filename: row.cv_filename,
      mimeType: row.cv_mime_type,
      sizeBytes: row.cv_size_bytes,
      sha256: row.cv_sha256,
      storageKey: row.cv_storage_key,
      storageGeneration: row.cv_storage_generation,
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. Standardized 3-to-5-Criterion Interview Scorecards
// ---------------------------------------------------------------------------------------------------------------------

async function assertCandidateExists(ctx: Pick<QueryContext, 'trx' | 'orgId'>, candidateId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_hr.candidate')
    .select(['id', 'legal_entity_id', 'opening_id', 'display_name', 'email', 'phone', 'stage', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', candidateId)
    .executeTakeFirst();
  if (!row) throw candidateNotFound();
  return row;
}

export const scorecardList = defineQuery({
  name: 'hr.recruiting.scorecard.list',
  input: zHrScorecardList,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<HrScorecardView[]> => {
    const candidate = await assertCandidateExists(ctx, input.candidateId);
    const erased = candidate.erased_at !== null;
    const rows = await ctx.trx
      .selectFrom('ludy_hr.interview_scorecard')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', input.candidateId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(100)
      .execute();

    const interviewerNames = await loadInterviewerNames(
      ctx,
      rows.map((r) => r.interviewer_user_id),
    );

    return rows.map((r) => {
      const criteria = parseCriteriaArray(r.criteria);
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        candidateId: r.candidate_id,
        interviewerUserId: r.interviewer_user_id,
        interviewerName: r.interviewer_user_id ? (interviewerNames.get(r.interviewer_user_id) ?? null) : null,
        criteria,
        averageScore: computeCriteriaAverage(criteria),
        recommendation: r.recommendation,
        notes: erased ? null : r.notes,
        createdBy: r.created_by,
        createdAt: isoInstant(r.created_at),
        updatedAt: isoInstant(r.updated_at),
      };
    });
  },
});

export const scorecardCreate = defineCommand({
  name: 'hr.recruiting.scorecard.create',
  input: zHrScorecardCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'interview_scorecard', SCORECARD_INSERT_COLUMNS)],
  handler: async (ctx, input): Promise<HrScorecardWritten> => {
    const actorUserId = userOf(ctx.actor);
    const candidate = await lockCandidate(ctx, input.candidateId);
    if (candidate.erased_at !== null) throw candidateErased();

    const interviewerUserId = await resolveInterviewerUserId(ctx, input.interviewerUserId);
    const cleanCriteria: HrScorecardCriterion[] = input.criteria.map((c) => ({
      key: c.key.trim().toLowerCase(),
      label: sanitizeNoEmDash(c.label.trim()),
      score: c.score,
    }));
    const cleanNotes = input.notes ? sanitizeNoEmDash(input.notes.trim()) || null : null;
    const scorecardId = randomUUID();

    await ctx.trx
      .insertInto('ludy_hr.interview_scorecard')
      .values({
        org_id: ctx.orgId,
        id: scorecardId,
        legal_entity_id: candidate.legal_entity_id,
        candidate_id: candidate.id,
        interviewer_user_id: interviewerUserId,
        criteria: JSON.stringify(cleanCriteria),
        recommendation: input.recommendation,
        notes: cleanNotes,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      scorecardId,
      candidateId: candidate.id,
      legalEntityId: candidate.legal_entity_id,
      interviewerUserId,
      criteriaCount: cleanCriteria.length,
      recommendation: input.recommendation,
      hasInterviewerNotes: cleanNotes !== null,
    });

    return {
      scorecardId,
      candidateId: candidate.id,
      recommendation: input.recommendation,
    };
  },
});

export const scorecardUpdate = defineCommand({
  name: 'hr.recruiting.scorecard.update',
  input: zHrScorecardUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.interview_scorecard', id: input.scorecardId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'interview_scorecard', SCORECARD_UPDATE_COLUMNS)],
  handler: async (ctx, input): Promise<HrScorecardWritten> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.interview_scorecard')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.scorecardId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw scorecardNotFound();

    const candidate = await lockCandidate(ctx, existing.candidate_id);
    if (candidate.erased_at !== null) throw candidateErased();

    const set: Partial<{
      criteria: string;
      recommendation: HrScorecardRecommendation;
      notes: string | null;
      updated_at: Date;
    }> = {};
    const changed: string[] = [];

    if (input.criteria !== undefined) {
      const cleanCriteria = input.criteria.map((c) => ({
        key: c.key.trim().toLowerCase(),
        label: sanitizeNoEmDash(c.label.trim()),
        score: c.score,
      }));
      set.criteria = JSON.stringify(cleanCriteria);
      changed.push('criteria');
    }
    if (input.recommendation !== undefined) {
      set.recommendation = input.recommendation;
      changed.push('recommendation');
    }
    if (input.notes !== undefined) {
      set.notes = input.notes ? sanitizeNoEmDash(input.notes.trim()) || null : null;
      changed.push('notes');
    }

    const nextRecommendation = input.recommendation ?? existing.recommendation;
    if (changed.length > 0) {
      set.updated_at = ctx.now;
      await ctx.trx
        .updateTable('ludy_hr.interview_scorecard')
        .set(set)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }

    ctx.audit({
      scorecardId: existing.id,
      candidateId: existing.candidate_id,
      legalEntityId: existing.legal_entity_id,
      recommendation: nextRecommendation,
      changed,
    });

    return {
      scorecardId: existing.id,
      candidateId: existing.candidate_id,
      recommendation: nextRecommendation,
    };
  },
});

export interface HrScorecardSummarySnapshot {
  candidateId: string;
  openingTitle: string;
  departmentName: string | null;
  stage: HrCandidateStage;
  aiStopped: boolean;
  scorecardCount: number;
  overallAverageScore: string | null;
  consensusSignal: HrScorecardConsensusSignal;
  recommendationCounts: {
    strong_yes: number;
    yes: number;
    neutral: number;
    no: number;
  };
  criterionAverages: HrScorecardCriterionAggregate[];
  scorecards: Array<{
    criteria: HrScorecardCriterion[];
    recommendation: HrScorecardRecommendation;
    notes: string | null;
  }>;
  notes: string[];
  forbidden: string[];
}

async function isHrAiStopped(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<boolean> {
  const { rows } = await sql<{ ai_stopped: boolean }>`
    SELECT
      (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
           WHERE k.org_id = ${ctx.orgId}::uuid
             AND k.released_at IS NULL
             AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
        )
      ) AS ai_stopped
  `.execute(ctx.trx);
  return rows[0]?.ai_stopped === true;
}

export const scorecardSummaryRead = defineQuery({
  name: 'hr.recruiting.scorecard.summary_read',
  input: zHrScorecardSummaryAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  auditDetail: (input) => ({ lang: input.lang, include_notes: input.includeNotes ? 'true' : 'false' }),
  handler: async (ctx, input): Promise<HrScorecardSummarySnapshot> => {
    const candidate = await ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) =>
        join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
      )
      .select([
        'c.id',
        'c.display_name',
        'c.email',
        'c.phone',
        'c.stage',
        'c.erased_at',
        'o.title as opening_title',
        'o.department_name as opening_department_name',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.candidateId)
      .executeTakeFirst();
    if (!candidate) throw candidateNotFound();
    if (candidate.erased_at !== null) throw candidateErased();

    const rows = await ctx.trx
      .selectFrom('ludy_hr.interview_scorecard')
      .select(['id', 'interviewer_user_id', 'criteria', 'recommendation', 'notes'])
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', candidate.id)
      .orderBy('created_at', 'asc')
      .limit(50)
      .execute();

    const interviewerIds = rows
      .map((r) => r.interviewer_user_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const uniqueInterviewerIds = [...new Set(interviewerIds)];

    const forbiddenSet = new Set<string>();
    const addForbidden = (v: string | null | undefined) => {
      const trimmed = v?.trim();
      if (trimmed && trimmed.length >= 2) forbiddenSet.add(trimmed);
    };
    addForbidden(candidate.display_name);
    const nameParts = candidate.display_name.trim().split(/\s+/).filter(Boolean);
    if (nameParts.length >= 3) {
      const given = nameParts.slice(1).join(' ');
      if (given.length >= 4) forbiddenSet.add(given);
    }
    addForbidden(candidate.email);
    addForbidden(candidate.phone);
    if (candidate.email) {
      const localPart = candidate.email.split('@')[0]?.trim();
      if (localPart && localPart.length >= 3) forbiddenSet.add(localPart);
    }
    if (uniqueInterviewerIds.length > 0) {
      const { rows: profs } = await sql<{ email: string; display_name: string | null }>`
        SELECT email, display_name FROM ludy_kernel.member_profiles(${uniqueInterviewerIds}::uuid[])
      `.execute(ctx.trx);
      for (const p of profs) {
        addForbidden(p.display_name);
        addForbidden(p.email);
      }
    }

    const includeNotes = input.includeNotes === true;
    const parsedScorecards = rows.map((r) => ({
      criteria: parseCriteriaArray(r.criteria),
      recommendation: r.recommendation,
      notes: includeNotes ? (r.notes?.trim() || null) : null,
    }));
    const agg = aggregateScorecardsDeterministically(parsedScorecards);
    const notes = includeNotes
      ? rows
          .map((r) => r.notes?.trim() ?? '')
          .filter((n) => n.length > 0)
      : [];

    const aiStopped = await isHrAiStopped(ctx);

    return {
      candidateId: candidate.id,
      openingTitle: candidate.opening_title ?? (input.lang === 'vi' ? 'Tuyển dụng nhân sự' : 'Open role'),
      departmentName: candidate.opening_department_name ?? null,
      stage: candidate.stage,
      aiStopped,
      scorecardCount: agg.scorecardCount,
      overallAverageScore: agg.overallAverageScore,
      consensusSignal: agg.consensusSignal,
      recommendationCounts: agg.recommendationCounts,
      criterionAverages: agg.criterionAverages,
      scorecards: parsedScorecards,
      notes,
      forbidden: [...forbiddenSet],
    };
  },
});

export const scorecardSummaryAudit = defineCommand({
  name: 'hr.recruiting.scorecard.summary_audit',
  input: zHrScorecardSummaryAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      candidateId: input.candidateId,
      scorecardCount: input.scorecardCount,
      include_notes: Boolean(input.includeNotes),
      aiReason: input.aiReason,
    });
    return { ok: true };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Offer Letter Records & PDF (`ludy_hr.job_offer`)
// ---------------------------------------------------------------------------------------------------------------------

function defaultOfferNumber(startOn: string, id: string): string {
  const ym = startOn.slice(0, 7).replace('-', '');
  const shortId = id.replace(/-/g, '').slice(0, 6).toUpperCase();
  return `TM-${ym}-${shortId}`;
}

function mapOfferView(
  row: {
    id: string;
    legal_entity_id: string;
    candidate_id: string;
    opening_id: string | null;
    offer_number: string;
    job_title: string;
    department_name: string | null;
    contract_type: string;
    offered_base_wage: string;
    probation_wage: string | null;
    allowances_wage: string;
    probation_months: number | null;
    start_on: Date | string;
    expires_on: Date | string | null;
    notes: string | null;
    status: HrJobOfferStatus;
    approved_by: string | null;
    approved_at: Date | string | null;
    sent_at: Date | string | null;
    decided_at: Date | string | null;
    sign_envelope_id: string | null;
    created_by: string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  candidateErasedFlag: boolean,
): HrJobOfferView {
  const baseWage = formatDecimalWage(row.offered_base_wage);
  const allowances = formatDecimalWage(row.allowances_wage);
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    candidateId: row.candidate_id,
    openingId: row.opening_id,
    offerNumber: row.offer_number,
    jobTitle: row.job_title,
    departmentName: row.department_name,
    contractType: row.contract_type as HrContractType,
    offeredBaseWage: baseWage,
    probationWage: formatDecimalWageNullable(row.probation_wage),
    allowancesWage: allowances,
    totalMonthlyCompensation: computeOfferTotalCompensation(baseWage, allowances),
    probationMonths: row.probation_months,
    startOn: isoDate(row.start_on),
    expiresOn: isoDateNullable(row.expires_on),
    notes: candidateErasedFlag ? null : row.notes,
    status: row.status,
    approvedBy: row.approved_by,
    approvedAt: isoInstantNullable(row.approved_at),
    sentAt: isoInstantNullable(row.sent_at),
    decidedAt: isoInstantNullable(row.decided_at),
    signEnvelopeId: row.sign_envelope_id,
    createdBy: row.created_by,
    createdAt: isoInstant(row.created_at),
    updatedAt: isoInstant(row.updated_at),
  };
}

export const offerList = defineQuery({
  name: 'hr.recruiting.offer.list',
  input: zHrJobOfferList,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<HrJobOfferView[]> => {
    const candidate = await assertCandidateExists(ctx, input.candidateId);
    const erased = candidate.erased_at !== null;
    const rows = await ctx.trx
      .selectFrom('ludy_hr.job_offer')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', input.candidateId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(100)
      .execute();
    return rows.map((r) => mapOfferView(r, erased));
  },
});

export const offerCreate = defineCommand({
  name: 'hr.recruiting.offer.create',
  input: zHrJobOfferCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'job_offer', OFFER_INSERT_COLUMNS)],
  handler: async (ctx, input): Promise<HrJobOfferWritten> => {
    const actorUserId = userOf(ctx.actor);
    const candidate = await lockCandidate(ctx, input.candidateId);
    if (candidate.erased_at !== null) throw candidateErased();
    if (candidate.stage === 'hired' || candidate.hired_employee_id !== null) throw candidateAlreadyHired();
    if (candidate.stage === 'rejected') {
      throw new DomainError(
        'HR_OFFER_CANDIDATE_REJECTED',
        409,
        'Không thể tạo thư mời nhận việc cho ứng viên đã từ chối',
      );
    }

    const offerId = randomUUID();
    const offerNumber = sanitizeNoEmDash(
      input.offerNumber?.trim() || defaultOfferNumber(input.startOn, offerId),
    );
    const offeredBaseWage = parseNonNegativeWage(
      input.offeredBaseWage,
      'Mức lương đề xuất phải lớn hơn hoặc bằng 0',
    );
    const probationWage =
      input.probationWage !== undefined && input.probationWage !== null
        ? parseNonNegativeWage(
            input.probationWage,
            'Mức lương thử việc phải lớn hơn hoặc bằng 0',
          )
        : null;
    const allowancesWage = parseNonNegativeWage(
      input.allowancesWage ?? '0',
      'Mức phụ cấp hàng tháng phải lớn hơn hoặc bằng 0',
    );
    const cleanNotes = input.notes ? sanitizeNoEmDash(input.notes.trim()) || null : null;

    await ctx.trx
      .insertInto('ludy_hr.job_offer')
      .values({
        org_id: ctx.orgId,
        id: offerId,
        legal_entity_id: candidate.legal_entity_id,
        candidate_id: candidate.id,
        opening_id: candidate.opening_id,
        offer_number: offerNumber,
        job_title: sanitizeNoEmDash(input.jobTitle.trim()),
        department_name: input.departmentName ? sanitizeNoEmDash(input.departmentName.trim()) : null,
        contract_type: input.contractType,
        offered_base_wage: offeredBaseWage,
        probation_wage: probationWage,
        allowances_wage: allowancesWage,
        probation_months: input.probationMonths ?? null,
        start_on: input.startOn,
        expires_on: input.expiresOn ?? null,
        notes: cleanNotes,
        status: 'draft',
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      offerId,
      candidateId: candidate.id,
      legalEntityId: candidate.legal_entity_id,
      offerNumber,
      contractType: input.contractType,
      offerStatus: 'draft',
      startOn: input.startOn,
      offeredBaseWage: auditValue(JOB_OFFER, 'offered_base_wage', offeredBaseWage),
      probationWage: auditValue(JOB_OFFER, 'probation_wage', probationWage),
      allowancesWage: auditValue(JOB_OFFER, 'allowances_wage', allowancesWage),
    });

    return {
      offerId,
      candidateId: candidate.id,
      offerNumber,
      status: 'draft',
    };
  },
});

export const offerUpdate = defineCommand({
  name: 'hr.recruiting.offer.update',
  input: zHrJobOfferUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.job_offer', id: input.offerId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'job_offer', OFFER_UPDATE_COLUMNS)],
  handler: async (ctx, input): Promise<HrJobOfferWritten> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.job_offer')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.offerId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw offerNotFound();
    if (existing.status !== 'draft') {
      throw new DomainError(
        'HR_OFFER_IMMUTABLE',
        409,
        'Chỉ chỉnh sửa được thư mời nhận việc đang ở trạng thái bản nháp',
      );
    }

    const candidate = await lockCandidate(ctx, existing.candidate_id);
    if (candidate.erased_at !== null) throw candidateErased();
    if (candidate.stage === 'hired' || candidate.hired_employee_id !== null) throw candidateAlreadyHired();
    if (candidate.stage === 'rejected') {
      throw new DomainError(
        'HR_OFFER_CANDIDATE_REJECTED',
        409,
        'Không thể chỉnh sửa thư mời nhận việc cho ứng viên đã từ chối',
      );
    }

    const set: Partial<{
      offer_number: string;
      job_title: string;
      department_name: string | null;
      contract_type: HrContractType;
      offered_base_wage: string;
      probation_wage: string | null;
      allowances_wage: string;
      probation_months: number | null;
      start_on: string;
      expires_on: string | null;
      notes: string | null;
      updated_at: Date;
    }> = {};
    const changed: string[] = [];

    if (input.offerNumber !== undefined) {
      set.offer_number = sanitizeNoEmDash(input.offerNumber.trim());
      changed.push('offerNumber');
    }
    if (input.jobTitle !== undefined) {
      set.job_title = sanitizeNoEmDash(input.jobTitle.trim());
      changed.push('jobTitle');
    }
    if (input.departmentName !== undefined) {
      set.department_name = input.departmentName ? sanitizeNoEmDash(input.departmentName.trim()) : null;
      changed.push('departmentName');
    }
    if (input.contractType !== undefined) {
      set.contract_type = input.contractType;
      changed.push('contractType');
    }
    if (input.offeredBaseWage !== undefined) {
      set.offered_base_wage = parseNonNegativeWage(
        input.offeredBaseWage,
        'Mức lương đề xuất phải lớn hơn hoặc bằng 0',
      );
      changed.push('offeredBaseWage');
    }
    if (input.probationWage !== undefined) {
      set.probation_wage =
        input.probationWage === null
          ? null
          : parseNonNegativeWage(
              input.probationWage,
              'Mức lương thử việc phải lớn hơn hoặc bằng 0',
            );
      changed.push('probationWage');
    }
    if (input.allowancesWage !== undefined) {
      set.allowances_wage = parseNonNegativeWage(
        input.allowancesWage,
        'Mức phụ cấp hàng tháng phải lớn hơn hoặc bằng 0',
      );
      changed.push('allowancesWage');
    }
    if (input.probationMonths !== undefined) {
      set.probation_months = input.probationMonths;
      changed.push('probationMonths');
    }
    if (input.startOn !== undefined) {
      set.start_on = input.startOn;
      changed.push('startOn');
    }
    if (input.expiresOn !== undefined) {
      set.expires_on = input.expiresOn;
      changed.push('expiresOn');
    }
    if (input.notes !== undefined) {
      set.notes = input.notes ? sanitizeNoEmDash(input.notes.trim()) || null : null;
      changed.push('notes');
    }

    if (changed.length > 0) {
      set.updated_at = ctx.now;
      await ctx.trx
        .updateTable('ludy_hr.job_offer')
        .set(set)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }

    const nextOfferNumber = set.offer_number ?? existing.offer_number;
    ctx.audit({
      offerId: existing.id,
      candidateId: existing.candidate_id,
      legalEntityId: existing.legal_entity_id,
      offerStatus: 'draft',
      changed,
    });

    return {
      offerId: existing.id,
      candidateId: existing.candidate_id,
      offerNumber: nextOfferNumber,
      status: 'draft',
    };
  },
});

export const offerApprove = defineCommand({
  name: 'hr.recruiting.offer.approve',
  input: zHrJobOfferApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.job_offer', id: input.offerId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'job_offer', ['status', 'approved_by', 'approved_at', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', ['stage', 'agreed_wage', 'planned_start_on', 'updated_at']),
    CANDIDATE_STAGE_TRANSITION_WRITE,
  ],
  handler: async (ctx, input): Promise<HrJobOfferWritten> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.job_offer')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.offerId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw offerNotFound();
    if (existing.status !== 'draft') {
      throw new DomainError(
        'HR_OFFER_NOT_DRAFT',
        409,
        'Chỉ phê duyệt được thư mời nhận việc đang ở trạng thái bản nháp',
      );
    }

    const candidate = await lockCandidate(ctx, existing.candidate_id);
    if (candidate.erased_at !== null) throw candidateErased();
    if (candidate.stage === 'hired' || candidate.hired_employee_id !== null) throw candidateAlreadyHired();
    if (candidate.stage === 'rejected') {
      throw new DomainError(
        'HR_OFFER_CANDIDATE_REJECTED',
        409,
        'Không thể phê duyệt thư mời nhận việc cho ứng viên đã từ chối',
      );
    }

    const activeSiblingOffer = await ctx.trx
      .selectFrom('ludy_hr.job_offer')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('candidate_id', '=', existing.candidate_id)
      .where('id', '!=', existing.id)
      .where('status', 'in', ['approved', 'sent', 'accepted'])
      .limit(1)
      .executeTakeFirst();
    if (activeSiblingOffer) {
      throw new DomainError(
        'HR_OFFER_ACTIVE_EXISTS',
        409,
        'Ứng viên đang có thư mời nhận việc còn hiệu lực; vui lòng hủy thư mời cũ trước khi duyệt thư mời mới',
      );
    }

    await ctx.trx
      .updateTable('ludy_hr.job_offer')
      .set({
        status: 'approved',
        approved_by: actorUserId,
        approved_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const nextStage: HrCandidateStage =
      candidate.stage === 'applied' || candidate.stage === 'screening' || candidate.stage === 'interview'
        ? 'offer'
        : candidate.stage;

    await ctx.trx
      .updateTable('ludy_hr.candidate')
      .set({
        stage: nextStage,
        agreed_wage: existing.offered_base_wage,
        planned_start_on: isoDate(existing.start_on),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', candidate.id)
      .execute();

    if (nextStage !== candidate.stage) {
      await recordCandidateStageTransition(ctx, {
        legalEntityId: candidate.legal_entity_id,
        candidateId: candidate.id,
        fromStage: candidate.stage,
        toStage: nextStage,
        createdBy: actorUserId,
      });
    }

    ctx.audit({
      offerId: existing.id,
      candidateId: existing.candidate_id,
      legalEntityId: existing.legal_entity_id,
      offerStatus: 'approved',
      candidateStage: nextStage,
      offeredBaseWage: auditValue(JOB_OFFER, 'offered_base_wage', existing.offered_base_wage),
    });

    return {
      offerId: existing.id,
      candidateId: existing.candidate_id,
      offerNumber: existing.offer_number,
      status: 'approved',
    };
  },
});

export const offerMarkStatus = defineCommand({
  name: 'hr.recruiting.offer.mark_status',
  input: zHrJobOfferMarkStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.job_offer', id: input.offerId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'job_offer', [
      'status',
      'sent_at',
      'decided_at',
      'sign_envelope_id',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrJobOfferWritten> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.job_offer')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.offerId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw offerNotFound();

    const candidate = await lockCandidate(ctx, existing.candidate_id);
    if (candidate.erased_at !== null) throw candidateErased();

    if (input.status === 'sent') {
      if (existing.status !== 'approved' && existing.status !== 'sent') {
        throw new DomainError(
          'HR_OFFER_APPROVAL_REQUIRED',
          409,
          'Thư mời nhận việc cần được phê duyệt trước khi gửi ứng viên hoặc chuyển sang Ký kết',
        );
      }
    } else if (input.status === 'accepted' || input.status === 'declined') {
      if (existing.status !== 'approved' && existing.status !== 'sent') {
        throw new DomainError(
          'HR_OFFER_INVALID_TRANSITION',
          409,
          'Chỉ ghi nhận phản hồi cho thư mời nhận việc đã phê duyệt hoặc đã gửi',
        );
      }
    } else if (input.status === 'voided') {
      if (existing.status === 'voided') {
        throw new DomainError('HR_OFFER_ALREADY_VOIDED', 409, 'Thư mời nhận việc này đã bị hủy');
      }
    }

    const nextSignEnvelopeId =
      input.signEnvelopeId !== undefined ? input.signEnvelopeId : existing.sign_envelope_id;

    await ctx.trx
      .updateTable('ludy_hr.job_offer')
      .set({
        status: input.status,
        ...(input.status === 'sent' && existing.sent_at === null ? { sent_at: ctx.now } : {}),
        ...(input.status === 'accepted' || input.status === 'declined' ? { decided_at: ctx.now } : {}),
        ...(input.signEnvelopeId !== undefined ? { sign_envelope_id: input.signEnvelopeId } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      offerId: existing.id,
      candidateId: existing.candidate_id,
      legalEntityId: existing.legal_entity_id,
      fromStatus: existing.status,
      offerStatus: input.status,
      linkedSignEnvelope: nextSignEnvelopeId !== null,
    });

    return {
      offerId: existing.id,
      candidateId: existing.candidate_id,
      offerNumber: existing.offer_number,
      status: input.status,
    };
  },
});

export const offerPdfQuery = defineQuery({
  name: 'hr.recruiting.offer.pdf',
  input: zHrJobOfferPdfAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.job_offer', id: input.offerId }),
  handler: async (ctx, input): Promise<HrJobOfferPdfResult> => {
    const offer = await ctx.trx
      .selectFrom('ludy_hr.job_offer')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.offerId)
      .executeTakeFirst();
    if (!offer) throw offerNotFound();

    const candidate = await assertCandidateExists(ctx, offer.candidate_id);
    if (candidate.erased_at !== null) {
      throw new DomainError(
        'HR_CANDIDATE_ERASED',
        409,
        'Hồ sơ ứng viên này đã được xóa theo yêu cầu, không xuất lại PDF thư mời được',
      );
    }
    if (offer.status === 'draft') {
      throw new DomainError(
        'HR_OFFER_APPROVAL_REQUIRED',
        409,
        'Thư mời nhận việc cần được phê duyệt trước khi xuất PDF chính thức hoặc chuyển sang Ký kết',
      );
    }
    if (offer.status === 'voided') {
      throw new DomainError(
        'HR_OFFER_ALREADY_VOIDED',
        409,
        'Thư mời nhận việc này đã bị hủy, không xuất PDF thư mời được',
      );
    }

    const [entity, opening, tenant] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name', 'tax_code'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', offer.legal_entity_id)
        .executeTakeFirst(),
      offer.opening_id
        ? ctx.trx
            .selectFrom('ludy_hr.job_opening')
            .select(['work_location', 'department_name'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', offer.opening_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['address'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
    ]);

    const offeredBaseWage = formatDecimalWage(offer.offered_base_wage);
    const allowancesWage = formatDecimalWage(offer.allowances_wage);
    const totalMonthlyCompensation = computeOfferTotalCompensation(offeredBaseWage, allowancesWage);

    const bytes = renderJobOfferPdf({
      offerNumber: offer.offer_number,
      legalEntityName: entity?.name ?? 'Doanh nghiệp',
      legalEntityTaxCode: entity?.tax_code ?? null,
      legalEntityAddress: tenant?.address ?? null,
      candidateName: candidate.display_name,
      candidateEmail: candidate.email,
      candidatePhone: candidate.phone,
      jobTitle: offer.job_title,
      departmentName: offer.department_name ?? opening?.department_name ?? null,
      workLocation: opening?.work_location ?? null,
      contractType: offer.contract_type as HrContractType,
      offeredBaseWage,
      allowancesWage,
      probationWage: formatDecimalWageNullable(offer.probation_wage),
      probationMonths: offer.probation_months,
      startOn: isoDate(offer.start_on),
      expiresOn: isoDateNullable(offer.expires_on),
      notes: offer.notes,
      includeSignTags: input.includeSignTags === true,
    });

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      offerId: offer.id,
      candidateId: offer.candidate_id,
      offerNumber: offer.offer_number,
      status: offer.status,
      filename: jobOfferPdfFilename(candidate.display_name, offer.offer_number),
      contentType: 'application/pdf',
      sha256,
      totalMonthlyCompensation,
      pdfBase64: Buffer.from(bytes).toString('base64'),
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. Ly JD Draft Authorization & Audit Hooks (`hr.job_description_draft`)
// ---------------------------------------------------------------------------------------------------------------------

export const jdDraftAuthorizeQuery = defineQuery({
  name: 'hr.recruiting.jd_draft.authorize',
  input: zHrJdDraftAsk,
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ openingId: string | null; aiStopped: boolean }> => {
    userOf(ctx.actor);
    const aiStopped = await isHrAiStopped(ctx);
    if (input.openingId) {
      const opening = await ctx.trx
        .selectFrom('ludy_hr.job_opening')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.openingId)
        .executeTakeFirst();
      if (!opening) throw openingNotFound();
      return { openingId: opening.id, aiStopped };
    }
    return { openingId: null, aiStopped };
  },
});

export const jdDraftAuditCommand = defineCommand({
  name: 'hr.recruiting.jd_draft.audit',
  input: zHrJdDraftAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      openingId: input.openingId ?? null,
      skillsCount: input.skillsCount,
      aiReason: input.aiReason,
    });
    return { ok: true };
  },
});

export const hrRecruitingOffersCommands = [
  scorecardCreate,
  scorecardUpdate,
  scorecardSummaryAudit,
  offerCreate,
  offerUpdate,
  offerApprove,
  offerMarkStatus,
  jdDraftAuditCommand,
];

export const hrRecruitingOffersQueries = [
  candidateCvMetaQuery,
  scorecardList,
  scorecardSummaryRead,
  offerList,
  offerPdfQuery,
  jdDraftAuthorizeQuery,
];
