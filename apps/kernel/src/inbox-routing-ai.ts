// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for Uy's Inbox workload bottleneck digest & routing-tweak proposals (#12124, Wave D4).
// Runs strictly outside DB transactions under DraftBudget + withAiScope (social.inbox_bottleneck_digest),
// sends strictly PII-free aliases (M1..Mn) and aggregate metrics, respects kill-switch & budget meter,
// and returns tainted proposals for human owner/admin approval (zero automatic DB writes).
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  type InboxBottleneckDigestCheckResult,
  type InboxBottleneckDigestInput,
} from '@ludy/agent';
import type {
  ConversationRoutingProposal,
  ConversationWorkloadDigest,
  ConversationWorkloadDigestAiResult,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';

export type InboxBottleneckAnalyzer = (
  input: InboxBottleneckDigestInput,
) => Promise<InboxBottleneckDigestCheckResult>;

export interface RunInboxWorkloadDigestAiParams {
  readonly runtime: Runtime;
  readonly orgId: string;
  readonly actor: UserActor;
  readonly days: number;
  readonly analyzer: InboxBottleneckAnalyzer | null;
  readonly budget: DraftBudget;
  readonly language?: 'vi' | 'en';
}

function emptyResult(
  status: ConversationWorkloadDigestAiResult['status'],
  reasonCode: string | null = null,
): ConversationWorkloadDigestAiResult {
  return {
    status,
    tainted: true,
    summary: null,
    bottlenecks: [],
    proposals: [],
    reasonCode,
  };
}

function replaceAliasesWithDisplayNames(
  text: string,
  aliasToName: ReadonlyMap<string, string>,
): string {
  return text.replace(/\bM(\d+)\b/g, (token) => aliasToName.get(token) ?? token);
}

export async function runInboxWorkloadDigestAi(
  params: RunInboxWorkloadDigestAiParams,
): Promise<ConversationWorkloadDigestAiResult> {
  const { runtime, orgId, actor, days, analyzer, budget, language = 'vi' } = params;

  // Enforces ADMINS authorization inside the kernel query before any AI work.
  const [digest, gate, meterStatus] = await Promise.all([
    runtime.query<ConversationWorkloadDigest>(
      'kernel.conversation.workload_digest',
      { days },
      { actor, orgId },
    ),
    runtime.query<{ stopped: boolean }>(
      'kernel.conversation.routing_ai_gate',
      {},
      { actor, orgId },
    ),
    runtime.query<{ state: 'none' | 'ok' | 'warn' | 'stop' }>(
      'kernel.ai.meter.status',
      { module: 'social' },
      { actor, orgId },
    ),
  ]);

  if (!analyzer) return emptyResult('ai_off', 'AI_OFF');
  if (gate.stopped) return emptyResult('ai_off', 'KILL_SWITCH');
  if (meterStatus.state === 'stop') return emptyResult('budget_exceeded', 'AI_BUDGET_EXHAUSTED');

  const ticket = budget.take(orgId, actor.userId);
  if (!ticket.allowed) return emptyResult('unavailable', 'BUSY');

  const aliasToUserId = new Map<string, string>();
  const aliasToName = new Map<string, string>();
  const memberFacts = digest.members.map((m, idx) => {
    const alias = `M${idx + 1}`;
    aliasToUserId.set(alias, m.userId);
    aliasToName.set(alias, m.displayName);
    return {
      alias,
      available: m.available,
      openCount: m.openCount,
      newCount: m.newCount,
      overdueCount: m.overdueCount,
      repliedCount: m.repliedCount,
      medianFirstReplyMinutes: m.medianFirstReplyMinutes,
      sharePercent: m.sharePercent,
    };
  });

  let aiResult: InboxBottleneckDigestCheckResult;
  try {
    aiResult = await analyzer({
      language,
      windowDays: digest.windowDays,
      routingEnabled: digest.routingEnabled,
      fallbackMode: digest.fallbackMode,
      overdueReplyMinutes: digest.overdueReplyMinutes,
      activeRuleCount: digest.activeRuleCount,
      totalOpen: digest.totalOpen,
      totalNew: digest.totalNew,
      totalUnassigned: digest.totalUnassigned,
      totalOverdue: digest.totalOverdue,
      medianFirstReplyMinutes: digest.medianFirstReplyMinutes,
      members: memberFacts,
      channels: digest.channels,
    });
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) throw error;
    if (error instanceof AiBudgetExhaustedError) {
      return emptyResult('budget_exceeded', 'AI_BUDGET_EXHAUSTED');
    }
    console.error('[inbox-routing-ai] bottleneck digest failed:', error instanceof Error ? error.name : typeof error);
    return emptyResult('unavailable', 'AI_FAILED');
  } finally {
    ticket.release();
  }

  if (aiResult.kind !== 'ok') {
    return emptyResult('unavailable', aiResult.code);
  }

  const proposals: ConversationRoutingProposal[] = [];
  for (const prop of aiResult.digest.proposals) {
    let suggestedRule: ConversationRoutingProposal['suggestedRule'] = null;
    if (prop.suggestedRule !== null) {
      if (prop.suggestedRule.assignMode === 'member') {
        const mappedUserId = prop.suggestedRule.assigneeAlias
          ? (aliasToUserId.get(prop.suggestedRule.assigneeAlias) ?? null)
          : null;
        if (mappedUserId !== null) {
          suggestedRule = {
            name: replaceAliasesWithDisplayNames(prop.suggestedRule.name, aliasToName).slice(0, 120),
            channelProvider: prop.suggestedRule.channelProvider,
            conversationKind: prop.suggestedRule.conversationKind,
            assignMode: 'member',
            assigneeUserId: mappedUserId,
            poolUserIds: [],
          };
        }
      } else {
        const poolUserIds = prop.suggestedRule.poolAliases
          .map((a) => aliasToUserId.get(a))
          .filter((id): id is string => typeof id === 'string');
        suggestedRule = {
          name: replaceAliasesWithDisplayNames(prop.suggestedRule.name, aliasToName).slice(0, 120),
          channelProvider: prop.suggestedRule.channelProvider,
          conversationKind: prop.suggestedRule.conversationKind,
          assignMode: 'round_robin',
          assigneeUserId: null,
          poolUserIds,
        };
      }
    }
    proposals.push({
      action: prop.action,
      title: replaceAliasesWithDisplayNames(prop.title, aliasToName).slice(0, 140),
      reason: replaceAliasesWithDisplayNames(prop.reason, aliasToName).slice(0, 400),
      suggestedRule,
    });
  }

  return {
    status: 'ok',
    tainted: true,
    summary: replaceAliasesWithDisplayNames(aiResult.digest.summary, aliasToName),
    bottlenecks: aiResult.digest.bottlenecks.map((b) =>
      replaceAliasesWithDisplayNames(b, aliasToName).slice(0, 300),
    ),
    proposals,
    reasonCode: null,
  };
}
