// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Company OKR Delivery Risk Advisor (Wave 27 Slice 3, #9638, Refs #9635).
// Consumes caller-scoped deterministic inputs built inside a read transaction under caller RLS,
// enforces HR-off, viewer denial, kill-switch, monthly AI budget, and per-user DraftBudget outside any DB transaction,
// runs metered Vy brief generation (projects.okr_delivery_brief) under withAiScope, and degrades cleanly to the
// 100% deterministic VI/EN risk brief. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicOkrRiskBrief,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectOkrRiskBriefInput,
} from '@ludy/agent';
import type {
  ProjectOkrRiskBriefResult,
  ProjectOkrRiskBriefState,
} from '@ludy/kernel-contract';
import type { ProjectOkrRiskBriefInputs } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectOkrRiskBriefAi {
  reader: Partial<Pick<InboxReader, 'projectOkrRiskBrief'>> | null;
  budget: DraftBudget;
}

export function projectOkrRiskBriefAi(
  reader: ProjectOkrRiskBriefAi['reader'],
  budget: DraftBudget,
): ProjectOkrRiskBriefAi {
  return { reader, budget };
}

export interface PrepareProjectOkrRiskBriefOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectOkrRiskBrief(
  ai: ProjectOkrRiskBriefAi,
  orgId: string,
  userId: string,
  source: ProjectOkrRiskBriefInputs,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareProjectOkrRiskBriefOptions,
): Promise<ProjectOkrRiskBriefResult> {
  const input: ProjectOkrRiskBriefInput = {
    language,
    asOfDate: source.asOfDate,
    quarter: source.quarter,
    hrAvailable: source.hrAvailable,
    counts: source.counts,
    atRiskOkrs: source.atRiskOkrs,
  };

  const deterministicFallback = (
    aiState: ProjectOkrRiskBriefState,
  ): ProjectOkrRiskBriefResult => {
    const det = buildDeterministicOkrRiskBrief(input);
    return {
      asOfDate: source.asOfDate,
      language,
      quarter: source.quarter,
      hrAvailable: source.hrAvailable,
      aiState,
      source: 'deterministic',
      tainted: false,
      title: det.title,
      bullets: det.bullets,
      markdown: det.markdown,
      counts: source.counts,
      atRiskOkrs: source.atRiskOkrs,
      includesPrivateProjects: source.includesPrivateProjects,
      truncated: source.truncated,
    };
  };

  if (!source.hrAvailable) {
    return deterministicFallback('hr_off');
  }
  // Viewers receive deterministic fallback only and are never allowed to spend AI budget.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.atRiskOkrs.length === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectOkrRiskBrief) {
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

  const runReader = () => ai.reader!.projectOkrRiskBrief!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (
        out.fallbackReason === 'budget' ||
        out.fallbackReason === 'off' ||
        out.fallbackReason === 'empty' ||
        out.fallbackReason === 'hr_off'
      ) {
        ticket.refund?.();
      }
      const mappedState: ProjectOkrRiskBriefState =
        out.fallbackReason === 'budget'
          ? 'budget'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'empty'
              ? 'empty'
              : out.fallbackReason === 'hr_off'
                ? 'hr_off'
                : 'unavailable';
      return {
        asOfDate: source.asOfDate,
        language,
        quarter: source.quarter,
        hrAvailable: source.hrAvailable,
        aiState: mappedState,
        source: 'deterministic',
        tainted: false,
        title: out.title,
        bullets: out.bullets,
        markdown: out.markdown,
        counts: source.counts,
        atRiskOkrs: source.atRiskOkrs,
        includesPrivateProjects: source.includesPrivateProjects,
        truncated: source.truncated,
      };
    }

    return {
      asOfDate: source.asOfDate,
      language,
      quarter: source.quarter,
      hrAvailable: source.hrAvailable,
      aiState: 'used',
      source: 'ai',
      tainted: true,
      title: out.title,
      bullets: out.bullets,
      markdown: out.markdown,
      counts: source.counts,
      atRiskOkrs: source.atRiskOkrs,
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
      '[project-okr-risk-brief-ai] okr delivery risk brief failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
