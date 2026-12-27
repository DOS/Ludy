// SPDX-License-Identifier: AGPL-3.0-only
// Orchestrator for Uy/Dy weekly and on-demand repeated-question FAQ mining (#12306, Wave E4).
// Works 100% deterministically when AI is off, kill-switched, or over budget (AI-off parity).
// When AI is enabled and within budget, calls refineFaqSuggestionsWithAi strictly outside DB transactions
// under AI budget metering (`conversation.faq_mining`), merges validated titles/keywords/drafts onto
// deterministic clusters, and stores ONLY tainted pending suggestions for explicit owner/admin approval.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  withAiScope,
  type AiMeter,
  type InboxFaqMiningCheckResult,
  type InboxFaqMiningInput,
} from '@ludy/agent';
import {
  zConversationFaqMineCluster,
  type ConversationFaqMineCandidatesOutput,
  type ConversationFaqMineCluster,
  type ConversationFaqMineResult,
  type ConversationFaqSuggestionView,
} from '@ludy/kernel-contract';
import type { Runtime, SystemActor, UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';

export type InboxFaqMiner = (input: InboxFaqMiningInput) => Promise<InboxFaqMiningCheckResult>;

export interface RunConversationFaqMiningParams {
  readonly runtime: Runtime;
  readonly orgId: string;
  readonly actor: UserActor | SystemActor;
  readonly days?: number;
  readonly miner: InboxFaqMiner | null;
  readonly meter?: AiMeter | null;
  readonly budget?: DraftBudget;
  readonly language?: 'vi' | 'en';
  readonly skipIfCurrentWeekStamped?: boolean;
}

const SYSTEM_MINER: SystemActor = { type: 'system', component: 'conversation-faq-mine' };

export async function runConversationFaqMiningForOrg(
  params: RunConversationFaqMiningParams,
): Promise<ConversationFaqMineResult> {
  const {
    runtime,
    orgId,
    actor,
    days = 14,
    miner,
    meter = null,
    budget,
    language = 'vi',
    skipIfCurrentWeekStamped = false,
  } = params;
  const isSystem = actor.type === 'system';

  const candidatesQuery = isSystem
    ? 'kernel.conversation.faq_mine_candidates_system'
    : 'kernel.conversation.faq_mine_candidates';
  const aiGateQuery = isSystem
    ? 'kernel.conversation.faq_ai_gate_system'
    : 'kernel.conversation.faq_ai_gate';
  const storeCommand = isSystem
    ? 'kernel.conversation.faq_suggestions_store_system'
    : 'kernel.conversation.faq_suggestions_store';

  const gate = await runtime.query<{
    stopped: boolean;
    autoDraft: boolean;
    miningLastWeek: string | null;
    currentWeek: string;
  }>(aiGateQuery, {}, { actor, orgId });

  if (skipIfCurrentWeekStamped && gate.miningLastWeek === gate.currentWeek) {
    return {
      status: 'no_candidates',
      weekKey: gate.currentWeek,
      scannedMessages: 0,
      createdCount: 0,
      source: 'deterministic',
      suggestions: [],
    };
  }

  const [candidates, meterStatus] = await Promise.all([
    runtime.query<ConversationFaqMineCandidatesOutput>(candidatesQuery, { days }, { actor, orgId }),
    runtime.query<{ state: 'none' | 'ok' | 'warn' | 'stop' }>(
      'kernel.ai.meter.status',
      { module: 'conversation' },
      { actor, orgId },
    ),
  ]);

  if (candidates.clusters.length === 0) {
    // Still stamp miningLastWeek cleanly when running weekly/on-demand with 0 new clusters.
    const stored = await runtime.execute<{ createdCount: number; suggestions: ConversationFaqSuggestionView[] }>(
      storeCommand,
      { weekKey: candidates.weekKey, days, source: 'deterministic', items: [] },
      { actor, orgId },
    );
    return {
      status: 'no_candidates',
      weekKey: candidates.weekKey,
      scannedMessages: candidates.scannedMessages,
      createdCount: stored.createdCount,
      source: 'deterministic',
      suggestions: stored.suggestions,
    };
  }

  let items: ConversationFaqMineCluster[] = [...candidates.clusters];
  let source: 'deterministic' | 'ai' = 'deterministic';
  let status: ConversationFaqMineResult['status'] = 'ok';

  // Respect org-level conversation_setting.auto_draft = false (AI reading customer messages off).
  const aiBlocked = !miner || gate.stopped || !gate.autoDraft;
  const budgetBlocked = meterStatus.state === 'stop';

  if (aiBlocked) {
    status = 'ai_off_deterministic';
  } else if (budgetBlocked) {
    status = 'budget_exceeded_deterministic';
  } else {
    const bucketKey = actor.type === 'user' ? actor.userId : `faq-mine:${orgId}`;
    const ticket = budget?.take(orgId, bucketKey);
    if (ticket && !ticket.allowed) {
      status = 'ai_off_deterministic';
    } else {
      try {
        const aiInput: InboxFaqMiningInput = {
          language,
          existingKeywords: candidates.existingKeywords,
          clusters: candidates.clusters.map((c) => ({
            clusterKey: c.clusterKey,
            sampleCount: c.sampleCount,
            seedKeywords: c.keywords,
            sampleQuestions: c.sampleQuestions,
          })),
        };
        const aiRes = meter
          ? await withAiScope({ orgId, meter }, () => miner(aiInput))
          : await miner(aiInput);
        if (aiRes.kind === 'ok' && aiRes.suggestions.length > 0) {
          const byKey = new Map(aiRes.suggestions.map((s) => [s.clusterKey, s]));
          let refinedAny = false;
          items = candidates.clusters.map((c) => {
            const refined = byKey.get(c.clusterKey);
            if (!refined) return c;
            const merged = {
              ...c,
              title: refined.title,
              keywords: [...refined.keywords],
              suggestedReply: refined.suggestedReply,
            };
            const checked = zConversationFaqMineCluster.safeParse(merged);
            if (!checked.success) return c;
            refinedAny = true;
            return checked.data;
          });
          if (refinedAny) {
            source = 'ai';
            status = 'ok';
          } else {
            status = 'ai_off_deterministic';
          }
        } else {
          status = 'ai_off_deterministic';
        }
      } catch (error: unknown) {
        ticket?.refund?.();
        if (error instanceof AiMeterMissingError) throw error;
        if (error instanceof AiBudgetExhaustedError) {
          status = 'budget_exceeded_deterministic';
        } else {
          console.error('[inbox-faq-mining] AI refinement failed:', error instanceof Error ? error.name : typeof error);
          status = 'ai_off_deterministic';
        }
      } finally {
        ticket?.release();
      }
    }
  }

  const stored = await runtime.execute<{ createdCount: number; suggestions: ConversationFaqSuggestionView[] }>(
    storeCommand,
    {
      weekKey: candidates.weekKey,
      days,
      source,
      items,
    },
    { actor, orgId },
  );

  return {
    status,
    weekKey: candidates.weekKey,
    scannedMessages: candidates.scannedMessages,
    createdCount: stored.createdCount,
    source,
    suggestions: stored.suggestions,
  };
}

export interface SweepConversationFaqMiningDeps {
  readonly runtime: Runtime;
  readonly workerDb: Db;
  readonly miner: InboxFaqMiner | null;
  readonly meter?: AiMeter | null;
  readonly budget?: DraftBudget;
  readonly batchSize?: number;
}

/**
 * Weekly background sweep (Monday 06:30 Asia/Ho_Chi_Minh) that pages active orgs via
 * worker-only definer `ludy_kernel.conversation_faq_mine_orgs` and generates tainted FAQ suggestions.
 */
export async function sweepConversationFaqMining(
  deps: SweepConversationFaqMiningDeps,
): Promise<{ orgsScanned: number; suggestionsCreated: number }> {
  const limit = Math.min(Math.max(deps.batchSize ?? 50, 1), 200);
  let cursor: string | null = null;
  let orgsScanned = 0;
  let suggestionsCreated = 0;
  let failedOrgs = 0;

  for (let page = 0; page < 50; page += 1) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_kernel.conversation_faq_mine_orgs(${cursor}::uuid, ${limit}::int)`.execute(deps.workerDb);
    if (rows.length === 0) break;

    for (const row of rows) {
      cursor = row.org_id;
      orgsScanned += 1;
      try {
        const res = await runConversationFaqMiningForOrg({
          runtime: deps.runtime,
          orgId: row.org_id,
          actor: SYSTEM_MINER,
          days: 14,
          miner: deps.miner,
          meter: deps.meter ?? null,
          skipIfCurrentWeekStamped: true,
          ...(deps.budget ? { budget: deps.budget } : {}),
        });
        suggestionsCreated += res.createdCount;
      } catch (error: unknown) {
        failedOrgs += 1;
        console.warn(
          `[inbox-faq-mining] org ${row.org_id} skipped:`,
          error instanceof Error ? error.name : typeof error,
        );
      }
    }

    if (rows.length < limit) break;
  }

  // Rethrow after processing the remaining orgs so pg-boss retries unstamped orgs without repeating already-stamped ones.
  if (failedOrgs > 0) {
    throw new Error(`[inbox-faq-mining] ${failedOrgs} org(s) failed and will retry on next attempt`);
  }

  return { orgsScanned, suggestionsCreated };
}
