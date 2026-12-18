// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Retainer Health & Renewal Advisor (Wave 29D Slice 3, #9793, Refs #9790).
// Consumes caller-scoped RLS inputs with manager-filtered financial fields, enforces viewer denial,
// empty short-circuit, kill-switch, monthly AI budget, and per-user DraftBudget outside any DB transaction,
// runs metered Vy brief generation (projects.retainer_advisor) under withAiScope, and degrades cleanly to
// the 100% deterministic VI/EN brief. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicRetainerAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectRetainerAdvisorInput,
} from '@ludy/agent';
import type {
  ProjectRetainerAdvisorResult,
  ProjectRetainerAdvisorState,
} from '@ludy/kernel-contract';
import type { ProjectRetainerAdvisorInputs } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectRetainerAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectRetainerAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectRetainerAdvisorAi(
  reader: ProjectRetainerAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectRetainerAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectRetainerAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectRetainerAdvisor(
  ai: ProjectRetainerAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectRetainerAdvisorInputs,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareProjectRetainerAdvisorOptions,
): Promise<ProjectRetainerAdvisorResult> {
  const input: ProjectRetainerAdvisorInput = {
    language,
    asOfDate: source.asOfDate,
    counts: source.counts,
    projects: source.projects,
  };

  const deterministicFallback = (
    aiState: ProjectRetainerAdvisorState,
  ): ProjectRetainerAdvisorResult => {
    const det = buildDeterministicRetainerAdvisor(input);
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
      projects: source.projects,
      includesPrivateProjects: source.includesPrivateProjects,
      truncated: source.truncated,
    };
  };

  // Viewers receive deterministic fallback only and are never allowed to spend AI budget.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.counts.activeRetainerProjects === 0 || source.projects.length === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectRetainerAdvisor) {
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

  const runReader = () => ai.reader!.projectRetainerAdvisor!(input);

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
      const mappedState: ProjectRetainerAdvisorState =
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
        projects: source.projects,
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
      projects: source.projects,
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
      '[project-retainer-advisor-ai] retainer advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
