// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Month-End Retainer Health & Collection Risk Brief (Wave 35D Slice 3, #10898).
// Consumes manager-only RLS inputs (composing S1 month_end_console + S2 upcoming_inflows), enforces
// manager denial, empty short-circuit, kill-switch, monthly AI budget, and per-user DraftBudget outside
// any DB transaction, caches verified AI outputs with a bounded TTL keyed by
// (orgId, userId, billingMonth, language, factsHash), runs metered Vy generation
// (projects.retainer_month_end_brief) under withAiScope, and degrades cleanly to the 100% deterministic
// VI/EN brief with grounded risk lists and human-approved action triggers. Strictly read-only: zero DB writes.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicRetainerMonthEndBrief,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectRetainerMonthEndBriefInput,
} from '@ludy/agent';
import type {
  ProjectRetainerBriefRecommendedAction,
  ProjectRetainerBriefRiskCategory,
  ProjectRetainerMonthEndBriefAiState,
  ProjectRetainerMonthEndBriefResult,
} from '@ludy/kernel-contract';
import type { ProjectRetainerMonthEndBriefInputs } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

const DEFAULT_CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_ENTRIES = 500;

interface CachedBriefPayload {
  summary: string;
  riskCategories: ProjectRetainerBriefRiskCategory[];
  recommendedActions: ProjectRetainerBriefRecommendedAction[];
  expiresAt: number;
}

export class ProjectRetainerMonthEndBriefCache {
  private readonly entries = new Map<string, CachedBriefPayload>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options?: { ttlMs?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options?.now ?? Date.now;
  }

  get(key: string): Omit<CachedBriefPayload, 'expiresAt'> | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    // Refresh recency for bounded LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      summary: entry.summary,
      riskCategories: entry.riskCategories,
      recommendedActions: entry.recommendedActions,
    };
  }

  set(key: string, value: Omit<CachedBriefPayload, 'expiresAt'>): void {
    if (this.ttlMs <= 0) return;
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, {
      summary: value.summary,
      riskCategories: value.riskCategories,
      recommendedActions: value.recommendedActions,
      expiresAt: this.now() + this.ttlMs,
    });
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface ProjectRetainerMonthEndBriefAi {
  reader: Partial<Pick<InboxReader, 'projectRetainerMonthEndBrief'>> | null;
  budget: DraftBudget;
  cache: ProjectRetainerMonthEndBriefCache;
}

export function projectRetainerMonthEndBriefAi(
  reader: ProjectRetainerMonthEndBriefAi['reader'],
  budget: DraftBudget,
  cache: ProjectRetainerMonthEndBriefCache = new ProjectRetainerMonthEndBriefCache(),
): ProjectRetainerMonthEndBriefAi {
  return { reader, budget, cache };
}

export interface PrepareProjectRetainerMonthEndBriefOptions {
  meter?: AiMeter | null | undefined;
  refresh?: boolean | undefined;
}

