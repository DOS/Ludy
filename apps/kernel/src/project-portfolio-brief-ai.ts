// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Monday Portfolio Executive Brief (Wave 17E Slice 3, Refs #8341).
// Consumes caller-scoped deterministic inputs built inside a read transaction under caller RLS,
// enforces viewer denial, kill-switch, monthly AI budget, and per-user DraftBudget outside any DB transaction,
// runs metered Vy brief generation under withAiScope, and degrades cleanly to the deterministic 5-bullet brief.
// Strictly read-only: never auto-saves notes or auto-posts messages.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicPortfolioExecutiveBrief,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectPortfolioBriefInput,
} from '@ludy/agent';
import type {
  ProjectPortfolioBriefState,
  ProjectPortfolioExecutiveBriefResult,
} from '@ludy/kernel-contract';
import type { ProjectPortfolioExecutiveBriefInputs } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectPortfolioBriefAi {
  reader: Partial<Pick<InboxReader, 'projectPortfolioExecutiveBrief'>> | null;
  budget: DraftBudget;
}

export function projectPortfolioBriefAi(
  reader: ProjectPortfolioBriefAi['reader'],
  budget: DraftBudget,
): ProjectPortfolioBriefAi {
  return { reader, budget };
}

export interface PrepareProjectPortfolioBriefOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectPortfolioExecutiveBrief(
  ai: ProjectPortfolioBriefAi,
  orgId: string,
  userId: string,
  source: ProjectPortfolioExecutiveBriefInputs,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareProjectPortfolioBriefOptions,
): Promise<ProjectPortfolioExecutiveBriefResult> {
  const input: ProjectPortfolioBriefInput = {
    language,
    asOfDate: source.asOfDate,
    counts: source.counts,
    attentionProjects: source.attentionProjects,
    overloadedMembers: source.overloadedMembers,
    ...(source.atRiskOkrs ? { atRiskOkrs: source.atRiskOkrs } : {}),
  };

  const deterministicFallback = (
    aiState: ProjectPortfolioBriefState,
  ): ProjectPortfolioExecutiveBriefResult => {
    const det = buildDeterministicPortfolioExecutiveBrief(input);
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
      attentionProjects: source.attentionProjects,
      overloadedMembers: source.overloadedMembers,
      atRiskOkrs: source.atRiskOkrs ?? [],
      includesPrivateProjects: source.includesPrivateProjects,
      canWrite: source.canWrite,
      truncated: source.truncated,
    };
  };

  // Viewers receive deterministic brief only and are never allowed to spend AI budget.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.counts.totalProjects === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectPortfolioExecutiveBrief) {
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

  const runReader = () => ai.reader!.projectPortfolioExecutiveBrief!(input);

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
      const mappedState: ProjectPortfolioBriefState =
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
        attentionProjects: source.attentionProjects,
        overloadedMembers: source.overloadedMembers,
        atRiskOkrs: source.atRiskOkrs ?? [],
        includesPrivateProjects: source.includesPrivateProjects,
        canWrite: source.canWrite,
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
      attentionProjects: source.attentionProjects,
      overloadedMembers: source.overloadedMembers,
      atRiskOkrs: source.atRiskOkrs ?? [],
      includesPrivateProjects: source.includesPrivateProjects,
      canWrite: source.canWrite,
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
      '[project-portfolio-brief-ai] executive brief failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
