// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's read-only GitHub PR/issue summary and issue matching helpers (#5159, ADR-0060 D6).
// Enforces AI-off/kill-switch/budget/DraftBudget gates outside DB transactions and always provides deterministic fallbacks.
import {
  AiBudgetExhaustedError,
  buildDeterministicGithubPrSummary,
  rankGithubIssueCandidatesDeterministic,
  type InboxReader,
  type ProjectGithubIssueMatchFacts,
  type ProjectGithubPrSummaryFacts,
} from '@ludy/agent';
import type {
  GithubAiState,
  GithubIssueMatchCandidate,
  GithubIssueMatchRpcResult,
  GithubPrSummaryRpcResult,
} from '@ludy/kernel-contract';
import type { ProjectGithubPrSummarySource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectGithubAi {
  reader: Partial<Pick<InboxReader, 'projectGithubPrSummary' | 'projectGithubIssueMatch'>> | null;
  budget: DraftBudget;
}

export function projectGithubAi(
  reader: ProjectGithubAi['reader'],
  budget: DraftBudget,
): ProjectGithubAi {
  return { reader, budget };
}

export async function prepareProjectGithubPrSummary(
  ai: ProjectGithubAi,
  orgId: string,
  userId: string,
  source: ProjectGithubPrSummarySource,
  language: 'vi' | 'en' = 'vi',
): Promise<GithubPrSummaryRpcResult> {
  const linkFacts: ProjectGithubPrSummaryFacts['links'] = source.links.map((link) => ({
    provider: link.provider,
    kind: link.kind,
    repoFullName: link.repoFullName,
    externalNumber: link.externalNumber,
    externalState: link.externalState,
    externalTitle: link.externalTitle,
    branchName: link.branchName,
    authorLogin: link.authorLogin,
    closesTask: link.closesTask,
    reviewState: link.reviewState,
    ciState: link.ciState,
    latestCommitSha: link.latestCommitSha,
    tainted: true,
  }));

  const fallbackSummary = source.githubEnabled
    ? buildDeterministicGithubPrSummary(linkFacts, language)
    : null;

  const fallbackResult = (aiState: GithubAiState): GithubPrSummaryRpcResult => ({
    ai: aiState,
    summary: null,
    fallbackSummary,
    linkCount: linkFacts.length,
    tainted: true,
  });

  if (!source.githubEnabled || linkFacts.length === 0) return fallbackResult('empty');
  if (!ai.reader?.projectGithubPrSummary) return fallbackResult('off');
  if (source.aiStopped) return fallbackResult('paused');
  if (source.aiBudgetSpent) return fallbackResult('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return fallbackResult('busy');

  const facts: ProjectGithubPrSummaryFacts = {
    language,
    projectName: source.projectName,
    taskKey: source.taskKey,
    taskTitle: source.taskTitle,
    taskTainted: source.taskTainted,
    links: linkFacts,
  };

  try {
    const out = await ai.reader.projectGithubPrSummary(facts);
    if (out.kind === 'none') {
      console.error(`[project-github-ai] pr summary refused: ${out.code}`);
      return fallbackResult(out.code === 'EMPTY' ? 'empty' : 'refused');
    }
    return {
      ai: 'used',
      summary: out.summary,
      fallbackSummary,
      linkCount: linkFacts.length,
      tainted: true,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return fallbackResult('budget');
    }
    console.error('[project-github-ai] pr summary failed', error instanceof Error ? error.name : typeof error);
    return fallbackResult('failed');
  } finally {
    ticket.release();
  }
}

export async function prepareProjectGithubIssueMatch(
  ai: ProjectGithubAi,
  orgId: string,
  userId: string,
  facts: ProjectGithubIssueMatchFacts,
  gates: {
    readonly githubEnabled: boolean;
    readonly aiStopped: boolean;
    readonly aiBudgetSpent: boolean;
    readonly cachedOnly?: boolean | undefined;
  },
): Promise<GithubIssueMatchRpcResult> {
  const cachedOnly = gates.cachedOnly ?? false;
  const inspectedCount = facts.candidates.length;
  const candidateById = new Map(facts.candidates.map((c) => [c.candidateId, c]));
  const hydrateCandidates = (
    items: ReadonlyArray<{ readonly candidateId: string; readonly reason: string | null }>,
    deterministic: boolean,
  ): GithubIssueMatchCandidate[] => {
    const out: GithubIssueMatchCandidate[] = [];
    for (const item of items) {
      const c = candidateById.get(item.candidateId);
      if (!c) continue;
      out.push({
        candidateId: c.candidateId,
        ...(c.provider ? { provider: c.provider } : {}),
        repoFullName: c.repoFullName,
        externalNumber: c.externalNumber,
        externalUrl: c.externalUrl,
        externalTitle: c.externalTitle,
        authorLogin: c.authorLogin,
        updatedAt: c.updatedAt,
        reason: item.reason,
        deterministic,
        tainted: true,
      });
    }
    return out;
  };
  const deterministicFallback = (aiState: GithubAiState): GithubIssueMatchRpcResult => {
    const ranked = gates.githubEnabled && inspectedCount > 0 ? rankGithubIssueCandidatesDeterministic(facts) : [];
    return {
      ai: aiState,
      ...(facts.provider ? { provider: facts.provider } : {}),
      candidates: hydrateCandidates(ranked, true),
      inspectedCount,
      cachedOnly,
    };
  };

  if (!gates.githubEnabled || inspectedCount === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectGithubIssueMatch) return deterministicFallback('off');
  if (gates.aiStopped) return deterministicFallback('paused');
  if (gates.aiBudgetSpent) return deterministicFallback('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return deterministicFallback('busy');

  try {
    const out = await ai.reader.projectGithubIssueMatch(facts);
    if (out.kind === 'none') {
      console.error(`[project-github-ai] issue match refused: ${out.code}`);
      return deterministicFallback(out.code === 'EMPTY' ? 'empty' : 'refused');
    }
    return {
      ai: 'used',
      ...(facts.provider ? { provider: facts.provider } : {}),
      candidates: hydrateCandidates(out.matches, false),
      inspectedCount,
      cachedOnly,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget');
    }
    console.error('[project-github-ai] issue match failed', error instanceof Error ? error.name : typeof error);
    return deterministicFallback('failed');
  } finally {
    ticket.release();
  }
}
