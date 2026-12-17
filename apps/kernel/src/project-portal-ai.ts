// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's client portal status update draft (#5894, parent #2603, ADR-0062)
// and Wave 19A Slice 4 (#8704, Refs #8697) Client Feedback & Revision Digest + Deterministic AI-Off Fallback.
// Runs deterministic DB/budget checks first, calls metered InboxReader outside transactions,
// and never writes, replies, or publishes automatically (human reviews and confirms every action).
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicPortalFeedbackDigest,
  filterPortalStatusTasksForVy,
  type InboxReader,
  type PortalStatusDraftFacts,
  type ProjectPortalFeedbackDigestFallbackReason,
  type ProjectPortalFeedbackDigestInput,
} from '@ludy/agent';
import type {
  ProjectPortalFeedbackDigestResult,
  ProjectPortalUpdateDraftWithVyResult,
} from '@ludy/kernel-contract';
import type {
  ProjectPortalFeedbackDigestSource,
  ProjectPortalStatusDraftSource,
} from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectPortalAi {
  reader: Partial<Pick<InboxReader, 'portalStatusDraft' | 'projectPortalFeedbackDigest'>> | null;
  budget: DraftBudget;
}

export function projectPortalAi(
  reader: ProjectPortalAi['reader'],
  budget: DraftBudget,
): ProjectPortalAi {
  return { reader, budget };
}

export async function preparePortalStatusDraft(
  ai: ProjectPortalAi,
  orgId: string,
  userId: string,
  source: ProjectPortalStatusDraftSource,
  language: 'vi' | 'en' = 'vi',
  periodLabel?: string,
): Promise<ProjectPortalUpdateDraftWithVyResult> {
  const empty = (state: ProjectPortalUpdateDraftWithVyResult['ai']): ProjectPortalUpdateDraftWithVyResult => ({
    ai: state,
    title: null,
    bodyMd: null,
  });

  if (!ai.reader?.portalStatusDraft) return empty('off');
  if (source.aiStopped) return empty('paused');
  if (source.aiBudgetSpent) return empty('budget');
  const safeTasks = filterPortalStatusTasksForVy(source.tasks);
  if (safeTasks.length === 0 && source.feedback.length === 0) return empty('empty');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return empty('busy');

  const facts: PortalStatusDraftFacts = {
    language,
    portalLabel: source.portalLabel,
    projectName: source.projectName,
    periodLabel: periodLabel?.trim() || source.todayVn,
    today: source.todayVn,
    ...(source.budgetHealth ? { budgetHealth: source.budgetHealth } : {}),
    tasks: safeTasks,
    feedback: source.feedback,
  };

  try {
    const out = await ai.reader.portalStatusDraft(facts);
    if (out.kind === 'none') {
      console.error(`[project-portal-ai] status draft refused: ${out.code}`);
      return empty(out.code === 'EMPTY' ? 'empty' : 'refused');
    }
    return {
      ai: 'used',
      title: out.title,
      bodyMd: out.bodyMd,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return empty('budget');
    console.error('[project-portal-ai] status draft failed', error instanceof Error ? error.name : typeof error);
    return empty('failed');
  } finally {
    ticket.release();
  }
}

export async function preparePortalFeedbackDigest(
  ai: ProjectPortalAi,
  orgId: string,
  userId: string,
  source: ProjectPortalFeedbackDigestSource,
  locale: 'vi' | 'en' = 'vi',
): Promise<ProjectPortalFeedbackDigestResult> {
  const input: ProjectPortalFeedbackDigestInput = {
    locale,
    projectName: source.projectName,
    portalLabel: source.portalLabel,
    feedback: source.feedback,
  };

  const fallback = (fallbackReason?: ProjectPortalFeedbackDigestFallbackReason): ProjectPortalFeedbackDigestResult => {
    const det = buildDeterministicPortalFeedbackDigest(input);
    return {
      projectId: source.projectId,
      portalLinkId: source.portalLinkId,
      summary: det.summary,
      counts: det.counts,
      items: det.items,
      source: 'deterministic',
      ...(fallbackReason ? { fallbackReason } : {}),
      tainted: true,
    };
  };

  if (source.feedback.length === 0) {
    return fallback();
  }

  if (!ai.reader?.projectPortalFeedbackDigest || source.aiStopped || source.aiAllowed === false) {
    return fallback('ai_off');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget_exceeded');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('unavailable');
  }

  try {
    const out = await ai.reader.projectPortalFeedbackDigest(input);
    if (out.source === 'deterministic') {
      ticket.refund?.();
    }
    return {
      projectId: source.projectId,
      portalLinkId: source.portalLinkId,
      summary: out.summary,
      counts: out.counts,
      items: out.items,
      source: out.source,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
      tainted: true,
    };
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return fallback('budget_exceeded');
    }
    console.error('[project-portal-ai] feedbackDigest failed', error instanceof Error ? error.name : typeof error);
    return fallback('unavailable');
  } finally {
    ticket.release();
  }
}
