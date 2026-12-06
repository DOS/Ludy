// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 14B (#6972, S14-2): Deterministic JD-vs-CV criteria matcher and audited pseudonymized read/audit
// hooks for Ly (`hr.candidate_screen_draft`). Zero PII enters the AI snapshot; erased candidates are refused (422).
import {
  zHrCandidateScreenAsk,
  zHrCandidateScreenAudit,
  type HrCandidateScreenCriterion,
  type HrCandidateScreenExperienceStatus,
  type HrCandidateStage,
  type HrWageComparison,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { Decimal, evaluateCandidateReadiness, type RecruitingStage } from '@ludy/l10n-vn';
import { MANAGERS } from './employees.ts';
import { candidateNotFound } from './recruiting.ts';
import { isHrAiStopped } from './recruiting-offers.ts';

const MAX_JD_CRITERIA = 12;
const MIN_YEARS_RE = /(\d{1,2})\s*\+?\s*(?:năm|years?)\s*(?:kinh\s*nghiệm|experience|kn\b)/iu;
const REQ_HEADING_RE = /(?:yêu\s*cầu|kỹ\s*năng|requirements?|qualifications?|skills?)\s*:/iu;
const BULLET_LINE_RE = /^\s*[-*+•]\s*(.+)$/;

function normalizeToken(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function extractDescriptionCriteria(description: string | null): string[] {
  if (!description) return [];
  const extracted: string[] = [];
  const lines = description.split(/\r?\n/);
  let inReqSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      inReqSection = false;
      continue;
    }
    if (REQ_HEADING_RE.test(line)) {
      inReqSection = true;
      const afterColon = line.split(':').slice(1).join(':').trim();
      if (afterColon) {
        for (const part of afterColon.split(/[,;/]/)) {
          const clean = part.trim();
          if (clean.length >= 2 && clean.length <= 50) extracted.push(clean);
        }
      }
      continue;
    }
    const bullet = BULLET_LINE_RE.exec(line);
    if (bullet && (inReqSection || bullet[1]!.length <= 50)) {
      const clean = bullet[1]!.trim();
      if (clean.length >= 2 && clean.length <= 50 && !MIN_YEARS_RE.test(clean)) {
        extracted.push(clean);
      }
      continue;
    }
    if (inReqSection) {
      for (const part of line.split(/[,;/]/)) {
        const clean = part.trim();
        if (clean.length >= 2 && clean.length <= 50 && !MIN_YEARS_RE.test(clean)) {
          extracted.push(clean);
        }
      }
    }
  }
  return extracted;
}

export function extractMinYearsExperience(title: string, description: string | null): number | null {
  const fromDesc = description ? MIN_YEARS_RE.exec(description) : null;
  const match = fromDesc ?? MIN_YEARS_RE.exec(title);
  if (!match) return null;
  const parsed = Number.parseInt(match[1] ?? '', 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 40) return null;
  return parsed;
}

export interface EvaluateCandidateJdScreenParams {
  lang: 'vi' | 'en';
  openingTitle: string;
  openingRequiredSkills: readonly string[];
  openingDescription: string | null;
  openingMinYearsExperience?: number | null;
  budgetMinWage: string | null;
  budgetMaxWage: string | null;
  candidateYearsExperience: number | null;
  candidateMatchedSkills: readonly string[];
  candidateExpectedWage: string | null;
  candidateNotes: string | null;
  candidateStage?: HrCandidateStage;
}

export interface DeterministicCandidateScreenResult {
  scorePct: string;
  matchedCriteria: string[];
  missingCriteria: string[];
  criteria: HrCandidateScreenCriterion[];
  experienceStatus: HrCandidateScreenExperienceStatus;
  minYearsRequired: number | null;
  wageComparison: HrWageComparison;
  ruleReasons: string[];
  summary: string;
  explanation: string;
  interviewFocusPrompts: string[];
}

