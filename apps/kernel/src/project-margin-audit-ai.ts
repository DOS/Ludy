// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Portfolio Margin Leak & Rate-Card Advisor (Wave 34B Slice 3, #10694).
// Consumes manager-only RLS inputs with zero PII/UUIDs, enforces manager denial, empty short-circuit,
// kill-switch, monthly AI budget, and per-user DraftBudget outside any DB transaction, runs metered Vy
// generation (projects.portfolio_margin_audit) under withAiScope, and degrades cleanly to the 100%
// deterministic VI/EN brief. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicMarginAudit,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectMarginAuditInput,
} from '@ludy/agent';
import type {
  ProjectPortfolioMarginAuditResult,
  ProjectPortfolioMarginAuditState,
} from '@ludy/kernel-contract';
import type { ProjectPortfolioMarginAuditInputs } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectMarginAuditAi {
  reader: Partial<Pick<InboxReader, 'projectMarginAudit'>> | null;
  budget: DraftBudget;
}

export function projectMarginAuditAi(
  reader: ProjectMarginAuditAi['reader'],
  budget: DraftBudget,
): ProjectMarginAuditAi {
  return { reader, budget };
}

export interface PrepareProjectMarginAuditOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectMarginAudit(
  ai: ProjectMarginAuditAi,
  orgId: string,
  userId: string,
  source: ProjectPortfolioMarginAuditInputs,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareProjectMarginAuditOptions,
): Promise<ProjectPortfolioMarginAuditResult> {
  const input: ProjectMarginAuditInput = {
    language,
    asOfDate: source.asOfDate,
    fromOn: source.fromOn,
    toOn: source.toOn,
    utilizationFromOn: source.utilizationFromOn,
    utilizationToOn: source.utilizationToOn,
    counts: source.counts,
    currencyTotals: source.currencyTotals,
    overServicedRetainers: source.overServicedRetainers,
    unbilledWipDrains: source.unbilledWipDrains,
    lowRateClients: source.lowRateClients,
    utilizationHotspots: source.utilizationHotspots,
    truncated: source.truncated,
  };

  const buildResult = (
    aiState: ProjectPortfolioMarginAuditState,
    payload: {
      source: 'ai' | 'deterministic';
      tainted: boolean;
      title: string;
      bullets: string[];
      markdown: string;
    },
  ): ProjectPortfolioMarginAuditResult => ({
    asOfDate: source.asOfDate,
    fromOn: source.fromOn,
    toOn: source.toOn,
    utilizationFromOn: source.utilizationFromOn,
    utilizationToOn: source.utilizationToOn,
    language,
    aiState,
    source: payload.source,
    tainted: payload.tainted,
    title: payload.title,
    bullets: payload.bullets,
    markdown: payload.markdown,
    counts: source.counts,
    currencyTotals: source.currencyTotals,
    overServicedRetainers: source.overServicedRetainers,
    unbilledWipDrains: source.unbilledWipDrains,
    lowRateClients: source.lowRateClients,
    utilizationHotspots: source.utilizationHotspots,
    includesPrivateProjects: source.includesPrivateProjects,
    truncated: source.truncated,
  });

  const deterministicFallback = (
    aiState: ProjectPortfolioMarginAuditState,
  ): ProjectPortfolioMarginAuditResult => {
    const det = buildDeterministicMarginAudit(input);
    return buildResult(aiState, {
      source: 'deterministic',
      tainted: false,
      title: det.title,
      bullets: det.bullets,
      markdown: det.markdown,
    });
  };

  // Non-managers (ordinary members and viewers) never spend AI budget and receive empty forbidden state.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.counts.managedProjectCount === 0 || source.currencyTotals.length === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectMarginAudit) {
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

  const runReader = () => ai.reader!.projectMarginAudit!(input);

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
      const mappedState: ProjectPortfolioMarginAuditState =
        out.fallbackReason === 'budget'
          ? 'budget'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'empty'
              ? 'empty'
              : 'unavailable';
      return buildResult(mappedState, {
        source: 'deterministic',
        tainted: false,
        title: out.title,
        bullets: out.bullets,
        markdown: out.markdown,
      });
    }

    return buildResult('used', {
      source: 'ai',
      tainted: true,
      title: out.title,
      bullets: out.bullets,
      markdown: out.markdown,
    });
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget');
    }
    console.error(
      '[project-margin-audit-ai] margin audit failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
