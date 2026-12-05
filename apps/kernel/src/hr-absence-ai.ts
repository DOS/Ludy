// SPDX-License-Identifier: AGPL-3.0-only
// Kernel-side AI orchestration for HR Stage 7B team absence coverage summary (#5379):
// reads deterministic coverage snapshot (`hr.team.absence_coverage.read`), runs `InboxReader.absenceCoverageSummary`
// outside the DB transaction under `DraftBudget`, records audit (`hr.team.absence_coverage.audit`), and falls back deterministically.
import { AiBudgetExhaustedError, PayrollPromptLeakError, summarizeAbsenceCoverage, type InboxReader } from '@ludy/agent';
import type {
  HrAbsenceCoverageAiReason,
  HrAbsenceCoverageAsk,
  HrAbsenceCoverageBrief,
  HrAbsenceCoverageSnapshot,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';

function isRateLimitError(error: unknown): boolean {
  return (
    (error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429)) ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as { status?: unknown }).status === 429 ||
        (error as { statusCode?: unknown }).statusCode === 429 ||
        (error as { code?: unknown }).code === 'RATE_LIMITED'))
  );
}

export interface AbsenceCoverageAi {
  reader: Pick<InboxReader, 'absenceCoverageSummary'> | null;
  budget: DraftBudget;
}

export interface AbsenceCoveragePorts {
  read: (input: HrAbsenceCoverageAsk) => Promise<HrAbsenceCoverageSnapshot>;
  record: (
    legalEntityId: string | null,
    departmentId: string | null,
    startOn: string,
    endOn: string,
    aiReason: HrAbsenceCoverageAiReason,
    absenceCount: number,
  ) => Promise<void>;
}

export async function generateAbsenceCoverageBrief(
  ai: AbsenceCoverageAi,
  ports: AbsenceCoveragePorts,
  orgId: string,
  userId: string,
  input: HrAbsenceCoverageAsk,
): Promise<HrAbsenceCoverageBrief> {
  const snapshot = await ports.read(input);

  const baseInput = {
    startOn: snapshot.startOn,
    endOn: snapshot.endOn,
    language: snapshot.lang,
    departments: snapshot.departments,
    absences: snapshot.absences,
    ...(snapshot.carryoverSummary ? { carryoverSummary: snapshot.carryoverSummary } : {}),
  };

  const hasCarryover = (snapshot.carryoverSummary?.totalEntries ?? 0) > 0;
  let result;
  if (snapshot.absences.length === 0 && !hasCarryover) {
    result = await summarizeAbsenceCoverage(baseInput, { generate: null, aiDisabledReason: 'off' });
  } else if (!ai.reader) {
    result = await summarizeAbsenceCoverage(baseInput, { generate: null, aiDisabledReason: 'off' });
  } else {
    const ticket = ai.budget.take(orgId, userId);
    if (!ticket.allowed) {
      result = await summarizeAbsenceCoverage(baseInput, { generate: null, aiDisabledReason: 'rate_limited' });
    } else {
      try {
        result = await ai.reader.absenceCoverageSummary(baseInput);
      } catch (error: unknown) {
        if (error instanceof AiBudgetExhaustedError) {
          result = await summarizeAbsenceCoverage(baseInput, { generate: null, aiDisabledReason: 'budget' });
        } else if (isRateLimitError(error)) {
          result = await summarizeAbsenceCoverage(baseInput, { generate: null, aiDisabledReason: 'rate_limited' });
        } else if (error instanceof PayrollPromptLeakError) {
          const baseFallback = await summarizeAbsenceCoverage(baseInput, { generate: null, aiDisabledReason: 'unavailable' });
          result = { ...baseFallback, ai: { ok: false, reason: 'refused' as const } };
        } else {
          console.error('[hr-absence-ai] coverage summary failed', error instanceof Error ? error.name : typeof error);
          result = await summarizeAbsenceCoverage(baseInput, { generate: null, aiDisabledReason: 'unavailable' });
        }
      } finally {
        ticket.release();
      }
    }
  }

  try {
    await ports.record(
      snapshot.legalEntityId,
      input.departmentId ?? null,
      snapshot.startOn,
      snapshot.endOn,
      result.ai.reason,
      snapshot.absences.length,
    );
  } catch (error: unknown) {
    console.error('[hr-absence-ai] coverage audit failed', error instanceof Error ? error.name : typeof error);
  }

  const carryoverBrief = snapshot.carryoverSummary
    ? {
        toYear: snapshot.carryoverSummary.toYear,
        totalEntries: snapshot.carryoverSummary.totalEntries,
        committedEntries: snapshot.carryoverSummary.committedEntries,
        expiringSoonEntries: snapshot.carryoverSummary.expiringSoonEntries,
        totalCarriedDays: snapshot.carryoverSummary.totalCarriedDays,
        totalRemainingCarriedDays: snapshot.carryoverSummary.totalRemainingCarriedDays,
        totalPayoutDays: snapshot.carryoverSummary.totalPayoutDays,
        totalPayoutAmount: snapshot.carryoverSummary.totalPayoutAmount,
      }
    : undefined;

  return {
    legalEntityId: snapshot.legalEntityId,
    startOn: snapshot.startOn,
    endOn: snapshot.endOn,
    departments: snapshot.departments,
    summary: result.summary,
    highlights: result.highlights,
    ...(carryoverBrief ? { carryoverSummary: carryoverBrief } : {}),
    tainted: true,
    ai: result.ai,
  };
}