export function evaluateCandidateJdScreen(
  params: EvaluateCandidateJdScreenParams,
): DeterministicCandidateScreenResult {
  const vi = params.lang === 'vi';
  const rawCriteria = [...params.openingRequiredSkills, ...extractDescriptionCriteria(params.openingDescription)];
  const dedupedCriteria: string[] = [];
  const seenCriteria = new Set<string>();
  for (const item of rawCriteria) {
    const clean = item.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const norm = normalizeToken(clean);
    if (!norm || seenCriteria.has(norm)) continue;
    seenCriteria.add(norm);
    dedupedCriteria.push(clean);
    if (dedupedCriteria.length >= MAX_JD_CRITERIA) break;
  }

  const candidateSkillsNorm = params.candidateMatchedSkills
    .map((s) => ({ raw: s.trim(), norm: normalizeToken(s) }))
    .filter((s) => s.norm.length > 0);
  const candidateSkillSet = new Set(candidateSkillsNorm.map((s) => s.norm));
  const candidateNotesNorm = params.candidateNotes ? normalizeToken(params.candidateNotes) : '';

  const criteria: HrCandidateScreenCriterion[] = [];
  const matchedCriteria: string[] = [];
  const missingCriteria: string[] = [];
  let earnedUnits = new Decimal(0);

  for (const criterion of dedupedCriteria) {
    const critNorm = normalizeToken(criterion);
    if (candidateSkillSet.has(critNorm)) {
      criteria.push({
        criterion,
        status: 'matched',
        evidence: vi ? 'Có trong kỹ năng phù hợp của ứng viên' : 'Present in candidate matched skills',
      });
      matchedCriteria.push(criterion);
      earnedUnits = earnedUnits.plus(1);
      continue;
    }
    const partialSkill = candidateSkillsNorm.find(
      (s) =>
        (s.norm.length >= 2 && critNorm.includes(s.norm)) ||
        (critNorm.length >= 2 && s.norm.includes(critNorm)),
    );
    const inNotes = critNorm.length >= 2 && candidateNotesNorm.includes(critNorm);
    if (partialSkill || inNotes) {
      criteria.push({
        criterion,
        status: 'partial',
        evidence: partialSkill
          ? vi
            ? `Khớp một phần với kỹ năng "${partialSkill.raw}"`
            : `Partially matched with skill "${partialSkill.raw}"`
          : vi
            ? 'Được nhắc đến trong ghi chú hồ sơ'
            : 'Mentioned in candidate profile notes',
      });
      earnedUnits = earnedUnits.plus('0.5');
      continue;
    }
    criteria.push({
      criterion,
      status: 'missing',
      evidence: vi ? 'Chưa thấy trong hồ sơ ứng viên' : 'Not yet recorded in candidate profile',
    });
    missingCriteria.push(criterion);
  }

  const minYearsRequired =
    params.openingMinYearsExperience !== undefined
      ? params.openingMinYearsExperience
      : extractMinYearsExperience(params.openingTitle, params.openingDescription);

  let experienceStatus: HrCandidateScreenExperienceStatus = 'unknown';
  if (params.candidateYearsExperience !== null) {
    if (minYearsRequired !== null && params.candidateYearsExperience < minYearsRequired) {
      experienceStatus = 'below';
    } else {
      experienceStatus = 'meets';
    }
  }

  let totalUnits = new Decimal(dedupedCriteria.length);
  if (minYearsRequired !== null) {
    totalUnits = totalUnits.plus(1);
    if (experienceStatus === 'meets') {
      earnedUnits = earnedUnits.plus(1);
    } else if (experienceStatus === 'below' && params.candidateYearsExperience !== null && params.candidateYearsExperience > 0) {
      earnedUnits = earnedUnits.plus('0.5');
    }
  }

  const scorePct = totalUnits.greaterThan(0)
    ? Decimal.min(100, Decimal.max(0, earnedUnits.mul(100).div(totalUnits))).toDecimalPlaces(1).toFixed(1)
    : '0.0';

  const stage: RecruitingStage = params.candidateStage ?? 'applied';
  const readiness = evaluateCandidateReadiness({
    stage,
    roleTitle: params.openingTitle,
    yearsExperience: params.candidateYearsExperience,
    skillsMatchedCount: matchedCriteria.length,
    skillsRequiredCount: dedupedCriteria.length,
    hasNotes: Boolean(params.candidateNotes?.trim()),
    expectedWage: params.candidateExpectedWage,
    budgetMinWage: params.budgetMinWage,
    budgetMaxWage: params.budgetMaxWage,
  });

  const ruleReasons: string[] = [];
  if (dedupedCriteria.length > 0) {
    ruleReasons.push(
      vi
        ? `Khớp hoàn toàn ${matchedCriteria.length}/${dedupedCriteria.length} tiêu chí kỹ năng từ mô tả công việc.`
        : `Matched ${matchedCriteria.length}/${dedupedCriteria.length} skill criteria from the opening.`,
    );
  } else {
    ruleReasons.push(
      vi
        ? 'Vị trí chưa cấu hình danh sách kỹ năng bắt buộc cụ thể.'
        : 'Opening has no specific required skill criteria configured.',
    );
  }

  if (minYearsRequired !== null) {
    if (experienceStatus === 'meets') {
      ruleReasons.push(
        vi
          ? `Số năm kinh nghiệm (${params.candidateYearsExperience ?? 0} năm) đáp ứng mức tối thiểu (${minYearsRequired} năm).`
          : `Experience (${params.candidateYearsExperience ?? 0} years) meets the ${minYearsRequired}-year requirement.`,
      );
    } else if (experienceStatus === 'below') {
      ruleReasons.push(
        vi
          ? `Số năm kinh nghiệm (${params.candidateYearsExperience ?? 0} năm) thấp hơn mức tham chiếu (${minYearsRequired} năm).`
          : `Experience (${params.candidateYearsExperience ?? 0} years) is below the ${minYearsRequired}-year reference.`,
      );
    } else {
      ruleReasons.push(
        vi
          ? `Chưa có số năm kinh nghiệm để đối chiếu mức tham chiếu (${minYearsRequired} năm).`
          : `Years of experience not recorded to compare against ${minYearsRequired}-year reference.`,
      );
    }
  } else if (params.candidateYearsExperience !== null) {
    ruleReasons.push(
      vi
        ? `Hồ sơ ghi nhận ${params.candidateYearsExperience} năm kinh nghiệm.`
        : `Profile records ${params.candidateYearsExperience} years of experience.`,
    );
  }

  const wageLabels: Record<'vi' | 'en', Record<HrWageComparison, string>> = {
    vi: {
      within_budget: 'Mức lương kỳ vọng nằm trong khung ngân sách vị trí.',
      above_budget: 'Mức lương kỳ vọng cao hơn trần ngân sách vị trí.',
      below_budget: 'Mức lương kỳ vọng thấp hơn sàn ngân sách vị trí.',
      missing_expected_wage: 'Chưa ghi nhận mức lương kỳ vọng của ứng viên.',
      no_budget_range: 'Vị trí chưa đặt khung ngân sách lương.',
    },
    en: {
      within_budget: 'Expected wage fits within the opening budget range.',
      above_budget: 'Expected wage is above the opening budget ceiling.',
      below_budget: 'Expected wage is below the opening budget floor.',
      missing_expected_wage: 'Candidate expected wage has not been recorded.',
      no_budget_range: 'Opening has no salary budget range configured.',
    },
  };
  ruleReasons.push(wageLabels[params.lang][readiness.wageComparison]);

  const role = params.openingTitle.trim() || (vi ? 'Vị trí tuyển dụng' : 'Open role');
  const summary = vi
    ? `Ứng viên C1 đạt mức khớp tiêu chí xác định ${scorePct}% cho vị trí ${role} (${matchedCriteria.length}/${dedupedCriteria.length} tiêu chí khớp). Kết quả chỉ mang tính tham khảo; nhân sự tự quyết định.`
    : `Candidate C1 reached a ${scorePct}% deterministic criteria match for ${role} (${matchedCriteria.length}/${dedupedCriteria.length} matched). Advisory output only; human HR decides.`;

  const explanation = ruleReasons.join(' ');
  const interviewFocusPrompts = readiness.focusQuestions.slice(0, 4).map((q) => q[params.lang]);

  return {
    scorePct,
    matchedCriteria,
    missingCriteria,
    criteria,
    experienceStatus,
    minYearsRequired,
    wageComparison: readiness.wageComparison,
    ruleReasons,
    summary,
    explanation,
    interviewFocusPrompts,
  };
}