export function computeRetainerBriefFactsHash(input: ProjectRetainerMonthEndBriefInput): string {
  const rolloverTargets = input.rolloverTargetByProject ?? {};
  const sortedRolloverTargets = Object.keys(rolloverTargets)
    .sort()
    .map((projectId) => [projectId, rolloverTargets[projectId]] as const);
  return createHash('sha256')
    .update(
      JSON.stringify({
        asOfDate: input.asOfDate,
        billingMonth: input.billingMonth,
        counts: input.counts,
        currencyTotals: input.currencyTotals,
        overServicedRetainers: input.overServicedRetainers,
        underUtilizedChurnRisks: input.underUtilizedChurnRisks,
        collectionBottlenecks: input.collectionBottlenecks,
        rolloverTargetByProject: sortedRolloverTargets,
        truncated: input.truncated,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

export async function prepareProjectRetainerMonthEndBrief(
  ai: ProjectRetainerMonthEndBriefAi,
  orgId: string,
  userId: string,
  source: ProjectRetainerMonthEndBriefInputs,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareProjectRetainerMonthEndBriefOptions,
): Promise<ProjectRetainerMonthEndBriefResult> {
  const input: ProjectRetainerMonthEndBriefInput = {
    asOfDate: source.asOfDate,
    billingMonth: source.billingMonth,
    language,
    counts: source.counts,
    currencyTotals: source.currencyTotals,
    overServicedRetainers: source.overServicedRetainers,
    underUtilizedChurnRisks: source.underUtilizedChurnRisks,
    collectionBottlenecks: source.collectionBottlenecks,
    rolloverTargetByProject: source.rolloverTargetByProject,
    truncated: source.truncated,
  };

  const buildResult = (
    aiState: ProjectRetainerMonthEndBriefAiState,
    payload: {
      source: 'ai' | 'deterministic';
      tainted: boolean;
      cached: boolean;
      summary: string;
      riskCategories: ProjectRetainerBriefRiskCategory[];
      recommendedActions: ProjectRetainerBriefRecommendedAction[];
    },
  ): ProjectRetainerMonthEndBriefResult => ({
    asOfDate: source.asOfDate,
    billingMonth: source.billingMonth,
    language,
    aiState,
    source: payload.source,
    tainted: payload.tainted,
    cached: payload.cached,
    summary: payload.summary,
    riskCategories: payload.riskCategories,
    recommendedActions: payload.recommendedActions,
    counts: source.counts,
    currencyTotals: source.currencyTotals,
    overServicedRetainers: source.overServicedRetainers,
    underUtilizedChurnRisks: source.underUtilizedChurnRisks,
    collectionBottlenecks: source.collectionBottlenecks,
    rolloverTargetByProject: source.rolloverTargetByProject,
    includesPrivateProjects: source.includesPrivateProjects,
    truncated: source.truncated,
  });

  const deterministicFallback = (
    aiState: ProjectRetainerMonthEndBriefAiState,
  ): ProjectRetainerMonthEndBriefResult => {
    const det = buildDeterministicRetainerMonthEndBrief(input);
    return buildResult(aiState, {
      source: 'deterministic',
      tainted: false,
      cached: false,
      summary: det.summary,
      riskCategories: det.riskCategories,
      recommendedActions: det.recommendedActions,
    });
  };

  // Non-managers never spend AI budget and receive empty forbidden state.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.counts.totalProjects === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectRetainerMonthEndBrief) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget_exhausted');
  }

  const factsHash = computeRetainerBriefFactsHash(input);
  const cacheKey = `${orgId}:${userId}:${source.billingMonth}:${language}:${factsHash}`;
  if (options?.refresh !== true) {
    const hit = ai.cache.get(cacheKey);
    if (hit) {
      return buildResult('used', {
        source: 'ai',
        tainted: true,
        cached: true,
        summary: hit.summary,
        riskCategories: hit.riskCategories,
        recommendedActions: hit.recommendedActions,
      });
    }
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectRetainerMonthEndBrief!(input);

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
      const mappedState: ProjectRetainerMonthEndBriefAiState =
        out.fallbackReason === 'budget'
          ? 'budget_exhausted'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'empty'
              ? 'empty'
              : 'failed';
      return buildResult(mappedState, {
        source: 'deterministic',
        tainted: false,
        cached: false,
        summary: out.summary,
        riskCategories: out.riskCategories,
        recommendedActions: out.recommendedActions,
      });
    }

    ai.cache.set(cacheKey, {
      summary: out.summary,
      riskCategories: out.riskCategories,
      recommendedActions: out.recommendedActions,
    });

    return buildResult('used', {
      source: 'ai',
      tainted: true,
      cached: false,
      summary: out.summary,
      riskCategories: out.riskCategories,
      recommendedActions: out.recommendedActions,
    });
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget_exhausted');
    }
    console.error(
      '[project-retainer-month-end-brief-ai] brief generation failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('failed');
  } finally {
    ticket.release();
  }
}
