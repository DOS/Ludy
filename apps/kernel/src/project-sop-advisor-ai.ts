// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy SOP Playbook Bottleneck & Improvement Advisor (Wave 31B Slice 3, #10201).
// Consumes caller-scoped RLS telemetry and (ONLY when caller-RLS allows) the linked Wiki SOP Markdown (ADR-0037),
// enforces viewer denial, empty short-circuit, kill-switch, monthly AI budget, and per-user DraftBudget outside any
// DB transaction, runs metered Vy generation (projects.sop_advisor) under withAiScope, and degrades cleanly to the
// 100% deterministic VI/EN proposal. Strictly proposal-only: zero DB mutations.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectSopAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectSopAdvisorInput,
} from '@ludy/agent';
import type {
  SopPlaybookAdvisorState,
  SopPlaybookVyAdviseResult,
} from '@ludy/kernel-contract';
import type { SopPlaybookAdvisorInputs } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectSopAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectSopAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectSopAdvisorAi(
  reader: ProjectSopAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectSopAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectSopAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectSopAdvisor(
  ai: ProjectSopAdvisorAi,
  orgId: string,
  userId: string,
  source: SopPlaybookAdvisorInputs,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareProjectSopAdvisorOptions,
): Promise<SopPlaybookVyAdviseResult> {
  const input: ProjectSopAdvisorInput = {
    language,
    asOfDate: source.asOfDate,
    playbookName: source.bottlenecks.playbookName,
    analyzedRunCount: source.bottlenecks.analyzedRunCount,
    totalRunCount: source.bottlenecks.totalRunCount,
    overallCompletionRatePct: source.bottlenecks.overallCompletionRatePct,
    totalTasks: source.bottlenecks.totalTasks,
    doneTasks: source.bottlenecks.doneTasks,
    lateCompletedTasks: source.bottlenecks.lateCompletedTasks,
    overdueOpenTasks: source.bottlenecks.overdueOpenTasks,
    blockedTasks: source.bottlenecks.blockedTasks,
    steps: source.bottlenecks.steps,
    topBottlenecks: source.bottlenecks.topBottlenecks,
    sourceNote:
      source.sourceNote !== null
        ? {
            title: source.sourceNote.title,
            markdown: source.sourceNote.currentMarkdown,
          }
        : null,
  };

  const deterministicFallback = (
    aiState: SopPlaybookAdvisorState,
  ): SopPlaybookVyAdviseResult => {
    const det = buildDeterministicProjectSopAdvisor(input);
    return {
      playbookId: source.bottlenecks.playbookId,
      playbookName: source.bottlenecks.playbookName,
      asOfDate: source.asOfDate,
      language,
      aiState,
      source: 'deterministic',
      tainted: false,
      summary: det.summary,
      findings: det.findings,
      stepAdjustments: det.stepAdjustments,
      proposedSopMarkdown: det.proposedSopMarkdown,
      sourceNote: source.sourceNote,
      bottlenecks: source.bottlenecks,
    };
  };

  // Viewers receive deterministic fallback only and are never allowed to spend AI budget.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.bottlenecks.analyzedRunCount === 0 || source.bottlenecks.steps.length === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectSopAdvisor) {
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

  const runReader = () => ai.reader!.projectSopAdvisor!(input);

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
      const mappedState: SopPlaybookAdvisorState =
        out.fallbackReason === 'budget'
          ? 'budget'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'empty'
              ? 'empty'
              : 'unavailable';
      return {
        playbookId: source.bottlenecks.playbookId,
        playbookName: source.bottlenecks.playbookName,
        asOfDate: source.asOfDate,
        language,
        aiState: mappedState,
        source: 'deterministic',
        tainted: false,
        summary: out.summary,
        findings: out.findings,
        stepAdjustments: out.stepAdjustments,
        proposedSopMarkdown: out.proposedSopMarkdown,
        sourceNote: source.sourceNote,
        bottlenecks: source.bottlenecks,
      };
    }

    return {
      playbookId: source.bottlenecks.playbookId,
      playbookName: source.bottlenecks.playbookName,
      asOfDate: source.asOfDate,
      language,
      aiState: 'used',
      source: 'ai',
      tainted: true,
      summary: out.summary,
      findings: out.findings,
      stepAdjustments: out.stepAdjustments,
      proposedSopMarkdown: out.proposedSopMarkdown,
      sourceNote: source.sourceNote,
      bottlenecks: source.bottlenecks,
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
      '[project-sop-advisor-ai] sop advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
