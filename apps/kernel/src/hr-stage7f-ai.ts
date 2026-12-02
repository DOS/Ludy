// SPDX-License-Identifier: AGPL-3.0-only
// Kernel API orchestration for HR Stage 7F Ly coworker (#5383):
// - `hr.job_description_draft`: runs owner/admin RBAC check (`hr.recruiting.jd_draft.authorize`) FIRST, calls
//   `InboxReader.hrJdDraft` outside any DB transaction under `DraftBudget`, and audits `{ openingId, skillsCount, aiReason }`.
// - `hr.scorecard_summary`: runs owner/admin sensitive read (`hr.recruiting.scorecard.summary_read`) FIRST, calls
//   `InboxReader.hrScorecardSummary` strictly under alias `C1` with candidate + interviewer PII in `forbidden`,
//   and audits `{ candidateId, scorecardCount, includeNotes, aiReason }` with zero automated rejection (134/2025/QH15).
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  draftJobDescription,
  summarizeCandidateScorecards,
  type HrJdDraftOutcome,
  type HrScorecardSummaryOutcome,
  type HrStage7fAiReason,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrJdDraftAsk,
  HrJdDraftResult,
  HrScorecardSummaryAsk,
  HrScorecardSummaryResult,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import type { HrScorecardSummarySnapshot } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface HrStage7fAi {
  reader: Partial<Pick<InboxReader, 'hrJdDraft' | 'hrScorecardSummary'>> | null;
  jdBudget: DraftBudget;
  scorecardBudget: DraftBudget;
}

export interface HrJdDraftPorts {
  authorize(input: HrJdDraftAsk): Promise<{ openingId: string | null; aiStopped?: boolean }>;
  record(input: { openingId: string | null; skillsCount: number; aiReason: HrStage7fAiReason }): Promise<unknown>;
}

export interface HrScorecardSummaryPorts {
  read(input: HrScorecardSummaryAsk): Promise<HrScorecardSummarySnapshot>;
  record(input: {
    candidateId: string;
    scorecardCount: number;
    includeNotes: boolean;
    aiReason: HrStage7fAiReason;
  }): Promise<unknown>;
}

function isRateLimitError(error: unknown): boolean {
  return error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429);
}

export async function generateHrJdDraft(
  ai: HrStage7fAi,
  ports: HrJdDraftPorts,
  orgId: string,
  userId: string,
  input: HrJdDraftAsk,
): Promise<HrJdDraftResult> {
  // Always run owner/admin RBAC check FIRST so non-admin callers receive 403 even when AI is disabled.
  const auth = await ports.authorize(input);
  const lang = input.lang ?? 'vi';
  const requiredSkills = input.requiredSkills ?? [];
  const promptInput = {
    language: lang,
    title: input.title,
    departmentName: input.departmentName ?? null,
    contractType: input.contractType ?? 'indefinite',
    region: input.region ?? 'I',
    workLocation: input.workLocation ?? null,
    requiredSkills,
  } as const;

  let result: HrJdDraftOutcome;
  const ask = ai.reader?.hrJdDraft;
  if (!ask || auth.aiStopped) {
    result = await draftJobDescription(promptInput, { generate: null, aiDisabledReason: 'off' });
  } else {
    const ticket = ai.jdBudget.take(orgId, userId);
    if (!ticket.allowed) {
      result = await draftJobDescription(promptInput, { generate: null, aiDisabledReason: 'rate_limited' });
    } else {
      try {
        result = await ask(promptInput);
      } catch (error: unknown) {
        if (error instanceof AiBudgetExhaustedError) {
          result = await draftJobDescription(promptInput, { generate: null, aiDisabledReason: 'budget' });
        } else if (isRateLimitError(error)) {
          result = await draftJobDescription(promptInput, { generate: null, aiDisabledReason: 'rate_limited' });
        } else if (error instanceof PayrollPromptLeakError) {
          const fallback = await draftJobDescription(promptInput, { generate: null, aiDisabledReason: 'unavailable' });
          result = { ...fallback, ai: { ok: false, reason: 'refused' } };
        } else {
          console.error('[hr-stage7f-ai] jdDraft failed', error instanceof Error ? error.name : typeof error);
          result = await draftJobDescription(promptInput, { generate: null, aiDisabledReason: 'unavailable' });
        }
      } finally {
        ticket.release();
      }
    }
  }

  await ports.record({
    openingId: auth.openingId,
    skillsCount: requiredSkills.length,
    aiReason: result.ai.reason,
  });

  return result;
}

