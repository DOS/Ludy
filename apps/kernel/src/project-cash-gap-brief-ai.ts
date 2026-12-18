// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Milestone Cash-Gap & Revenue-at-Risk Advisor (Wave 28A Slice 3, #9734, Refs #9731).
// Consumes caller-scoped manager-filtered inputs built inside a read transaction under caller RLS,
// enforces viewer denial, empty short-circuit, kill-switch, monthly AI budget, and per-user DraftBudget outside any DB transaction,
// runs metered Vy brief generation (projects.cash_gap_brief) under withAiScope, and degrades cleanly to the
// 100% deterministic VI/EN brief. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicCashGapBrief,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectCashGapBriefInput,
} from '@ludy/agent';
import type {
  ProjectCashGapBriefResult,
  ProjectCashGapBriefState,
} from '@ludy/kernel-contract';
import type { ProjectCashGapBriefInputs } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectCashGapBriefAi {
  reader: Partial<Pick<InboxReader, 'projectCashGapBrief'>> | null;
  budget: DraftBudget;
}

export function projectCashGapBriefAi(
  reader: ProjectCashGapBriefAi['reader'],
  budget: DraftBudget,
): ProjectCashGapBriefAi {
  return { reader, budget };
}

export interface PrepareProjectCashGapBriefOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectCashGapBrief(
  ai: ProjectCashGapBriefAi,
  orgId: string,
  userId: string,
  source: ProjectCashGapBriefInputs,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareProjectCashGapBriefOptions,
): Promise<ProjectCashGapBriefResult> {
  const input: ProjectCashGapBriefInput = {
    language,
    asOfDate: source.asOfDate,
    counts: source.counts,
    cashLoopByCurrency: source.cashLoopByCurrency,
    atRiskProjects: source.atRiskProjects,
    riskMilestones: source.riskMilestones,
  };

  const deterministicFallback = (
    aiState: ProjectCashGapBriefState,
  ): ProjectCashGapBriefResult => {
    const det = buildDeterministicCashGapBrief(input);
    return {
      asOfDate: source.asOfDate,
      language,
      aiState,
      source: 'deterministic',
      tainted: false,
      title: det.title,
      bullets: det.bullets,
      markdown: det.markdown,
      counts: source.counts,
      cashLoopByCurrency: source.cashLoopByCurrency,
      atRiskProjects: source.atRiskProjects,
      riskMilestones: source.riskMilestones,
      includesPrivateProjects: source.includesPrivateProjects,
      truncated: source.truncated,
    };
  };

  // Viewers receive deterministic fallback only and are never allowed to spend AI budget.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.riskMilestones.length === 0 && source.atRiskProjects.length === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectCashGapBrief) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectCashGapBrief!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (
        out.fallbackReason === 'budget' ||
        out.fallbackReason === 'off' ||
        out.fallbackReason === 'empty'
      ) {
        ticket.refund?.();
      }
      const mappedState: ProjectCashGapBriefState =
        out.fallbackReason === 'budget'
          ? 'budget'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'empty'
              ? 'empty'
              : 'unavailable';
      return {
        asOfDate: source.asOfDate,
        language,
        aiState: mappedState,
        source: 'deterministic',
        tainted: false,
        title: out.title,
        bullets: out.bullets,
        markdown: out.markdown,
        counts: source.counts,
        cashLoopByCurrency: source.cashLoopByCurrency,
        atRiskProjects: source.atRiskProjects,
        riskMilestones: source.riskMilestones,
        includesPrivateProjects: source.includesPrivateProjects,
        truncated: source.truncated,
      };
    }

    return {
      asOfDate: source.asOfDate,
      language,
      aiState: 'used',
      source: 'ai',
      tainted: true,
      title: out.title,
      bullets: out.bullets,
      markdown: out.markdown,
      counts: source.counts,
      cashLoopByCurrency: source.cashLoopByCurrency,
      atRiskProjects: source.atRiskProjects,
      riskMilestones: source.riskMilestones,
      includesPrivateProjects: source.includesPrivateProjects,
      truncated: source.truncated,
    };
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return deterministicFallback('budget');
    }
    console.error(
      '[project-cash-gap-brief-ai] cash gap brief failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