export interface HrRecruitingScreenSnapshot {
  candidateId: string;
  openingId: string | null;
  openingTitle: string;
  departmentName: string | null;
  aiStopped: boolean;
  deterministic: DeterministicCandidateScreenResult;
  notes: string[];
  forbidden: string[];
}

export const recruitingScreenRead = defineQuery({
  name: 'hr.recruiting.screen_read',
  input: zHrCandidateScreenAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  auditDetail: (input) => ({ lang: input.lang, include_notes: input.includeNotes ? 'true' : 'false' }),
  handler: async (ctx, input): Promise<HrRecruitingScreenSnapshot> => {
    const row = await ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) =>
        join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
      )
      .select([
        'c.id',
        'c.opening_id',
        'c.display_name',
        'c.email',
        'c.phone',
        'c.stage',
        'c.years_experience',
        'c.matched_skills',
        'c.expected_wage',
        'c.notes',
        'c.erased_at',
        'o.title as opening_title',
        'o.department_name as opening_department_name',
        'o.required_skills as opening_required_skills',
        'o.public_description as opening_description',
        'o.budget_min_wage as opening_budget_min_wage',
        'o.budget_max_wage as opening_budget_max_wage',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.candidateId)
      .executeTakeFirst();

    if (!row) throw candidateNotFound();
    if (row.erased_at !== null) {
      throw new DomainError(
        'HR_CANDIDATE_ERASED',
        422,
        'Hồ sơ ứng viên này đã bị xóa dữ liệu cá nhân theo PDPL nên không thể sàng lọc',
      );
    }

    const forbiddenSet = new Set<string>();
    const addForbidden = (v: string | null | undefined) => {
      const trimmed = v?.trim();
      if (trimmed && trimmed.length >= 2) forbiddenSet.add(trimmed);
    };
    addForbidden(row.display_name);
    const nameParts = row.display_name.trim().split(/\s+/).filter(Boolean);
    if (nameParts.length >= 3) {
      const given = nameParts.slice(1).join(' ');
      if (given.length >= 4) forbiddenSet.add(given);
    }
    addForbidden(row.email);
    addForbidden(row.phone);
    if (row.email) {
      const localPart = row.email.split('@')[0]?.trim();
      if (localPart && localPart.length >= 3) forbiddenSet.add(localPart);
    }

    const includeNotes = input.includeNotes === true;
    const openingTitle = row.opening_title ?? (input.lang === 'vi' ? 'Tuyển dụng nhân sự' : 'Open role');
    const deterministic = evaluateCandidateJdScreen({
      lang: input.lang,
      openingTitle,
      openingRequiredSkills: row.opening_required_skills ?? [],
      openingDescription: row.opening_description ?? null,
      budgetMinWage: row.opening_budget_min_wage ?? null,
      budgetMaxWage: row.opening_budget_max_wage ?? null,
      candidateYearsExperience: row.years_experience ?? null,
      candidateMatchedSkills: row.matched_skills ?? [],
      candidateExpectedWage: row.expected_wage ?? null,
      candidateNotes: includeNotes ? (row.notes ?? null) : null,
      candidateStage: row.stage,
    });

    const aiStopped = await isHrAiStopped(ctx);
    const notes = includeNotes && row.notes && row.notes.trim() !== '' ? [row.notes.trim()] : [];

    return {
      candidateId: row.id,
      openingId: row.opening_id,
      openingTitle,
      departmentName: row.opening_department_name ?? null,
      aiStopped,
      deterministic,
      notes,
      forbidden: [...forbiddenSet],
    };
  },
});

export const recruitingScreenAudit = defineCommand({
  name: 'hr.recruiting.screen_audit',
  input: zHrCandidateScreenAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      candidateId: input.candidateId,
      criteriaCount: input.criteriaCount,
      scorePct: input.scorePct,
      include_notes: Boolean(input.includeNotes),
      aiReason: input.aiReason,
    });
    return { ok: true };
  },
});

export const hrRecruitingScreenQueries = [recruitingScreenRead];
export const hrRecruitingScreenCommands = [recruitingScreenAudit];