export async function generateHrScorecardSummary(
  ai: HrStage7fAi,
  ports: HrScorecardSummaryPorts,
  orgId: string,
  userId: string,
  input: HrScorecardSummaryAsk,
): Promise<HrScorecardSummaryResult> {
  const lang = input.lang ?? 'vi';
  const includeNotes = input.includeNotes === true;
  // Always run owner/admin sensitive read FIRST so non-admin or cross-entity callers receive 403/404 even when AI is off.
  const snapshot = await ports.read({
    candidateId: input.candidateId,
    lang,
    includeNotes,
  });

  const promptInput = {
    language: lang,
    openingTitle: snapshot.openingTitle,
    departmentName: snapshot.departmentName,
    stage: snapshot.stage,
    includeNotes,
    scorecards: snapshot.scorecards,
  };

  let result: HrScorecardSummaryOutcome;
  const ask = ai.reader?.hrScorecardSummary;
  if (!ask || snapshot.aiStopped || snapshot.scorecardCount === 0) {
    result = await summarizeCandidateScorecards(promptInput, {
      generate: null,
      aiDisabledReason: 'off',
      forbidden: snapshot.forbidden,
    });
  } else {
    const ticket = ai.scorecardBudget.take(orgId, userId);
    if (!ticket.allowed) {
      result = await summarizeCandidateScorecards(promptInput, {
        generate: null,
        aiDisabledReason: 'rate_limited',
        forbidden: snapshot.forbidden,
      });
    } else {
      try {
        result = await ask(promptInput, { forbidden: snapshot.forbidden });
      } catch (error: unknown) {
        if (error instanceof AiBudgetExhaustedError) {
          result = await summarizeCandidateScorecards(promptInput, {
            generate: null,
            aiDisabledReason: 'budget',
            forbidden: snapshot.forbidden,
          });
        } else if (isRateLimitError(error)) {
          result = await summarizeCandidateScorecards(promptInput, {
            generate: null,
            aiDisabledReason: 'rate_limited',
            forbidden: snapshot.forbidden,
          });
        } else if (error instanceof PayrollPromptLeakError) {
          const fallback = await summarizeCandidateScorecards(promptInput, {
            generate: null,
            aiDisabledReason: 'unavailable',
            forbidden: snapshot.forbidden,
          });
          result = { ...fallback, ai: { ok: false, reason: 'refused' } };
        } else {
          console.error('[hr-stage7f-ai] scorecardSummary failed', error instanceof Error ? error.name : typeof error);
          result = await summarizeCandidateScorecards(promptInput, {
            generate: null,
            aiDisabledReason: 'unavailable',
            forbidden: snapshot.forbidden,
          });
        }
      } finally {
        ticket.release();
      }
    }
  }

  await ports.record({
    candidateId: snapshot.candidateId,
    scorecardCount: snapshot.scorecardCount,
    includeNotes,
    aiReason: result.ai.reason,
  });

  return {
    candidateId: snapshot.candidateId,
    alias: 'C1',
    scorecardCount: snapshot.scorecardCount,
    overallAverageScore: snapshot.overallAverageScore,
    consensusSignal: snapshot.consensusSignal,
    recommendationCounts: snapshot.recommendationCounts,
    criterionAverages: snapshot.criterionAverages,
    summary: result.summary,
    highlights: result.highlights,
    concerns: result.concerns,
    followUpQuestions: result.followUpQuestions,
    autoRejected: false,
    humanDecisionRequired: true,
    ai: result.ai,
  };
}
